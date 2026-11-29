#!/usr/bin/env python3
"""Yoursanctuary — cloud builder for the fifteen live audio beds, v9.

The script runs **only** inside GitHub Actions (`.github/workflows/build-audio.yml`):
it never touches the owner's machine, never opens a browser and never encodes a
video. It produces fifteen 22-second seamless beds from real CC0 / open-licence
field and piano recordings and uploads them to ``s3://<bucket>/audio-v2/`` with a
one-year immutable cache header.

The masters are real recordings: ocean surf, mountain wind, forest air, rain on
leaves and warm ambient piano. They come from Wikimedia Commons (including
Freesound field recordings that have been mirrored there) and are downloaded
through the public Commons API. There is no synthetic-noise fallback: a missing
recording is a build failure, not a quiet replacement.

Every bed is built the same way:

1. ``highpass=f=135``      — the sub-bass rumble a phone speaker renders as hum;
2. ``lowpass=f=7500``      — the brittle top of codec noise and hiss;
3. a 2.0 s loop seam       — the tail of the 24 s render dissolves into its head;
4. ``loudnorm=I=-19:TP=-3:LRA=7`` — measured on the finished loop. The measured
   offset is applied as *one static gain* and a look-ahead limiter catches the
   peaks, because loudnorm's dynamic mode would pump the slow natural swell
   away. (When the peak budget allows, the same offset is applied by loudnorm
   itself in ``linear`` mode.)

Tracks (22 s, 192 kbps, 44.1 kHz, stereo):

* ``sea-01`` .. ``sea-04``       — ocean, surf, pebble beach and flowing water;
* ``forest-01`` .. ``forest-04`` — pine wind, woodland air and a misty valley;
* ``rain-01`` .. ``rain-03``     — soft rain on leaves, woods and open air;
* ``piano-01`` .. ``piano-04``   — warm ambient / neoclassical piano, no words.

Usage (cloud)::

    python scripts/build_audio.py --source auto
    python scripts/build_audio.py --source curated --only sea-01,piano-03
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
from typing import Any, Sequence


# ---------------------------------------------------------------------------
# Fixed audio contract — mirrored in audio.js and AGENTS.md section 7.
# ---------------------------------------------------------------------------

SAMPLE_RATE = 44_100
CHANNELS = 2
BITRATE = "192k"
LOOP_SECONDS = 22.0
CROSSFADE_SECONDS = 2.0
SOURCE_SECONDS = LOOP_SECONDS + CROSSFADE_SECONDS  # 24.0 s of raw material
MIN_SOURCE_SECONDS = SOURCE_SECONDS + 2.0
LOW_CUT_HZ = 135          # highpass: kills the hum / boom of a phone speaker
HIGH_CUT_HZ = 7500        # lowpass: softens the brittle top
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
USER_AGENT = "YoursanctuaryAudioBot/1.1 (https://yoursanctuary.ru; audio-v2 build)"
MAX_SOURCE_BYTES = 96 * 1024 * 1024

# A title that promises speech, a concert or thunder can never be a quiet bed.
BAD_TITLE_WORDS = (
    "voice",
    "speech",
    "talking",
    "interview",
    "podcast",
    "radio",
    "concert",
    "choir",
    "vocal",
    "song",
    "singing",
    "remix",
    "beat",
    "podfic",
    "audiobook",
    "lecture",
    "thunder",
    "storm",
)


class BuildError(RuntimeError):
    """A fatal, actionable build problem."""


# ---------------------------------------------------------------------------
# Track table — fifteen beds, four families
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
    # --- sea ---------------------------------------------------------------
    Track(
        id="sea-01",
        family="sea",
        title="Sea — a tropical shore breathing",
        queries=("ocean waves", "sea waves beach"),
        keywords=("sea", "ocean", "wave", "waves", "surf", "beach", "shore", "coast", "water"),
        variant=0,
    ),
    Track(
        id="sea-02",
        family="sea",
        title="Sea — pebbles under a breaking wave",
        queries=("pebble beach waves", "beach surf stones"),
        keywords=("sea", "ocean", "wave", "waves", "surf", "beach", "shore", "pebble", "water"),
        variant=1,
    ),
    Track(
        id="sea-03",
        family="sea",
        title="Sea — light surf on a lake shore",
        queries=("lake surf", "waves on the shore"),
        keywords=("sea", "ocean", "wave", "waves", "surf", "beach", "shore", "water", "lake"),
        variant=2,
    ),
    Track(
        id="sea-04",
        family="sea",
        title="Sea — water pulling through stones",
        queries=("ocean waves shore", "stream water"),
        keywords=("sea", "ocean", "wave", "waves", "surf", "shore", "water", "stream", "river"),
        variant=3,
    ),
    # --- forest ------------------------------------------------------------
    Track(
        id="forest-01",
        family="forest",
        title="Forest — wind in a Swedish pine wood",
        queries=("wind in pine forest", "coniferous forest wind"),
        keywords=("forest", "pine", "tree", "trees", "wind", "wood", "woodland", "conifer"),
        variant=0,
    ),
    Track(
        id="forest-02",
        family="forest",
        title="Forest — air moving through the canopy",
        queries=("wind in forest", "forest wind"),
        keywords=("forest", "tree", "trees", "wind", "wood", "leaves", "woodland"),
        variant=1,
    ),
    Track(
        id="forest-03",
        family="forest",
        title="Forest — a distant clearing at dusk",
        queries=("forest ambience", "woodland ambience"),
        keywords=("forest", "tree", "trees", "wind", "wood", "woodland", "leaves", "bird"),
        variant=2,
    ),
    Track(
        id="forest-04",
        family="forest",
        title="Forest — a misty wood with crows",
        queries=("forest ambience", "forest birds wind"),
        keywords=("forest", "tree", "trees", "wind", "wood", "woodland", "ambience"),
        variant=3,
    ),
    # --- rain --------------------------------------------------------------
    Track(
        id="rain-01",
        family="rain",
        title="Rain — soft drops on leaves",
        queries=("rain on leaves", "rain forest"),
        keywords=("rain", "rainfall", "leaves", "leaf", "forest", "drizzle"),
        variant=0,
    ),
    Track(
        id="rain-02",
        family="rain",
        title="Rain — steady rain in the woods",
        queries=("rain in the woods", "woodland rain"),
        keywords=("rain", "rainfall", "woods", "wood", "forest", "drizzle"),
        variant=1,
    ),
    Track(
        id="rain-03",
        family="rain",
        title="Rain — drops on open ground",
        queries=("rain drops", "light rainfall"),
        keywords=("rain", "rainfall", "drop", "drops", "drizzle", "shower"),
        variant=2,
    ),
    # --- piano -------------------------------------------------------------
    Track(
        id="piano-01",
        family="piano",
        title="Piano — a warm, restrained theme",
        queries=("ambient piano", "neoclassical piano"),
        keywords=("piano", "ambient", "neoclassical", "improvisation"),
        variant=0,
    ),
    Track(
        id="piano-02",
        family="piano",
        title="Piano — the long winter light",
        queries=("ambient piano", "sad piano"),
        keywords=("piano", "ambient", "neoclassical", "nocturne"),
        variant=1,
    ),
    Track(
        id="piano-03",
        family="piano",
        title="Piano — slow notes after midnight",
        queries=("ambient piano", "piano improvisation"),
        keywords=("piano", "ambient", "improvisation", "nocturne"),
        variant=2,
    ),
    Track(
        id="piano-04",
        family="piano",
        title="Piano — a nocturne in the dark",
        queries=("piano nocturne", "chopin nocturne"),
        keywords=("piano", "nocturne", "chopin", "classical"),
        variant=3,
    ),
)

TRACKS_BY_ID = {track.id: track for track in TRACKS}
FAMILY_ORDER = ("sea", "forest", "rain", "piano")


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
# Curated real recordings
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Source:
    title: str
    url: str
    licence: str
    author: str
    duration: float
    origin: str = "Wikimedia Commons"

    @property
    def page(self) -> str:
        return "https://commons.wikimedia.org/wiki/" + urllib.parse.quote(
            self.title.replace(" ", "_"), safe=""
        )


def _commons(title: str, url: str, licence: str, author: str, duration: float) -> Source:
    return Source(
        title=title,
        url=url.split("?")[0],
        licence=licence,
        author=author,
        duration=duration,
    )


# Verified public objects (HEAD-checked in the cloud build). The order is
# meaningful: the n-th track of a family starts at the n-th source, so no two
# beds of one family ever share a recording.
SEA_SOURCES: tuple[Source, ...] = (
    _commons(
        "File:Ocean Waves on a Tropical Beach.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/6/64/Ocean_Waves_on_a_Tropical_Beach.ogg",
        "CC0",
        "Jarrod Stanley (J.D. Savanyu)",
        384.268,
    ),
    _commons(
        "File:On a pebble beach.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/7/73/On_a_pebble_beach.ogg",
        "Public domain",
        "earthcalling (PDSounds)",
        40.359,
    ),
    _commons(
        "File:Lake Okeechobee Surf in April 2016.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/b/b0/Lake_Okeechobee_Surf_in_April_2016.ogg",
        "CC BY-SA 4.0",
        "Andrew Migneault",
        332.301,
    ),
    _commons(
        "File:Oceanwavescrushing.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/f/f1/Oceanwavescrushing.ogg",
        "CC BY 3.0",
        "Luftrum (Freesound)",
        120.0,
    ),
    _commons(
        "File:Swale.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/8/84/Swale.ogg",
        "CC0",
        "Ksd5",
        31.028,
    ),
    _commons(
        "File:433589 jackthemurray stream-river-water-up-close.wav",
        "https://upload.wikimedia.org/wikipedia/commons/5/54/433589_jackthemurray_stream-river-water-up-close.wav",
        "CC0",
        "jackthemurray (Freesound)",
        68.889,
    ),
    _commons(
        "File:NausetBeach.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/d/d3/NausetBeach.ogg",
        "CC BY-SA 4.0",
        "Groov3",
        343.493,
    ),
)

FOREST_SOURCES: tuple[Source, ...] = (
    _commons(
        "File:Wind in Swedish pine forest at 25 mps.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/f/f3/Wind_in_Swedish_pine_forest_at_25_mps.ogg",
        "CC BY-SA 4.0",
        "W.carter",
        60.48,
    ),
    _commons(
        "File:Wind in forest (Gravity Sound).wav",
        "https://upload.wikimedia.org/wikipedia/commons/4/47/Wind_in_forest_%28Gravity_Sound%29.wav",
        "CC BY 4.0",
        "Gravity Sound",
        52.0,
    ),
    _commons(
        "File:Dobroide - 20060824.forest03 (cc-by) (freesound).wav",
        "https://upload.wikimedia.org/wikipedia/commons/1/13/Dobroide_-_20060824.forest03_%28cc-by%29_%28freesound%29.wav",
        "CC BY 3.0",
        "dobroide (Freesound)",
        52.863,
    ),
    _commons(
        "File:20090610 0 ambience.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/0/0a/20090610_0_ambience.ogg",
        "Public domain",
        "nille (PDSounds)",
        123.429,
    ),
    _commons(
        "File:Forest ambience (Gravity Sound).wav",
        "https://upload.wikimedia.org/wikipedia/commons/b/be/Forest_ambience_%28Gravity_Sound%29.wav",
        "CC BY 4.0",
        "Gravity Sound",
        33.0,
    ),
    _commons(
        "File:The Loyalist - Jungle.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/3/34/The_Loyalist_-_Jungle.ogg",
        "CC BY 3.0",
        "The Loyalist",
        228.911,
    ),
    _commons(
        "File:Birds in mixed forest.wav",
        "https://upload.wikimedia.org/wikipedia/commons/8/8e/Birds_in_mixed_forest.wav",
        "CC BY-SA 3.0",
        "De Auditieve Dienst",
        229.3,
    ),
)

RAIN_SOURCES: tuple[Source, ...] = (
    _commons(
        "File:Rain on leaves (Gravity Sound).wav",
        "https://upload.wikimedia.org/wikipedia/commons/9/92/Rain_on_leaves_%28Gravity_Sound%29.wav",
        "CC BY 4.0",
        "Gravity Sound",
        84.0,
    ),
    _commons(
        "File:Bourne woods rain 2020-05-10 0757.mp3",
        "https://upload.wikimedia.org/wikipedia/commons/b/ba/Bourne_woods_rain_2020-05-10_0757.mp3",
        "CC BY-SA 4.0",
        "Robert EA Harvey",
        52.224,
    ),
    _commons(
        "File:Rain drops (Gravity Sound).wav",
        "https://upload.wikimedia.org/wikipedia/commons/6/6b/Rain_drops_%28Gravity_Sound%29.wav",
        "CC BY 4.0",
        "Gravity Sound",
        78.545,
    ),
    _commons(
        "File:Sound of light rainfall.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/1/15/Sound_of_light_rainfall.ogg",
        "CC BY-SA 4.0",
        "Mijesty",
        60.256,
    ),
    _commons(
        "File:Rain (1).ogg",
        "https://upload.wikimedia.org/wikipedia/commons/0/0e/Rain_%281%29.ogg",
        "Public domain",
        "ezwa",
        44.957,
    ),
    _commons(
        "File:October rain in Nepal.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/7/73/October_rain_in_Nepal.ogg",
        "CC BY-SA 4.0",
        "Nirmal Dulal",
        60.929,
    ),
)

PIANO_SOURCES: tuple[Source, ...] = (
    _commons(
        "File:Kai Engel - 02 - Meekness.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/d/de/Kai_Engel_-_02_-_Meekness.ogg",
        "CC BY 4.0",
        "Kai Engel",
        163.517,
    ),
    _commons(
        "File:Scott Buckley – The Long Dark (Ambient Neoclassical Piano).ogg",
        "https://upload.wikimedia.org/wikipedia/commons/9/95/Scott_Buckley_%E2%80%93_The_Long_Dark_%28Ambient_Neoclassical_Piano%29.ogg",
        "CC BY 3.0",
        "Scott Buckley",
        439.972,
    ),
    _commons(
        "File:Chris Zabriskie - 07 - Its Always Too Late to Start Over.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/a/a6/Chris_Zabriskie_-_07_-_Its_Always_Too_Late_to_Start_Over.ogg",
        "CC BY 4.0",
        "Chris Zabriskie",
        300.069,
    ),
    _commons(
        "File:Chopin Nocturne Op.27 No.1.oga",
        "https://upload.wikimedia.org/wikipedia/commons/e/e0/Chopin_Nocturne_Op.27_No.1.oga",
        "Public domain",
        "Frédéric Chopin, performed by a Commons pianist",
        49.319,
    ),
    _commons(
        "File:Ambient music test, Yamaha CK61.flac",
        "https://upload.wikimedia.org/wikipedia/commons/4/49/Ambient_music_test%2C_Yamaha_CK61.flac",
        "CC0",
        "Wilfredor",
        197.754,
    ),
    _commons(
        "File:Placid Ambient by MusicLFiles.ogg",
        "https://upload.wikimedia.org/wikipedia/commons/5/53/Placid_Ambient_by_MusicLFiles.ogg",
        "CC BY 4.0",
        "MusicLFiles",
        141.001,
    ),
)

SOURCE_POOLS: dict[str, tuple[Source, ...]] = {
    "sea": SEA_SOURCES,
    "forest": FOREST_SOURCES,
    "rain": RAIN_SOURCES,
    "piano": PIANO_SOURCES,
}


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
# Fetching a real recording
# ---------------------------------------------------------------------------


def http_json(url: str) -> dict[str, Any]:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=45) as response:
        return json.loads(response.read().decode("utf-8", "replace"))


def download(url: str, destination: Path, attempts: int = 5) -> None:
    last: Exception | None = None
    for attempt in range(1, attempts + 1):
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(request, timeout=180) as response:
                size = int(response.headers.get("Content-Length") or 0)
                if size > MAX_SOURCE_BYTES:
                    raise BuildError(
                        f"source is {size / 1024 / 1024:.1f} MB, "
                        f"above the {MAX_SOURCE_BYTES // 1024 // 1024} MB cap"
                    )
                with destination.open("wb") as handle:
                    shutil.copyfileobj(response, handle)
            if destination.stat().st_size <= 0:
                raise BuildError("downloaded an empty file")
            return
        except urllib.error.HTTPError as error:
            last = error
            destination.unlink(missing_ok=True)
            if error.code == 429:
                # Wikimedia asks bots to slow down rather than fail. Respect its
                # Retry-After and grow the pause on every further attempt.
                retry_after = 0
                try:
                    retry_after = int(error.headers.get("Retry-After") or 0)
                except (TypeError, ValueError):
                    retry_after = 0
                wait = max(20, retry_after, 15 * attempt)
                log(f"  rate limited by the source; waiting {wait}s before retry")
                time.sleep(wait)
                continue
            if attempt < attempts:
                time.sleep(3.0 * attempt)
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            last = error
            destination.unlink(missing_ok=True)
            if attempt < attempts:
                time.sleep(3.0 * attempt)
    raise BuildError(f"download failed: {url} ({last})")


def plain_text(value: Any) -> str:
    text = re.sub(r"<[^>]+>", " ", str(value or ""))
    return re.sub(r"\s+", " ", text).strip()


def meta_value(metadata: dict[str, Any], key: str) -> Any:
    entry = metadata.get(key)
    if isinstance(entry, dict):
        return entry.get("value", "")
    return entry or ""


def licence_is_open(metadata: dict[str, Any]) -> str:
    """Return a usable open licence, or '' for anything NC / ND / unknown."""

    values = [str(meta_value(metadata, key) or "") for key in
              ("LicenseShortName", "License", "UsageTerms", "Copyrighted")]
    text = " ".join(values).strip()
    low = text.lower()
    if not low:
        return ""
    if re.search(r"\bnc\b|noncommercial|non-commercial", low):
        return ""
    if re.search(r"\bnd\b|noderiv|no-deriv", low):
        return ""
    if "cc0" in low:
        return "CC0"
    if "public domain" in low or low.strip() in {"pd", "pd-us", "publicdomain"}:
        return "Public domain"
    if "by-sa" in low or "sharealike" in low or "share-alike" in low:
        return "CC BY-SA"
    if re.search(r"\bby\b|attribution", low):
        return "CC BY"
    return ""


def title_is_usable(title: str, keywords: Sequence[str], family: str) -> bool:
    lowered = title.lower()
    if any(word in lowered for word in BAD_TITLE_WORDS):
        return False
    # A piano search may legitimately say "music"; field recordings may not.
    if family != "piano" and "music" in lowered:
        return False
    return any(word in lowered for word in keywords)


def search_commons(track: Track) -> list[Source]:
    found: list[Source] = []
    seen: set[str] = set()
    for query in track.queries:
        params = {
            "action": "query",
            "format": "json",
            "formatversion": "2",
            "generator": "search",
            "gsrsearch": f"{query} filetype:audio",
            "gsrnamespace": "6",
            "gsrlimit": "20",
            "prop": "imageinfo",
            "iiprop": "url|mime|size|extmetadata|dimensions",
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
            source_url = str(info.get("url") or "").split("?")[0]
            if not source_url or not media.startswith("audio/"):
                continue
            if source_url in seen:
                continue
            metadata = info.get("extmetadata") or {}
            licence = licence_is_open(metadata)
            if not licence:
                continue
            if not title_is_usable(title, track.keywords, track.family):
                continue
            size = int(info.get("size") or 0)
            if size <= 0 or size > MAX_SOURCE_BYTES:
                continue
            raw_duration = info.get("duration")
            try:
                duration = float(raw_duration) if raw_duration is not None else 0.0
            except (TypeError, ValueError):
                duration = 0.0
            seen.add(source_url)
            found.append(
                Source(
                    title=title,
                    url=source_url,
                    licence=licence,
                    author=plain_text(meta_value(metadata, "Artist"))
                    or plain_text(meta_value(metadata, "Credit"))
                    or "Wikimedia Commons contributor",
                    duration=duration,
                    origin="Wikimedia Commons search",
                )
            )

    rank = {"CC0": 0, "Public domain": 0, "CC BY": 1, "CC BY-SA": 2}

    def score(item: Source) -> tuple[int, float]:
        # Prefer the freest licence, then a recording comfortably longer than a
        # loop, then anything with unknown duration (validated after download).
        length = item.duration if item.duration >= MIN_SOURCE_SECONDS else 10_000.0
        return (rank.get(item.licence, 3), abs(length - 90.0))

    found.sort(key=score)
    return found


def _source_offset(duration: float, variant: int) -> float:
    room = max(0.0, duration - SOURCE_SECONDS - 1.0)
    # Skip the first seconds (handling noise) and vary the point per bed, so two
    # beds cut from the same long file never land on the same minute.
    wanted = max(0.0, duration * 0.12) + variant * 3.0
    return round(min(room, wanted), 3)


def prepare_source(track: Track, source: Source, workdir: Path) -> dict[str, Any]:
    suffix = Path(urllib.parse.urlparse(source.url).path).suffix or ".audio"
    raw = workdir / f"{track.id}-download{suffix}"
    log(f"  ↓ {source.licence}: {source.title}")
    # A human-scale pause between objects: Wikimedia's bot policy asks for one,
    # and the whole build still fits comfortably in the workflow timeout.
    time.sleep(1.5)
    download(source.url, raw)
    summary = media_summary(raw)
    if summary["duration"] < MIN_SOURCE_SECONDS:
        raw.unlink(missing_ok=True)
        raise BuildError(
            f"source is {summary['duration']:.1f}s, needs at least "
            f"{MIN_SOURCE_SECONDS:.0f}s"
        )

    offset = _source_offset(summary["duration"], track.variant)
    destination = workdir / f"{track.id}-source.wav"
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
    return {
        "source_title": source.title,
        "source_url": source.url,
        "source_page": source.page,
        "source_licence": source.licence,
        "source_author": source.author,
        "source_origin": source.origin,
        "source_duration": round(summary["duration"], 3),
        "source_offset": offset,
    }


def materialise_real(
    track: Track,
    *,
    source_mode: str,
    used_urls: set[str],
    workdir: Path,
) -> tuple[Path, dict[str, Any]]:
    pool = SOURCE_POOLS[track.family]
    ordered = list(pool[track.variant:]) + list(pool[:track.variant])
    tried: list[str] = []

    if source_mode in {"auto", "curated"}:
        for source in ordered:
            if source.url in used_urls:
                continue
            try:
                meta = prepare_source(track, source, workdir)
            except (BuildError, urllib.error.URLError, TimeoutError, ValueError) as error:
                log(f"  source rejected: {error}")
                tried.append(source.title)
                continue
            used_urls.add(source.url)
            return workdir / f"{track.id}-source.wav", meta

    if source_mode in {"auto", "search"}:
        for source in search_commons(track):
            if source.url in used_urls:
                continue
            try:
                meta = prepare_source(track, source, workdir)
            except (BuildError, urllib.error.URLError, TimeoutError, ValueError) as error:
                log(f"  search source rejected: {error}")
                continue
            used_urls.add(source.url)
            return workdir / f"{track.id}-source.wav", meta

    raise BuildError(
        f"{track.id}: no usable open recording found"
        + (f" (tried: {', '.join(tried)})" if tried else "")
    )


# ---------------------------------------------------------------------------
# The clean chain: hum cut → soft top → 2 s loop seam → linear loudness
# ---------------------------------------------------------------------------


def loop_filtergraph() -> str:
    """24 s of material → one seamless 22 s loop."""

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
        # The tail (22 → 24 s) dissolves into the head (0 → 2 s) with a linear
        # equal-sum crossfade, and the rendered file starts at the tail. The loop
        # point therefore becomes continuous: out[0] == out[22].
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
    """Loudness range and the 1-second RMS spread — how much the bed breathes."""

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
    would neutralise the natural swell within a few seconds, so the measured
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
    """Peak / RMS of the finished MP3, plus the residual under 80 Hz."""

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
        # Newer botocore adds a CRC32 trailer and an `aws-chunked`
        # Content-Encoding to every upload. Timeweb stores that header as
        # object metadata, and a browser then refuses to decode the MP3. Ask
        # for checksums only where the protocol requires them.
        request_checksum_calculation="when_required",
        response_checksum_validation="when_required",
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
            # Never let a transfer encoding leak into the stored object: the
            # browser must see the raw MP3 bytes.
            "ContentEncoding": "identity",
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
    used_urls: set[str],
    outdir: Path,
    workdir: Path,
) -> dict[str, Any]:
    log(f"• {track.id} — {track.title}")
    raw, source_meta = materialise_real(
        track, source_mode=source_mode, used_urls=used_urls, workdir=workdir
    )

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
    if dynamics["rms_spread_db"] < 1.0:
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
    log(f"  source: {source_meta['source_licence']} — {source_meta['source_title']}")
    return {
        "id": track.id,
        "title": track.title,
        "family": track.family,
        **source_meta,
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
    log("Yoursanctuary — audio-v2 plan v9 (no ffmpeg, no network)")
    log(f"  contract : {LOOP_SECONDS:.0f}s loop, {BITRATE}, {SAMPLE_RATE} Hz, {CHANNELS} ch")
    log(f"  seam     : {CROSSFADE_SECONDS:.1f}s crossfade of the tail into the head")
    log(f"  filters  : highpass={LOW_CUT_HZ} → lowpass={HIGH_CUT_HZ} → loudnorm={LOUDNESS}")
    log("  sources  : real CC0 / open-licence field and piano recordings on Commons")
    log(f"  upload   : s3://<bucket>/{prefix}/ (Cache-Control: {CACHE_CONTROL})")
    log(f"  public   : {public_base}/{prefix}/<id>.mp3")
    for track in tracks_to_build(only):
        origin = SOURCE_POOLS[track.family][track.variant]
        log(f"  • {track.id:<10} {track.title}")
        log(f"      ← {origin.licence}: {origin.title}")


def parse_args(argv: Sequence[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build the fifteen live Yoursanctuary audio beds and upload them."
    )
    parser.add_argument(
        "--source",
        choices=("auto", "curated", "search"),
        default="auto",
        help="auto = curated Commons masters first, then a live Commons search",
    )
    parser.add_argument(
        "--only",
        default="",
        help="comma separated track ids (default: all fifteen)",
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

    log(f"Building {len(tracks)} live bed(s) from source mode {args.source!r}")
    log(f"  output : {outdir}")
    log(f"  bucket : {bucket}/{prefix}/  ({env['S3_ENDPOINT']})")

    results: list[dict[str, Any]] = []
    failures = 0
    used_urls: set[str] = set()
    try:
        for track in tracks:
            try:
                results.append(
                    build_track(
                        track,
                        source_mode=args.source,
                        used_urls=used_urls,
                        outdir=outdir,
                        workdir=workdir,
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
