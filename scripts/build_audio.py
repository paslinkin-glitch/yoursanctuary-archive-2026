#!/usr/bin/env python3
"""Yoursanctuary — cloud builder for the six clean ambient beds.

The script runs **only** inside GitHub Actions (`.github/workflows/build-audio.yml`):
it never touches the owner's machine, never opens a browser and never encodes a
video. It produces six 20-second seamless night beds and uploads them to
``s3://<bucket>/audio-v2/`` with a one-year immutable cache header.

Every bed is built the same way, whether the raw material comes from Wikimedia
Commons or from FFmpeg synthesis:

1. ``highpass=f=150``      — the sub-bass rumble a phone speaker renders as hum;
2. ``lowpass=f=6500``      — the brittle top of codec noise and hiss;
3. a 1.5 s loop seam       — the tail of the render dissolves into its head;
4. ``loudnorm=I=-19:TP=-3:LRA=7`` — measured on the finished loop. The measured
   offset is applied as *one static gain* and a look-ahead limiter catches the
   peaks, because loudnorm's dynamic mode would pump the slow 0.11 Hz breathing
   away. (When the peak budget allows, the same offset is applied by loudnorm
   itself in ``linear`` mode.)

Tracks (20 s, 192 kbps, 44.1 kHz, stereo):

* ``sea-01``, ``sea-02`` — soft ocean surf, no sub-bass;
* ``forest-01``, ``forest-02`` — light leaves and wind;
* ``piano-01``, ``piano-02`` — warm muted electric-piano chords and soft air.

``piano-*`` is always synthesised on purpose: a random CC0 piano file is a
composition, not a bed, so the warm chord cycles are rendered from scratch with
``lowpass=1800``.

Usage (cloud)::

    python scripts/build_audio.py --source auto
    python scripts/build_audio.py --source synth --only sea-01,piano-02
    python scripts/build_audio.py --print-plan        # no ffmpeg, no network

Environment for the upload step::

    S3_ACCESS_KEY, S3_SECRET_KEY, S3_ENDPOINT, [S3_BUCKET]
    [AWS_DEFAULT_REGION=ru-1]
"""

from __future__ import annotations

import argparse
import array
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Sequence


# ---------------------------------------------------------------------------
# Fixed audio contract — mirrored in audio.js and AGENTS.md section 7.
# ---------------------------------------------------------------------------

SAMPLE_RATE = 44_100
CHANNELS = 2
BITRATE = "192k"
LOOP_SECONDS = 20.0
CROSSFADE_SECONDS = 1.5
SOURCE_SECONDS = LOOP_SECONDS + CROSSFADE_SECONDS  # 21.5 s of raw material
LOW_CUT_HZ = 150          # highpass: kills the hum / boom of a phone speaker
HIGH_CUT_HZ = 6500        # lowpass: softens the brittle top
PIANO_LOWPASS_HZ = 1800   # warm, muted electric piano
WAVE_HZ = 0.11            # the slow natural swell, ~9.1 s per breath
LOUDNESS = "I=-19:TP=-3:LRA=7"
TARGET_I = -19.0
# alimiter works on sample peaks; -4 dBFS leaves room for the inter-sample
# overshoot that MP3 encoding adds, so the delivered true peak stays under -3.
LIMIT_LINEAR = 0.63

MP3_CONTENT_TYPE = "audio/mpeg"
CACHE_CONTROL = "public, max-age=31536000, immutable"
DEFAULT_BUCKET = "digital-sanctuary"
DEFAULT_PREFIX = "audio-v2"
DEFAULT_ENDPOINT = "https://s3.twcstorage.ru"
DEFAULT_REGION = "ru-1"
# The only public host that resolves for Timeweb object storage buckets.
DEFAULT_PUBLIC_BASE = "https://s3.twcstorage.ru/digital-sanctuary"

COMMONS_API = "https://commons.wikimedia.org/w/api.php"
USER_AGENT = "YoursanctuaryAudioBot/1.0 (https://yoursanctuary.ru; audio-v2 build)"
MAX_COMMONS_BYTES = 48 * 1024 * 1024

BAD_TITLE_WORDS = (
    "music",
    "song",
    "singing",
    "voice",
    "speech",
    "talking",
    "interview",
    "podcast",
    "radio",
    "concert",
    "choir",
    "instrumental",
    "remix",
    "beat",
    # A distant thunder clap would break a 20-second bed of quiet.
    "thunder",
    "storm",
)


class BuildError(RuntimeError):
    """A fatal, actionable build problem."""


# ---------------------------------------------------------------------------
# Track table
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Track:
    id: str
    family: str
    title: str
    queries: tuple[str, ...]
    keywords: tuple[str, ...]
    variant: int


TRACKS: tuple[Track, ...] = (
    Track(
        id="sea-01",
        family="sea",
        title="Sea — a soft swell arriving",
        queries=("ocean waves shore", "sea waves beach calm"),
        keywords=("sea", "ocean", "wave", "waves", "surf", "beach", "shore", "coast"),
        variant=0,
    ),
    Track(
        id="sea-02",
        family="sea",
        title="Sea — the long breath of water",
        queries=("waves on the beach", "ocean water ambience"),
        keywords=("sea", "ocean", "wave", "waves", "surf", "beach", "shore", "water"),
        variant=1,
    ),
    Track(
        id="forest-01",
        family="forest",
        title="Forest — leaves and a light wind",
        queries=("wind in the trees", "forest leaves rustling"),
        keywords=("forest", "tree", "trees", "leaf", "leaves", "wind", "wood", "woodland"),
        variant=0,
    ),
    Track(
        id="forest-02",
        family="forest",
        title="Forest — rain touching the canopy",
        queries=("rain in the forest", "rain on leaves"),
        keywords=("rain", "forest", "tree", "trees", "leaf", "leaves", "woodland"),
        variant=1,
    ),
    # A random CC0 piano file is a composition, not a bed. The warm chords are
    # always rendered here, so no query list is offered for the piano family.
    Track(
        id="piano-01",
        family="piano",
        title="Piano — warm muted chords in a minor key",
        queries=(),
        keywords=(),
        variant=0,
    ),
    Track(
        id="piano-02",
        family="piano",
        title="Piano — slow chords and soft air",
        queries=(),
        keywords=(),
        variant=1,
    ),
)

TRACKS_BY_ID = {track.id: track for track in TRACKS}


def tracks_to_build(only: Sequence[str]) -> list[Track]:
    if not only:
        return list(TRACKS)
    wanted = [item.strip() for item in only if item.strip()]
    unknown = [item for item in wanted if item not in TRACKS_BY_ID]
    if unknown:
        raise BuildError(
            f"unknown track id(s): {', '.join(unknown)}; "
            f"expected one of {', '.join(TRACKS_BY_ID)}"
        )
    return [TRACKS_BY_ID[item] for item in wanted]


# ---------------------------------------------------------------------------
# Shell helpers
# ---------------------------------------------------------------------------


def log(message: str) -> None:
    print(message, flush=True)


def which_ffmpeg() -> str:
    path = shutil.which("ffmpeg")
    if not path:
        raise BuildError(
            "ffmpeg is required; on ubuntu-latest install it with "
            "'sudo apt-get install -y ffmpeg' (see .github/workflows/build-audio.yml)"
        )
    return path


def which_ffprobe() -> str:
    path = shutil.which("ffprobe")
    if not path:
        raise BuildError("ffprobe is required next to ffmpeg")
    return path


def run(
    command: Sequence[str],
    *,
    capture: bool = False,
    timeout: int = 900,
) -> subprocess.CompletedProcess[str]:
    """Run a command without a shell, raising BuildError with a useful tail."""

    result = subprocess.run(
        list(command),
        check=False,
        text=True,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
        timeout=timeout,
    )
    if result.returncode != 0:
        tail = (result.stderr or result.stdout or "").strip().splitlines()[-14:]
        raise BuildError(
            f"command failed ({result.returncode}): {' '.join(command[:6])} …\n"
            + "\n".join(tail)
        )
    return result


def ffprobe_json(path: Path) -> dict[str, Any]:
    result = run(
        [
            which_ffprobe(),
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ],
        capture=True,
    )
    return json.loads(result.stdout or "{}")


def media_summary(path: Path) -> dict[str, Any]:
    data = ffprobe_json(path)
    stream = next(
        (item for item in data.get("streams", []) if item.get("codec_type") == "audio"),
        None,
    )
    if stream is None:
        raise BuildError(f"{path.name} has no audio stream")
    fmt = data.get("format") or {}
    duration = float(fmt.get("duration") or stream.get("duration") or 0.0)
    return {
        "duration": round(duration, 3),
        "sample_rate": int(stream.get("sample_rate") or 0),
        "channels": int(stream.get("channels") or 0),
        "codec": str(stream.get("codec_name") or ""),
        "bit_rate": int(fmt.get("bit_rate") or stream.get("bit_rate") or 0),
        "size": int(fmt.get("size") or path.stat().st_size),
    }


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


# ---------------------------------------------------------------------------
# Filtergraph builder
# ---------------------------------------------------------------------------


def wave(centre: float, depth: float, phase: float = 0.0) -> str:
    """A slow 0.11 Hz swell, expressed for ffmpeg's ``volume`` filter."""

    return f"{centre:.3f}+{depth:.3f}*sin(2*PI*{WAVE_HZ}*t+{phase:.3f})"


class Graph:
    """A tiny helper that keeps a filtergraph readable in the logs."""

    def __init__(self) -> None:
        self.parts: list[str] = []
        self.serial = 0

    def _label(self, hint: str) -> str:
        self.serial += 1
        return f"{hint}{self.serial}"

    def source(self, lavfi: str, hint: str = "s") -> str:
        label = self._label(hint)
        self.parts.append(f"{lavfi}[{label}]")
        return label

    def apply(self, source: str, filters: str, hint: str = "c") -> str:
        label = self._label(hint)
        self.parts.append(f"[{source}]{filters}[{label}]")
        return label

    def merge(self, sources: Iterable[str], filters: str, hint: str = "m") -> str:
        labels = list(sources)
        if not labels:
            raise BuildError("merge() needs at least one input")
        label = self._label(hint)
        joined = "".join(f"[{item}]" for item in labels)
        self.parts.append(f"{joined}{filters}[{label}]")
        return label

    def text(self) -> str:
        return ";".join(self.parts)


def noise(graph: Graph, seed: int, colour: str, amplitude: float) -> str:
    return graph.source(
        f"anoisesrc=color={colour}:sample_rate={SAMPLE_RATE}"
        f":amplitude={amplitude:.3f}:duration={SOURCE_SECONDS}:seed={seed}",
        hint="n",
    )


def stereo_from_sides(graph: Graph, left: str, right: str) -> str:
    """Merge two mono beds into a real stereo pair (no comb filtering)."""

    return graph.merge(
        [left, right], "amerge=inputs=2,aformat=channel_layouts=stereo", hint="st"
    )


# --- Sea -------------------------------------------------------------------


def synth_sea(graph: Graph, variant: int) -> str:
    """Muted ocean surf: a slow swell under a thin foam hiss, no sub-bass."""

    surf_corner = 1100 if variant == 0 else 820
    swell_depth = 0.30 if variant == 0 else 0.35
    sides: list[str] = []
    for side in (0, 1):
        base_seed = 1200 + variant * 40 + side * 200
        phase = 0.0 if side == 0 else 1.9
        body = noise(graph, base_seed, "pink", 0.58)
        foam = noise(graph, base_seed + 1, "white", 0.21)
        swell = graph.apply(
            body,
            f"highpass=f={LOW_CUT_HZ},lowpass=f={surf_corner},"
            f"volume='{wave(0.44, swell_depth, phase)}':eval=frame",
        )
        spray = graph.apply(
            foam,
            f"highpass=f=760,lowpass=f=4200,"
            f"volume='{wave(0.19, 0.13, phase + 1.6)}':eval=frame",
        )
        sides.append(
            graph.merge(
                [swell, spray],
                "amix=inputs=2:duration=longest:normalize=0",
                hint="sx",
            )
        )
    return stereo_from_sides(graph, sides[0], sides[1])


# --- Forest ----------------------------------------------------------------


def synth_forest(graph: Graph, variant: int) -> str:
    """Light wind in the trees, a dry leaf rustle, and (variant 1) soft rain."""

    wind_corner = 1300 if variant == 0 else 950
    sides: list[str] = []
    for side in (0, 1):
        base_seed = 1500 + variant * 40 + side * 200
        phase = 0.0 if side == 0 else 2.3
        wind_src = noise(graph, base_seed, "pink", 0.34)
        leaf_src = noise(graph, base_seed + 1, "white", 0.15)
        wind = graph.apply(
            wind_src,
            f"highpass=f={LOW_CUT_HZ},lowpass=f={wind_corner},"
            f"volume='{wave(0.40, 0.24, phase)}':eval=frame",
        )
        leaves = graph.apply(
            leaf_src,
            f"highpass=f=1900,lowpass=f=5400,"
            f"volume='{wave(0.21, 0.16, phase + 2.1)}':eval=frame",
        )
        layers = [wind, leaves]
        if variant == 1:
            drip_src = noise(graph, base_seed + 2, "white", 0.12)
            drips = graph.apply(
                drip_src,
                f"highpass=f=3000,lowpass=f=6200,"
                f"volume='{wave(0.15, 0.10, phase + 0.7)}':eval=frame",
            )
            layers.append(drips)
        sides.append(
            graph.merge(
                layers,
                f"amix=inputs={len(layers)}:duration=longest:normalize=0",
                hint="fx",
            )
        )
    return stereo_from_sides(graph, sides[0], sides[1])


# --- Piano -----------------------------------------------------------------

# Four sustained voicings per bed, rendered one after another. Every chord is
# consonant, sits above the 150 Hz highpass and decays to silence before the
# next one begins, so segment boundaries never click.
PIANO_CHORDS: dict[str, tuple[tuple[float, ...], ...]] = {
    "piano-01": (
        (220.00, 261.63, 329.63, 392.00, 493.88),  # A minor 9
        (174.61, 220.00, 261.63, 329.63, 392.00),  # F major 9
        (130.81, 196.00, 293.66, 329.63, 493.88),  # C major 9
        (196.00, 246.94, 293.66, 329.63, 440.00),  # G major 6/9
    ),
    "piano-02": (
        (146.83, 174.61, 220.00, 261.63, 329.63),  # D minor 9
        (233.08, 293.66, 349.23, 440.00, 523.25),  # B flat major 9
        (174.61, 220.00, 261.63, 329.63, 392.00),  # F major 9
        (130.81, 164.81, 196.00, 220.00, 293.66),  # C major 6/9
    ),
}


def chord_expression(frequencies: Sequence[float], gain: float, decay: float) -> str:
    terms = []
    for frequency in frequencies:
        omega = f"2*PI*{frequency:.4f}*t"
        # A warm electric-piano timbre: fundamental plus two quiet partials.
        terms.append(
            f"{gain:.4f}*(sin({omega})+0.40*sin(2*{omega})+0.16*sin(3*{omega}))"
        )
    body = "+".join(terms)
    # 100 ms soft attack, and an exponential tail that reaches ~0 at the segment
    # end so the four segments concatenate without a click.
    return f"(1-exp(-10*t))*exp(-{decay:.3f}*t)*({body})"


def synth_piano(graph: Graph, track: Track) -> str:
    """Warm muted chords with a lowpassed air layer — no low rumble at all."""

    chords = PIANO_CHORDS[track.id]
    segment = SOURCE_SECONDS / len(chords)
    # A slow, warm decay: the chord is still at ~-35 dB when the next one enters,
    # so the bed breathes as one continuous pad instead of a plucked pulse.
    gain = 0.075 if track.variant == 0 else 0.065
    decay = 0.75 if track.variant == 0 else 0.68
    segments: list[str] = []
    for frequencies in chords:
        expression = chord_expression(frequencies, gain, decay)
        source = graph.source(
            f"aevalsrc=exprs='{expression}':sample_rate={SAMPLE_RATE}"
            f":duration={segment:.6f}",
            hint="p",
        )
        # The chord is already ~-35 dB here; this 200 ms release only removes the
        # step into the next chord, it never shortens the audible tail.
        segments.append(
            graph.apply(
                source,
                f"afade=t=out:st={segment - 0.2:.3f}:d=0.2",
                hint="seg",
            )
        )
    joined = graph.merge(
        segments, f"concat=n={len(segments)}:v=0:a=1", hint="ch"
    )
    warm = graph.apply(
        joined,
        f"lowpass=f={PIANO_LOWPASS_HZ},"
        "aecho=0.72:0.48:110|260:0.22|0.12,"
        "pan=stereo|c0=c0|c1=c0",
        hint="warm",
    )

    sides: list[str] = []
    for side in (0, 1):
        air_seed = 1800 + track.variant * 40 + side * 200
        air_src = noise(graph, air_seed, "pink", 0.11)
        air = graph.apply(
            air_src,
            f"highpass=f={LOW_CUT_HZ},lowpass=f=1800,"
            f"volume='{wave(0.11, 0.07, 0.0 if side == 0 else 2.4)}':eval=frame",
            hint="air",
        )
        sides.append(air)
    air_pair = stereo_from_sides(graph, sides[0], sides[1])

    return graph.merge(
        [warm, air_pair], "amix=inputs=2:duration=longest:normalize=0", hint="bed"
    )


def synthesise(track: Track, destination: Path) -> None:
    graph = Graph()
    if track.family == "sea":
        final = synth_sea(graph, track.variant)
    elif track.family == "forest":
        final = synth_forest(graph, track.variant)
    elif track.family == "piano":
        final = synth_piano(graph, track)
    else:  # pragma: no cover - defensive
        raise BuildError(f"no synthesis recipe for family {track.family!r}")

    run(
        [
            which_ffmpeg(),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-filter_complex",
            graph.text(),
            "-map",
            f"[{final}]",
            "-t",
            f"{SOURCE_SECONDS}",
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            str(CHANNELS),
            "-c:a",
            "pcm_f32le",
            str(destination),
        ]
    )


# ---------------------------------------------------------------------------
# Wikimedia Commons — clean CC0 recordings only
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Candidate:
    title: str
    url: str
    licence: str
    duration: float
    size: int


def http_json(url: str) -> dict[str, Any]:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=45) as response:
        return json.loads(response.read().decode("utf-8", "replace"))


def licence_is_cc0(metadata: dict[str, Any]) -> str:
    """Return the licence when the file is CC0 / public domain, else ''."""

    values = []
    for key in ("LicenseShortName", "License", "UsageTerms", "Copyrighted"):
        entry = metadata.get(key) or {}
        value = entry.get("value") if isinstance(entry, dict) else entry
        values.append(str(value or ""))
    text = " ".join(values).strip().lower()
    if not text:
        return ""
    if "cc0" in text:
        return "CC0"
    if "public domain" in text or text in {"pd", "pd-us", "publicdomain"}:
        return "Public domain"
    return ""


def title_is_usable(title: str, keywords: Sequence[str]) -> bool:
    lowered = title.lower()
    if any(word in lowered for word in BAD_TITLE_WORDS):
        return False
    return any(word in lowered for word in keywords)


def search_commons(track: Track) -> list[Candidate]:
    found: list[Candidate] = []
    seen: set[str] = set()
    for query in track.queries:
        params = {
            "action": "query",
            "format": "json",
            "formatversion": "2",
            "generator": "search",
            "gsrsearch": f"{query} filetype:audio",
            "gsrnamespace": "6",
            "gsrlimit": "15",
            "prop": "imageinfo",
            "iiprop": "url|mime|size|extmetadata",
        }
        url = f"{COMMONS_API}?{urllib.parse.urlencode(params)}"
        try:
            payload = http_json(url)
        except (urllib.error.URLError, TimeoutError, ValueError) as error:
            log(f"  commons search failed for {query!r}: {error}")
            continue
        pages = ((payload.get("query") or {}).get("pages") or [])
        for page in pages:
            info = (page.get("imageinfo") or [{}])[0]
            title = str(page.get("title") or "")
            media = str(info.get("mime") or "")
            source = str(info.get("url") or "")
            if not source or not media.startswith("audio/"):
                continue
            if source in seen:
                continue
            metadata = info.get("extmetadata") or {}
            licence = licence_is_cc0(metadata)
            if not licence:
                continue
            if not title_is_usable(title, track.keywords):
                continue
            size = int(info.get("size") or 0)
            if size <= 0 or size > MAX_COMMONS_BYTES:
                continue
            raw_duration = info.get("duration")
            try:
                duration = float(raw_duration) if raw_duration is not None else 0.0
            except (TypeError, ValueError):
                duration = 0.0
            seen.add(source)
            found.append(
                Candidate(
                    title=title,
                    url=source,
                    licence=licence,
                    duration=duration,
                    size=size,
                )
            )
    # Prefer recordings that are clearly longer than one loop and not epics.
    usable = [item for item in found if 24.0 <= item.duration <= 600.0]
    usable.sort(key=lambda item: abs(item.duration - 90.0))
    return usable or found


def download(url: str, destination: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=120) as response:
        with destination.open("wb") as handle:
            shutil.copyfileobj(response, handle)


def materialise_commons(track: Track, destination: Path, workdir: Path) -> str | None:
    candidates = search_commons(track)
    if not candidates:
        log(f"  no clean CC0 recording found for {track.id}")
        return None
    for candidate in candidates[:3]:
        suffix = Path(urllib.parse.urlparse(candidate.url).path).suffix or ".audio"
        raw = workdir / f"{track.id}-commons{suffix}"
        try:
            log(
                f"  commons candidate: {candidate.title} "
                f"({candidate.licence}, {candidate.duration:.1f}s)"
            )
            download(candidate.url, raw)
            summary = media_summary(raw)
        except (urllib.error.URLError, TimeoutError, BuildError, ValueError) as error:
            log(f"  candidate rejected: {error}")
            raw.unlink(missing_ok=True)
            continue
        if summary["duration"] < SOURCE_SECONDS + 1.0:
            log(f"  candidate too short ({summary['duration']:.1f}s)")
            raw.unlink(missing_ok=True)
            continue
        offset = 0.0
        if summary["duration"] > SOURCE_SECONDS + 3.0:
            offset = min(2.0, summary["duration"] - SOURCE_SECONDS - 1.0)
        run(
            [
                which_ffmpeg(),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                f"{offset:.3f}",
                "-i",
                str(raw),
                "-t",
                f"{SOURCE_SECONDS}",
                "-ar",
                str(SAMPLE_RATE),
                "-ac",
                str(CHANNELS),
                "-c:a",
                "pcm_f32le",
                str(destination),
            ]
        )
        raw.unlink(missing_ok=True)
        return f"commons:{candidate.licence}:{candidate.title}"
    return None


# ---------------------------------------------------------------------------
# The clean chain: hum cut → soft top → loop seam → linear loudness
# ---------------------------------------------------------------------------


def loop_filtergraph() -> str:
    """21.5 s of material → one seamless 20 s loop."""

    return (
        f"[0:a]aformat=sample_fmts=fltp:sample_rates={SAMPLE_RATE}"
        f":channel_layouts=stereo,"
        f"highpass=f={LOW_CUT_HZ},lowpass=f={HIGH_CUT_HZ}[clean];"
        "[clean]asplit=3[c0][c1][c2];"
        f"[c0]atrim=start=0:end={CROSSFADE_SECONDS},asetpts=PTS-STARTPTS,"
        f"afade=t=in:st=0:d={CROSSFADE_SECONDS}[head];"
        f"[c1]atrim=start={CROSSFADE_SECONDS}:end={LOOP_SECONDS},"
        "asetpts=PTS-STARTPTS[mid];"
        f"[c2]atrim=start={LOOP_SECONDS}:end={SOURCE_SECONDS},"
        "asetpts=PTS-STARTPTS,"
        f"afade=t=out:st=0:d={CROSSFADE_SECONDS}[tail];"
        # The tail (20 → 21.5 s) dissolves into the head (0 → 1.5 s) with a
        # linear equal-sum crossfade, and the rendered file starts at the tail.
        # The loop point therefore becomes continuous: out[0] == out[20].
        "[tail][head]amix=inputs=2:duration=longest:normalize=0[seam];"
        "[seam][mid]concat=n=2:v=0:a=1[loop]"
    )


def measure_loudness(path: Path) -> dict[str, str]:
    """First loudnorm pass: measure the finished loop, change nothing."""

    result = run(
        [
            which_ffmpeg(),
            "-hide_banner",
            "-nostats",
            "-i",
            str(path),
            "-af",
            f"loudnorm={LOUDNESS}:print_format=json",
            "-f",
            "null",
            "-",
        ],
        capture=True,
    )
    blocks = re.findall(r"\{[^{}]*\}", result.stderr or "", re.S)
    if not blocks:
        raise BuildError("loudnorm did not print its measurement block")
    data = json.loads(blocks[-1])
    for key in ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset"):
        if key not in data:
            raise BuildError(f"loudnorm measurement missing {key!r}")
    return data


def measure_dynamics(path: Path) -> dict[str, float]:
    """Loudness range and the 1-second RMS spread — how much the bed breathes.

    The 0.11 Hz swell is the point of these beds, so the build proves it is still
    there in the delivered file instead of trusting the loudness target alone.
    The swell is measured on the decoded samples (8 kHz mono is plenty for a
    9-second envelope) rather than parsed out of a running status line.
    """

    ebur = run(
        [
            which_ffmpeg(),
            "-hide_banner",
            "-nostats",
            "-i",
            str(path),
            "-af",
            "ebur128=peak=true",
            "-f",
            "null",
            "-",
        ],
        capture=True,
    )
    text = ebur.stderr or ""

    def last(pattern: str) -> float:
        matches = re.findall(pattern, text)
        return float(matches[-1]) if matches else -1.0

    pcm = path.with_suffix(".swell.pcm")
    run(
        [
            which_ffmpeg(),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(path),
            "-ac",
            "1",
            "-ar",
            "8000",
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            str(pcm),
        ]
    )
    samples = array.array("h")
    samples.frombytes(pcm.read_bytes())
    pcm.unlink(missing_ok=True)

    window = 8000  # one second
    levels: list[float] = []
    for start in range(0, len(samples) - window + 1, window):
        chunk = samples[start : start + window]
        power = sum(float(value) * float(value) for value in chunk) / window
        levels.append(20.0 * math.log10(math.sqrt(power)) if power > 0 else -120.0)

    spread = 0.0
    if len(levels) >= 4:
        levels.sort()
        low = levels[max(0, int(len(levels) * 0.1))]
        high = levels[min(len(levels) - 1, int(len(levels) * 0.9))]
        spread = high - low

    return {
        "lra": last(r"LRA:\s*(-?[\d.]+)\s*LU"),
        "lra_low": last(r"LRA low:\s*(-?[\d.]+)\s*LUFS"),
        "lra_high": last(r"LRA high:\s*(-?[\d.]+)\s*LUFS"),
        "rms_spread_db": round(spread, 2),
    }


def render_loop(source: Path, destination: Path, workdir: Path) -> dict[str, str]:
    """Clean chain, one static loudness gain, a peak limiter, then the MP3.

    loudnorm measures the finished loop and sets the target. Its *dynamic* mode
    would neutralise the 0.11 Hz swell within a few seconds, so the measured
    offset is applied once as a static gain and a look-ahead limiter catches the
    peaks. If the peak budget leaves room, the offset is applied by loudnorm
    itself in linear mode instead — same result, one less stage.
    """

    loop_wav = workdir / f"{destination.stem}-loop.wav"
    run(
        [
            which_ffmpeg(),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(source),
            "-filter_complex",
            loop_filtergraph(),
            "-map",
            "[loop]",
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            str(CHANNELS),
            "-c:a",
            "pcm_f32le",
            str(loop_wav),
        ]
    )

    measured = measure_loudness(loop_wav)
    gain_db = TARGET_I - float(measured["input_i"])
    peak_after_gain = float(measured["input_tp"]) + gain_db

    if peak_after_gain <= -3.0:
        # The peaks already fit: let loudnorm apply one linear offset.
        linear = (
            f"loudnorm={LOUDNESS}"
            f":measured_I={measured['input_i']}"
            f":measured_TP={measured['input_tp']}"
            f":measured_LRA={measured['input_lra']}"
            f":measured_thresh={measured['input_thresh']}"
            f":offset={measured['target_offset']}"
            ":linear=true"
        )
        shaped = loop_wav
        apply_filter = f"{linear},aresample={SAMPLE_RATE}"
    else:
        # One static gain for the whole bed, then a look-ahead limiter. Two
        # passes converge: limiting removes a little energy, the residual is
        # folded back into the gain. The swell is never tracked, only the peaks.
        shaped = workdir / f"{destination.stem}-shaped.wav"
        apply_filter = ""
        for _ in range(3):
            run(
                [
                    which_ffmpeg(),
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-i",
                    str(loop_wav),
                    "-af",
                    f"volume={gain_db:.3f}dB,"
                    f"alimiter=limit={LIMIT_LINEAR}:attack=5:release=90:level=0,"
                    f"aresample={SAMPLE_RATE}",
                    "-ar",
                    str(SAMPLE_RATE),
                    "-ac",
                    str(CHANNELS),
                    "-c:a",
                    "pcm_f32le",
                    str(shaped),
                ]
            )
            residual = TARGET_I - float(measure_loudness(shaped)["input_i"])
            if abs(residual) <= 0.25:
                break
            gain_db += residual

    run(
        [
            which_ffmpeg(),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(shaped),
            "-af",
            apply_filter or f"aresample={SAMPLE_RATE}",
            "-c:a",
            "libmp3lame",
            "-b:a",
            BITRATE,
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            str(CHANNELS),
            "-write_xing",
            "1",
            "-id3v2_version",
            "0",
            str(destination),
        ]
    )
    if shaped != loop_wav:
        shaped.unlink(missing_ok=True)
    loop_wav.unlink(missing_ok=True)
    return measured


def measure_levels(path: Path) -> dict[str, float]:
    """Peak / RMS of the finished MP3, plus the residual under 80 Hz.

    The sub-bass residual is the objective proof that the 150 Hz highpass did
    its job and that nothing hums on a phone speaker.
    """

    def astats(filters: str) -> tuple[float, float]:
        result = run(
            [
                which_ffmpeg(),
                "-hide_banner",
                "-nostats",
                "-i",
                str(path),
                "-af",
                f"{filters}{',' if filters else ''}astats=metadata=0:reset=0",
                "-f",
                "null",
                "-",
            ],
            capture=True,
        )
        peaks = re.findall(r"Peak level dB:\s*(-?[\d.]+|-inf)", result.stderr or "")
        rms = re.findall(r"RMS level dB:\s*(-?[\d.]+|-inf)", result.stderr or "")
        return _db(peaks[-1] if peaks else "-inf"), _db(rms[-1] if rms else "-inf")

    peak, rms = astats("")
    _, low = astats("lowpass=f=80")
    return {"peak_db": peak, "rms_db": rms, "low_band_rms_db": low}


def _db(value: str) -> float:
    try:
        return float(value)
    except ValueError:
        return -120.0


# ---------------------------------------------------------------------------
# S3
# ---------------------------------------------------------------------------


def s3_client(env: dict[str, str]) -> Any:
    try:
        import boto3
        from botocore.config import Config
    except ImportError as error:  # pragma: no cover - CI installs boto3
        raise BuildError(
            "boto3 is required for the upload; install it with "
            "'python -m pip install boto3'"
        ) from error

    config = Config(
        signature_version="s3v4",
        retries={"max_attempts": 4, "mode": "standard"},
        connect_timeout=15,
        read_timeout=120,
    )
    return boto3.client(
        "s3",
        endpoint_url=env["S3_ENDPOINT"],
        aws_access_key_id=env["S3_ACCESS_KEY"],
        aws_secret_access_key=env["S3_SECRET_KEY"],
        region_name=env.get("AWS_DEFAULT_REGION", "").strip() or DEFAULT_REGION,
        config=config,
    )


def upload(client: Any, bucket: str, key: str, path: Path) -> None:
    client.upload_file(
        str(path),
        bucket,
        key,
        ExtraArgs={
            "ContentType": MP3_CONTENT_TYPE,
            "CacheControl": CACHE_CONTROL,
        },
    )


def verify_public(url: str, attempts: int = 6, delay: float = 4.0) -> dict[str, str]:
    """HEAD the public object until the CDN agrees it exists."""

    last = "no attempt"
    for attempt in range(1, attempts + 1):
        request = urllib.request.Request(
            url, method="HEAD", headers={"User-Agent": USER_AGENT}
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                headers = {
                    "status": str(response.status),
                    "content_type": response.headers.get("Content-Type", ""),
                    "cache_control": response.headers.get("Cache-Control", ""),
                    "content_length": response.headers.get("Content-Length", ""),
                }
                if response.status == 200:
                    return headers
                last = f"HTTP {response.status}"
        except (urllib.error.URLError, TimeoutError) as error:
            last = str(error)
        if attempt < attempts:
            time.sleep(delay)
    raise BuildError(f"{url} is not publicly readable: {last}")


# ---------------------------------------------------------------------------
# Build orchestrator
# ---------------------------------------------------------------------------


def build_track(
    track: Track,
    *,
    source_mode: str,
    outdir: Path,
    workdir: Path,
) -> dict[str, Any]:
    log(f"• {track.id} — {track.title}")
    raw = workdir / f"{track.id}-source.wav"
    origin = "synth"

    if source_mode in {"auto", "commons"} and track.queries:
        try:
            found = materialise_commons(track, raw, workdir)
        except (urllib.error.URLError, TimeoutError, ValueError) as error:
            log(f"  commons unavailable: {error}")
            found = None
        if found:
            origin = found
        elif source_mode == "commons":
            raise BuildError(f"{track.id}: no clean CC0 recording on Wikimedia Commons")
    if not raw.exists():
        log(f"  synthesising {track.id} with ffmpeg (0.11 Hz swell)")
        synthesise(track, raw)

    raw_summary = media_summary(raw)
    if abs(raw_summary["duration"] - SOURCE_SECONDS) > 0.1:
        raise BuildError(
            f"{track.id}: raw material is {raw_summary['duration']:.3f}s, "
            f"expected {SOURCE_SECONDS:.1f}s"
        )

    mp3 = outdir / f"{track.id}.mp3"
    render_loop(raw, mp3, workdir)
    raw.unlink(missing_ok=True)

    summary = media_summary(mp3)
    if abs(summary["duration"] - LOOP_SECONDS) > 0.12:
        raise BuildError(
            f"{track.id}: loop is {summary['duration']:.3f}s, "
            f"expected {LOOP_SECONDS:.1f}s"
        )
    if summary["sample_rate"] != SAMPLE_RATE or summary["channels"] != CHANNELS:
        raise BuildError(
            f"{track.id}: expected {SAMPLE_RATE} Hz / {CHANNELS} ch, got "
            f"{summary['sample_rate']} Hz / {summary['channels']} ch"
        )
    if summary["bit_rate"] < 170_000:
        raise BuildError(f"{track.id}: bitrate {summary['bit_rate']} is below 192k")

    levels = measure_levels(mp3)
    if levels["low_band_rms_db"] > levels["rms_db"] - 12.0:
        log(
            f"  warning: {track.id} still carries energy under 80 Hz "
            f"({levels['low_band_rms_db']:.1f} dB vs {levels['rms_db']:.1f} dB)"
        )

    # What matters is the loudness of the delivered MP3, not of the material
    # before normalisation. loudnorm's measurement pass reports both.
    final = measure_loudness(mp3)
    final_i = float(final["input_i"])
    final_tp = float(final["input_tp"])
    dynamics = measure_dynamics(mp3)
    if abs(final_i - TARGET_I) > 1.0:
        raise BuildError(
            f"{track.id}: delivered loudness is {final_i:.2f} LUFS, "
            f"target is {TARGET_I:.0f} ± 1 LUFS"
        )
    if final_tp > -2.5:
        raise BuildError(
            f"{track.id}: true peak {final_tp:.2f} dBTP is above the -3 dBTP ceiling"
        )
    if dynamics["rms_spread_db"] < 2.0:
        log(
            f"  warning: {track.id} breathes only "
            f"{dynamics['rms_spread_db']:.1f} dB across its seconds"
        )

    log(
        f"  ✓ {track.id}: {summary['duration']:.2f}s, {summary['bit_rate'] // 1000} kbps, "
        f"{summary['sample_rate']} Hz / {summary['channels']} ch, "
        f"{final_i:.2f} LUFS, true peak {final_tp:.1f} dBTP, "
        f"LRA {dynamics['lra']:.1f} LU, swell {dynamics['rms_spread_db']:.1f} dB, "
        f"peak {levels['peak_db']:.1f} dB, rms {levels['rms_db']:.1f} dB, "
        f"under-80Hz {levels['low_band_rms_db']:.1f} dB"
    )
    return {
        "id": track.id,
        "title": track.title,
        "family": track.family,
        "origin": origin,
        "path": str(mp3),
        "bytes": summary["size"],
        "sha256": sha256_of(mp3),
        "duration": summary["duration"],
        "bit_rate": summary["bit_rate"],
        "sample_rate": summary["sample_rate"],
        "channels": summary["channels"],
        "loudness_lufs": final_i,
        "true_peak_dbtp": final_tp,
        "loudness_range_lu": dynamics["lra"],
        "swell_db": dynamics["rms_spread_db"],
        "peak_db": levels["peak_db"],
        "rms_db": levels["rms_db"],
        "low_band_rms_db": levels["low_band_rms_db"],
    }


def print_plan(prefix: str, public_base: str, only: Sequence[str]) -> None:
    log("Yoursanctuary — audio-v2 plan (no ffmpeg, no network)")
    log(f"  contract : {LOOP_SECONDS:.0f}s loop, {BITRATE}, {SAMPLE_RATE} Hz, {CHANNELS} ch")
    log(f"  seam     : {CROSSFADE_SECONDS:.1f}s crossfade of the tail into the head")
    log(f"  filters  : highpass={LOW_CUT_HZ} → lowpass={HIGH_CUT_HZ} → loudnorm={LOUDNESS}")
    log(f"  piano    : lowpass={PIANO_LOWPASS_HZ}, {WAVE_HZ} Hz swell")
    log(f"  upload   : s3://<bucket>/{prefix}/ (Cache-Control: {CACHE_CONTROL})")
    log(f"  public   : {public_base}/{prefix}/<id>.mp3")
    for track in tracks_to_build(only):
        log(f"  • {track.id:<10} {track.title}")


def parse_args(argv: Sequence[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build the six clean Yoursanctuary audio beds and upload them."
    )
    parser.add_argument(
        "--source",
        choices=("auto", "synth", "commons"),
        default="auto",
        help="auto = clean CC0 on Wikimedia Commons first, then ffmpeg synthesis",
    )
    parser.add_argument(
        "--only",
        default="",
        help="comma separated track ids (default: all six)",
    )
    parser.add_argument("--out", default="", help="output directory")
    parser.add_argument("--bucket", default="", help="S3 bucket")
    parser.add_argument("--prefix", default=DEFAULT_PREFIX, help="S3 key prefix")
    parser.add_argument(
        "--public-base", default=DEFAULT_PUBLIC_BASE, help="public CDN base URL"
    )
    parser.add_argument("--no-upload", action="store_true", help="build only")
    parser.add_argument(
        "--no-verify", action="store_true", help="skip the public URL check"
    )
    parser.add_argument(
        "--print-plan", action="store_true", help="print the plan and exit"
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    # CI is UTF-8; a Windows console may not be, and the build must never die
    # on a status glyph.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (ValueError, OSError):  # pragma: no cover - exotic consoles
                pass
    args = parse_args(argv or sys.argv[1:])
    prefix = args.prefix.strip("/")
    public_base = args.public_base.strip().rstrip("/")
    only = [item for item in args.only.split(",") if item.strip()]

    if args.print_plan:
        print_plan(prefix, public_base, only)
        return 0

    tracks = tracks_to_build(only)
    bucket = args.bucket.strip() or os.environ.get("S3_BUCKET", "").strip()
    bucket = bucket or DEFAULT_BUCKET
    endpoint = os.environ.get("S3_ENDPOINT", "").strip().rstrip("/")

    if not args.no_upload:
        missing = [
            name
            for name in ("S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_ENDPOINT")
            if not os.environ.get(name, "").strip()
        ]
        if missing:
            raise BuildError(f"missing S3 environment: {', '.join(missing)}")
        endpoint = endpoint or DEFAULT_ENDPOINT
    env = {
        "S3_ENDPOINT": endpoint or DEFAULT_ENDPOINT,
        "S3_ACCESS_KEY": os.environ.get("S3_ACCESS_KEY", ""),
        "S3_SECRET_KEY": os.environ.get("S3_SECRET_KEY", ""),
        "AWS_DEFAULT_REGION": os.environ.get("AWS_DEFAULT_REGION", DEFAULT_REGION),
    }

    outdir = Path(args.out) if args.out else Path(tempfile.mkdtemp(prefix="audio-v2-"))
    outdir.mkdir(parents=True, exist_ok=True)
    workdir = Path(tempfile.mkdtemp(prefix="audio-v2-work-"))

    log(f"Building {len(tracks)} bed(s) from source mode {args.source!r}")
    log(f"  output : {outdir}")
    log(f"  bucket : {bucket}/{prefix}/  ({env['S3_ENDPOINT']})")

    results: list[dict[str, Any]] = []
    failures = 0
    try:
        for track in tracks:
            try:
                results.append(
                    build_track(
                        track, source_mode=args.source, outdir=outdir, workdir=workdir
                    )
                )
            except BuildError as error:
                failures += 1
                log(f"  ✗ {track.id}: {error}")
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

    if failures:
        raise BuildError(f"{failures} track(s) failed to build")

    client = None
    if not args.no_upload:
        client = s3_client(env)
        for item in results:
            key = f"{prefix}/{item['id']}.mp3"
            upload(client, bucket, key, Path(item["path"]))
            item["key"] = key
            item["url"] = f"{public_base}/{key}"
            log(f"  ↑ {item['url']} ({item['bytes']} bytes)")

    if not args.no_upload and not args.no_verify:
        for item in results:
            headers = verify_public(item["url"])
            item["verified"] = headers
            log(
                f"  ✓ public {item['url']} — HTTP {headers['status']}, "
                f"{headers['content_type']}, {headers['cache_control']}"
            )
            if "audio/mpeg" not in headers["content_type"]:
                log(f"  warning: content-type is {headers['content_type']!r}")
            if "immutable" not in headers["cache_control"]:
                log(f"  warning: cache-control is {headers['cache_control']!r}")

    manifest = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source_mode": args.source,
        "bucket": bucket,
        "prefix": prefix,
        "public_base": public_base,
        "cache_control": CACHE_CONTROL,
        "contract": {
            "loop_seconds": LOOP_SECONDS,
            "crossfade_seconds": CROSSFADE_SECONDS,
            "bitrate": BITRATE,
            "sample_rate": SAMPLE_RATE,
            "channels": CHANNELS,
            "low_cut_hz": LOW_CUT_HZ,
            "high_cut_hz": HIGH_CUT_HZ,
            "loudness": LOUDNESS,
            "wave_hz": WAVE_HZ,
        },
        "tracks": results,
    }
    manifest_path = outdir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    log(f"Manifest: {manifest_path}")
    log(f"Done: {len(results)} bed(s) built" + ("" if args.no_upload else ", uploaded, verified"))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BuildError as exc:
        print(f"build_audio: {exc}", file=sys.stderr)
        raise SystemExit(1)
