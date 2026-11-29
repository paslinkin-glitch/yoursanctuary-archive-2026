#!/usr/bin/env python3
"""Build the Yoursanctuary dream-video catalog.

The pipeline selects native vertical 4K masters from the Pixabay Video API,
cuts a seven-second loop, encodes a 720p mobile rendition and a 1080p
WiFi/Retina rendition, uploads both to object storage, and merges the new
entries into ``videos.json`` and ``videos-data.js``.

Existing catalog entries are preserved untouched.  New entries live in the
``mp4-720-new`` and ``mp4-1080-new`` S3 prefixes and use the ``px-4k-NN`` id
scheme.  ``--count`` is the target number of scenes in those new prefixes, so
rerunning the workflow against an already-complete catalog is a no-op.

Usage:
    python scripts/build_catalog.py --count 30 --limit 8
    python scripts/build_catalog.py --dry-run --count 30
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------------------
# Project paths and required environment
# ---------------------------------------------------------------------------

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_VIDEOS_JSON = PROJECT_ROOT / "videos.json"
DEFAULT_VIDEOS_DATA_JS = PROJECT_ROOT / "videos-data.js"

REQUIRED_ENV_KEYS = (
    "PIXABAY_API_KEY",
    "S3_ACCESS_KEY",
    "S3_SECRET_KEY",
    "S3_BUCKET",
    "S3_ENDPOINT",
)
DEFAULT_AWS_REGION = "ru-1"

# ---------------------------------------------------------------------------
# Pixabay sourcing
# ---------------------------------------------------------------------------

PIXABAY_VIDEO_API = "https://pixabay.com/api/videos/"
PIXABAY_PAGE_SIZE = 200
USER_AGENT = "YoursanctuaryCatalogBuilder/1.0"
API_TIMEOUT = (10, 60)
DOWNLOAD_TIMEOUT = (15, 300)
API_RETRIES = 3
DOWNLOAD_RETRIES = 3
RETRYABLE_HTTP = {429, 500, 502, 503, 504}
DOWNLOAD_CHUNK_SIZE = 1 << 20

# A master must be tall enough to be a native vertical 4K source and must not
# be a horizontal clip that would need destructive cropping.
SOURCE_MIN_HEIGHT = 2160
SOURCE_ASPECT_MIN = 0.50
SOURCE_ASPECT_MAX = 0.64

# ---------------------------------------------------------------------------
# Encode canon
# ---------------------------------------------------------------------------

LOOP_START_SECONDS = 2.0
LOOP_END_SECONDS = 9.0
LOOP_DURATION_SECONDS = 7.0
FPS = 30
FRAME_COUNT = 210

GOP_FRAMES = 30
KEYINT_MIN_FRAMES = 30
SC_THRESHOLD = 0
AQ_MODE = 2
AQ_STRENGTH = 1.15
DEBLOCK = "-1:-1"

MOBILE_WIDTH = 720
MOBILE_HEIGHT = 1280
MOBILE_BITRATE = "2400k"
MOBILE_MAXRATE = "3000k"
MOBILE_BUFSIZE = "4800k"
MOBILE_MIN_BYTES = 1_950_000
MOBILE_MAX_BYTES = 2_450_000

DESKTOP_WIDTH = 1080
DESKTOP_HEIGHT = 1920
DESKTOP_CRF = 16
DESKTOP_MAXRATE = "6500k"
DESKTOP_BUFSIZE = "12000k"
DESKTOP_MAX_BYTES = 6_500_000

FFMPEG_TIMEOUT_SECONDS = 1200
MAX_ENCODE_ATTEMPTS = 2

# ---------------------------------------------------------------------------
# Object storage
# ---------------------------------------------------------------------------

KEY_PREFIX_720 = "mp4-720-new"
KEY_PREFIX_1080 = "mp4-1080-new"
CONTENT_TYPE = "video/mp4"
CACHE_CONTROL = "public, max-age=31536000, immutable"
DEFAULT_PUBLIC_BASE = "https://s3.twcstorage.ru/digital-sanctuary"

# ---------------------------------------------------------------------------
# Catalog shape
# ---------------------------------------------------------------------------

ID_PREFIX = "px-4k-"
ID_MIN_NUMBER = 11
ID_WIDTH = 2
DEFAULT_COUNT = 30
DEFAULT_PER_FAMILY = 5
MAX_PER_FAMILY_COPY = 6
LICENSE_NAME = "Pixabay Content License"

STAGE_ARCHETYPES = {
    "shadow": "Shadow",
    "trickster_abyss": "Trickster",
    "calm": "Calm",
    "path": "Path",
}

TRACK_REGISTRY: dict[str, tuple[str, ...]] = {
    "city": ("city-01", "city-02", "city-03", "city-04"),
    "fire": ("fire-01", "fire-02", "fire-03"),
    "fog": ("fog-01", "fog-02", "fog-03", "fog-04", "fog-05"),
    "people": ("people-01", "people-02", "people-03"),
    "rain": ("rain-01", "rain-02", "rain-03", "rain-04"),
    "road": ("road-01", "road-02", "road-03", "road-04"),
    "space": ("space-01", "space-02", "space-03"),
    "water": ("water-01", "water-02", "water-03", "water-04"),
}


@dataclass(frozen=True)
class Family:
    """A conceptual image family and its deterministic catalog treatment."""

    key: str
    label: str
    queries: tuple[str, ...]
    order: str
    stages: tuple[str, ...]
    sounds: tuple[str, ...]
    titles: tuple[str, ...]
    captions_en: tuple[str, ...]
    captions_ru: tuple[str, ...]


FAMILIES: tuple[Family, ...] = (
    Family(
        key="forest",
        label="Dense coniferous forest and low fog",
        queries=(
            "coniferous forest fog",
            "pine forest mist",
            "dark forest fog",
        ),
        order="latest",
        stages=("shadow",),
        sounds=("fog",),
        titles=(
            "Fog Between the Pines",
            "Morning Mist in a Coniferous Forest",
            "A Silent Grey Forest",
            "Mist Drifting Through Dark Trunks",
            "The Forest in Soft Fog",
            "Cold Fog Over Sleeping Trees",
        ),
        captions_en=(
            "Fog settles deep between the pines",
            "Pine needles hold the morning mist",
            "A grey forest breathes without a sound",
            "Mist drifts slowly through the dark trunks",
            "The forest disappears into soft fog",
            "Cold fog moves between sleeping trees",
        ),
        captions_ru=(
            "Туман оседает глубоко между соснами",
            "Сосновые иглы держат утреннюю дымку",
            "Серый лес дышит без единого звука",
            "Дымка медленно плывёт между тёмными стволами",
            "Лес исчезает в мягком тумане",
            "Холодный туман движется между спящими деревьями",
        ),
    ),
    Family(
        key="mountains",
        label="High mountains and passes",
        queries=(
            "mountain pass clouds",
            "alpine mountain fog",
            "high peaks clouds",
        ),
        order="popular",
        stages=("path",),
        sounds=("fog",),
        titles=(
            "Clouds Against the High Pass",
            "Stone Peaks Above the Weather",
            "A Pale Ridge in Cloud",
            "The Pass Into Silent Heights",
            "Cold Summits and Fading Light",
            "Mist on the Mountain Wall",
        ),
        captions_en=(
            "Clouds break against the high passes",
            "Stone peaks wait above the weather",
            "A pale ridge dissolves into cloud",
            "The pass opens onto silent heights",
            "Cold summits hold the fading light",
            "Mist climbs slowly up the mountain wall",
        ),
        captions_ru=(
            "Облака разбиваются о высокие перевалы",
            "Каменные вершины ждут над погодой",
            "Бледный хребет растворяется в облаке",
            "Перевал открывается в безмолвную высь",
            "Холодные вершины хранят угасающий свет",
            "Туман медленно поднимается по горной стене",
        ),
    ),
    Family(
        key="water",
        label="Powerful water, rivers and ocean",
        queries=(
            "river rapids",
            "ocean waves rocks",
            "waterfall",
        ),
        order="popular",
        stages=("trickster_abyss",),
        sounds=("water",),
        titles=(
            "A River Holding the Sky",
            "Waves Over Dark Stones",
            "White Water and Silence",
            "The Tide Returning",
            "Deep Water Moving",
            "Cold Waves on a Quiet Shore",
        ),
        captions_en=(
            "A river carries the whole sky",
            "Waves fold slowly over dark stones",
            "White water speaks and then falls silent",
            "The tide returns without any warning",
            "Deep water moves beneath the surface",
            "Cold waves break against the quiet shore",
        ),
        captions_ru=(
            "Река несёт в себе всё небо",
            "Волны медленно складываются над тёмными камнями",
            "Белая вода говорит и умолкает",
            "Прилив возвращается без всякого предупреждения",
            "Глубокая вода движется под поверхностью",
            "Холодные волны бьются о тихий берег",
        ),
    ),
    Family(
        key="city",
        label="Empty old-European city streets",
        queries=(
            "old town street",
            "empty cobblestone street",
            "european alley",
        ),
        order="latest",
        stages=("path",),
        sounds=("city", "city", "city", "road", "city", "road"),
        titles=(
            "An Empty Street in Old Europe",
            "Stone Facades and Rain",
            "A Narrow Alley at Evening",
            "Windows Down a Quiet Street",
            "Cobblestones and Passing Steps",
            "Grey Light on Old Doorways",
        ),
        captions_en=(
            "An empty street keeps its old shadows",
            "Stone facades watch the rain arrive",
            "A narrow alley holds the evening",
            "Windows repeat themselves down the street",
            "The cobblestones remember every passing step",
            "Grey light falls on quiet doorways",
        ),
        captions_ru=(
            "Пустая улица хранит свои старые тени",
            "Каменные фасады смотрят, как приходит дождь",
            "Узкий переулок бережно удерживает вечер",
            "Окна повторяются вдоль всей улицы",
            "Брусчатка помнит каждый прошедший шаг",
            "Серый свет падает на тихие подъезды",
        ),
    ),
    Family(
        key="overcast",
        label="Cool diffused overcast light",
        queries=(
            "overcast landscape",
            "grey sky clouds",
            "misty field",
        ),
        order="latest",
        stages=("calm",),
        sounds=("fog", "rain", "fog", "rain", "fog", "space"),
        titles=(
            "A White Sky Over the Fields",
            "Soft Light on Every Edge",
            "The Horizon in Quiet Grey",
            "Diffused Light on Water",
            "Clouds Without Wind",
            "A Pale Unhurried Day",
        ),
        captions_en=(
            "A white sky lowers over the fields",
            "Cloud light softens every hard edge",
            "The horizon fades into quiet grey",
            "Diffused light rests on the water",
            "Clouds move without any visible wind",
            "The day stays pale and unhurried",
        ),
        captions_ru=(
            "Белое небо опускается над полями",
            "Облачный свет смягчает каждый жёсткий край",
            "Горизонт растворяется в тихом сером",
            "Рассеянный свет отдыхает на воде",
            "Облака движутся без видимого ветра",
            "День остаётся бледным и неторопливым",
        ),
    ),
    Family(
        key="contrast",
        label="Cozy light clearings and eerie night water",
        queries=(
            "forest clearing sunlight",
            "night lake moon",
            "dark water night",
        ),
        order="popular",
        stages=(
            "calm",
            "trickster_abyss",
            "calm",
            "shadow",
            "calm",
            "trickster_abyss",
        ),
        sounds=("fire", "water", "space", "water", "fire", "space"),
        titles=(
            "A Clearing After the Rain",
            "Night Water and One Light",
            "Sunlight Through the Trees",
            "The Black Lake Under the Moon",
            "Warm Light in an Open Field",
            "Dark Water and Its Silence",
        ),
        captions_en=(
            "A clearing glows after the long rain",
            "Night water holds a single light",
            "Sunlight finds a path through the trees",
            "The black lake breathes beneath the moon",
            "Warm light gathers in the open field",
            "Dark water keeps its own silence",
        ),
        captions_ru=(
            "Поляна светится после долгого дождя",
            "Ночная вода держит единственный свет",
            "Солнечный свет находит путь сквозь деревья",
            "Чёрное озеро дышит под луной",
            "Тёплый свет собирается на открытом поле",
            "Тёмная вода хранит своё молчание",
        ),
    ),
)

FAMILY_BY_KEY = {family.key: family for family in FAMILIES}
FAMILY_ALIASES = {
    "forest_fog": "forest",
    "forest-fog": "forest",
    "old_city": "city",
    "old-city": "city",
    "light": "overcast",
    "sky": "overcast",
    "cozy": "contrast",
    "eerie": "contrast",
}


# ---------------------------------------------------------------------------
# Errors, stats and small value objects
# ---------------------------------------------------------------------------


class BuildError(RuntimeError):
    """A fatal configuration, sourcing or delivery error."""


class SourceRejected(Exception):
    """A downloaded master is unusable."""


class EncodeFailure(Exception):
    """An ffmpeg run or output validation failed."""


class SizeRejected(Exception):
    """An encoded rendition missed its delivery weight window."""


@dataclass
class Stats:
    api_queries: int = 0
    downloads: int = 0
    built: int = 0
    duplicate_pixabay: int = 0
    duplicate_hash: int = 0
    rejected_rendition: int = 0
    rejected_source: int = 0
    download_errors: int = 0
    encode_failures: int = 0
    size_rejections: int = 0
    uploads: int = 0
    uploads_skipped: int = 0
    limit_stops: int = 0


@dataclass(frozen=True)
class EncodedFiles:
    path_720: Path
    path_1080: Path
    size_720: int
    size_1080: int


@dataclass
class TrackAllocator:
    usage: dict[str, int] = field(default_factory=dict)

    def choose(self, category: str) -> str:
        tracks = TRACK_REGISTRY.get(category)
        if not tracks:
            raise BuildError(f"unknown soundCategory {category!r}")
        track = min(
            tracks,
            key=lambda name: (self.usage.get(name, 0), tracks.index(name)),
        )
        self.usage[track] = self.usage.get(track, 0) + 1
        return track


# ---------------------------------------------------------------------------
# Configuration and planning helpers
# ---------------------------------------------------------------------------


def read_env() -> dict[str, str]:
    return {name: os.environ.get(name, "").strip() for name in REQUIRED_ENV_KEYS}


def missing_env(env: dict[str, str]) -> list[str]:
    return [name for name in REQUIRED_ENV_KEYS if not env.get(name)]


def public_base(env: dict[str, str]) -> str:
    override = os.environ.get("S3_PUBLIC_BASE_URL", "").strip()
    if override:
        return override.rstrip("/")
    endpoint = env.get("S3_ENDPOINT", "").strip().rstrip("/")
    bucket = env.get("S3_BUCKET", "").strip().strip("/")
    if endpoint and bucket:
        return f"{endpoint}/{bucket}"
    return DEFAULT_PUBLIC_BASE


def format_id(number: int) -> str:
    return f"{ID_PREFIX}{number:0{ID_WIDTH}d}"


def id_number(value: Any) -> int | None:
    match = re.fullmatch(rf"{re.escape(ID_PREFIX)}(\d+)", str(value or ""))
    return int(match.group(1)) if match else None


def id_sort_key(entry: dict[str, Any]) -> tuple[int, int | str]:
    number = id_number(entry.get("id"))
    if number is None:
        return (1, str(entry.get("id", "")))
    return (0, number)


def next_id_number(existing: list[dict[str, Any]]) -> int:
    highest = ID_MIN_NUMBER - 1
    for entry in existing:
        number = id_number(entry.get("id"))
        if number is not None:
            highest = max(highest, number)
    return highest + 1


def is_new_prefix_entry(entry: dict[str, Any]) -> bool:
    url = str(entry.get("url1080") or entry.get("url") or "")
    return f"/{KEY_PREFIX_1080}/" in url


def pixabay_id_from_entry(entry: dict[str, Any]) -> str:
    page = str(entry.get("sourcePage") or "").split("?", 1)[0].strip()
    match = re.search(r"(\d+)/?$", page)
    return match.group(1) if match else ""


def source_hash_from_entry(entry: dict[str, Any]) -> str:
    value = str(entry.get("fileHash") or "").strip().lower()
    return value if re.fullmatch(r"[0-9a-f]{64}", value) else ""


def validate_copy() -> None:
    """Fail fast if the poetic copy drifts from the UI contract."""
    for family in FAMILIES:
        lengths = {
            len(family.titles),
            len(family.captions_en),
            len(family.captions_ru),
        }
        if lengths != {MAX_PER_FAMILY_COPY}:
            raise BuildError(
                f"family {family.key!r} must define exactly "
                f"{MAX_PER_FAMILY_COPY} titles and captions"
            )
        for caption in family.captions_en:
            words = len(caption.split())
            if not 5 <= words <= 8:
                raise BuildError(
                    f"caption for {family.key!r} has {words} words "
                    f"(must be 5-8): {caption!r}"
                )
            if re.search(r"\blik(?:e|es)\b", caption, re.IGNORECASE):
                raise BuildError("caption contains a disallowed engagement word")
        for caption in family.captions_ru:
            if not caption.strip():
                raise BuildError(f"empty Russian caption for {family.key!r}")


def select_families(spec: str) -> list[Family]:
    value = (spec or "all").strip().lower()
    if value in ("", "all", "*"):
        return list(FAMILIES)
    selected: list[Family] = []
    seen: set[str] = set()
    for raw in value.split(","):
        key = raw.strip().lower()
        if not key:
            continue
        key = FAMILY_ALIASES.get(key, key)
        family = FAMILY_BY_KEY.get(key)
        if family is None:
            raise BuildError(
                f"unknown family {raw.strip()!r}; choose from "
                + ", ".join(["all", *(f.key for f in FAMILIES)])
            )
        if key not in seen:
            seen.add(key)
            selected.append(family)
    if not selected:
        raise BuildError("no families selected")
    return selected


def allocate_quotas(
    families: list[Family], count: int, per_family: int
) -> dict[str, int]:
    if count < 0:
        raise BuildError("--count must be zero or greater")
    if per_family < 1 or per_family > MAX_PER_FAMILY_COPY:
        raise BuildError(
            f"--per-family must be between 1 and {MAX_PER_FAMILY_COPY}"
        )

    quotas = {family.key: 0 for family in families}
    remaining = count

    # First, honour the requested per-family target uniformly.
    while remaining > 0:
        progressed = False
        for family in families:
            if remaining == 0:
                break
            if quotas[family.key] < per_family:
                quotas[family.key] += 1
                remaining -= 1
                progressed = True
        if not progressed:
            break

    # Then allow a larger --count to use the remaining caption capacity.
    while remaining > 0:
        progressed = False
        for family in families:
            if remaining == 0:
                break
            if quotas[family.key] < MAX_PER_FAMILY_COPY:
                quotas[family.key] += 1
                remaining -= 1
                progressed = True
        if not progressed:
            break

    if remaining > 0:
        capacity = MAX_PER_FAMILY_COPY * len(families)
        raise BuildError(
            f"--count {count} exceeds the curated caption capacity "
            f"({capacity}) for the selected families"
        )
    return quotas


def family_ranges(
    families: list[Family], quotas: dict[str, int], start: int = ID_MIN_NUMBER
) -> dict[str, tuple[int, int]]:
    ranges: dict[str, tuple[int, int]] = {}
    cursor = start
    for family in families:
        size = quotas[family.key]
        ranges[family.key] = (cursor, cursor + size - 1)
        cursor += size
    return ranges


def count_existing_by_range(
    entries: list[dict[str, Any]], ranges: dict[str, tuple[int, int]]
) -> dict[str, int]:
    counts = {key: 0 for key in ranges}
    for entry in entries:
        number = id_number(entry.get("id"))
        if number is None:
            continue
        for key, (low, high) in ranges.items():
            if low <= number <= high:
                counts[key] += 1
                break
    return counts


def load_existing(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    try:
        with path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError) as exc:
        raise BuildError(f"cannot read {path.name}: {exc}") from exc
    if not isinstance(data, list):
        raise BuildError(f"{path.name} must contain a JSON array")
    entries: list[dict[str, Any]] = []
    for item in data:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str):
            raise BuildError(f"{path.name} contains an entry without a string id")
        entries.append(item)
    return entries


def merge_entries(
    existing: list[dict[str, Any]], new_entries: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    for entry in existing:
        merged.setdefault(entry["id"], entry)
    for entry in new_entries:
        merged.setdefault(entry["id"], entry)
    return sorted(merged.values(), key=id_sort_key)


def render_catalog(entries: list[dict[str, Any]]) -> tuple[str, str]:
    pretty = json.dumps(entries, ensure_ascii=False, indent=1) + "\n"
    compact = json.dumps(entries, ensure_ascii=False, separators=(",", ":"))
    return pretty, f"window.VIDEOS_DATA={compact};\n"


def atomic_write_text(path: Path, text: str) -> None:
    if not path.parent.exists():
        raise BuildError(f"output directory does not exist: {path.parent}")
    descriptor, temporary = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
    )
    temporary_path = Path(temporary)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, path)
    finally:
        temporary_path.unlink(missing_ok=True)


def write_catalog(
    videos_json: Path,
    videos_data_js: Path,
    entries: list[dict[str, Any]],
) -> None:
    pretty, compact = render_catalog(entries)
    atomic_write_text(videos_json, pretty)
    atomic_write_text(videos_data_js, compact)


# ---------------------------------------------------------------------------
# Media helpers
# ---------------------------------------------------------------------------


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(DOWNLOAD_CHUNK_SIZE)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def run_ffmpeg(command: list[str]) -> None:
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=FFMPEG_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise EncodeFailure("ffmpeg timed out") from exc
    except OSError as exc:
        raise EncodeFailure(f"could not start ffmpeg: {exc}") from exc
    if completed.returncode != 0:
        lines = (completed.stderr or "").strip().splitlines()
        tail = " | ".join(line.strip() for line in lines[-6:])
        raise EncodeFailure(
            f"ffmpeg exited with {completed.returncode}: {tail[-500:]}"
        )


def ffprobe_media(path: Path) -> dict[str, Any]:
    probe = shutil.which("ffprobe")
    if probe is None:
        raise BuildError("ffprobe is required but was not found on PATH")
    command = [
        probe,
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        str(path),
    ]
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise BuildError(f"could not inspect {path.name}: {exc}") from exc
    if completed.returncode != 0:
        lines = (completed.stderr or "").strip().splitlines()
        raise BuildError(
            f"ffprobe rejected {path.name}: {' | '.join(lines[-4:])[-300:]}"
        )
    try:
        payload = json.loads(completed.stdout)
    except json.JSONDecodeError as exc:
        raise BuildError(f"ffprobe returned invalid JSON for {path.name}") from exc
    if not isinstance(payload, dict):
        raise BuildError(f"ffprobe returned an unexpected payload for {path.name}")
    return payload


def effective_dimensions(stream: dict[str, Any]) -> tuple[int, int]:
    width = int(stream.get("width") or 0)
    height = int(stream.get("height") or 0)
    rotation = 0
    for side_data in stream.get("side_data_list") or []:
        if isinstance(side_data, dict) and "rotation" in side_data:
            try:
                rotation = int(round(float(side_data["rotation"])))
            except (TypeError, ValueError):
                rotation = 0
            break
    if rotation == 0:
        tags = stream.get("tags") or {}
        try:
            rotation = int(float(tags.get("rotate") or 0))
        except (TypeError, ValueError):
            rotation = 0
    if abs(rotation) % 180 == 90:
        width, height = height, width
    return width, height


def media_duration(payload: dict[str, Any]) -> float:
    streams = payload.get("streams") or []
    values: list[Any] = []
    if streams and isinstance(streams[0], dict):
        values.append(streams[0].get("duration"))
    formats = payload.get("format") or {}
    if isinstance(formats, dict):
        values.append(formats.get("duration"))
    for value in values:
        try:
            parsed = float(value)
        except (TypeError, ValueError):
            continue
        if parsed > 0:
            return parsed
    return 0.0


def video_streams(payload: dict[str, Any]) -> list[dict[str, Any]]:
    streams = payload.get("streams") or []
    return [
        stream
        for stream in streams
        if isinstance(stream, dict) and stream.get("codec_type") == "video"
    ]


def inspect_source(payload: dict[str, Any]) -> tuple[int, int, float]:
    streams = video_streams(payload)
    if not streams:
        raise SourceRejected("no video stream")
    width, height = effective_dimensions(streams[0])
    if width <= 0 or height <= 0:
        raise SourceRejected("unknown frame dimensions")
    if height <= width:
        raise SourceRejected(f"horizontal source {width}x{height}")
    if height < SOURCE_MIN_HEIGHT:
        raise SourceRejected(f"source is too short: {width}x{height}")
    aspect = width / height
    if not SOURCE_ASPECT_MIN <= aspect <= SOURCE_ASPECT_MAX:
        raise SourceRejected(
            f"source aspect {aspect:.3f} outside "
            f"{SOURCE_ASPECT_MIN:.2f}-{SOURCE_ASPECT_MAX:.2f}"
        )
    duration = media_duration(payload)
    if duration < LOOP_END_SECONDS:
        raise SourceRejected(
            f"source duration {duration:.2f}s cannot supply "
            f"the {LOOP_END_SECONDS:.1f}s loop end"
        )
    return width, height, duration


def parse_rate(value: Any) -> float:
    if not value:
        return 0.0
    text = str(value)
    try:
        if "/" in text:
            numerator, denominator = text.split("/", 1)
            return float(numerator) / float(denominator)
        return float(text)
    except (TypeError, ValueError, ZeroDivisionError):
        return 0.0


def validate_rendition(
    payload: dict[str, Any], width: int, height: int, label: str
) -> None:
    streams = video_streams(payload)
    if len(streams) != 1:
        raise EncodeFailure(f"{label} must contain exactly one video stream")
    actual_width, actual_height = effective_dimensions(streams[0])
    if (actual_width, actual_height) != (width, height):
        raise EncodeFailure(
            f"{label} is {actual_width}x{actual_height}, expected {width}x{height}"
        )
    if any(
        isinstance(stream, dict) and stream.get("codec_type") == "audio"
        for stream in payload.get("streams") or []
    ):
        raise EncodeFailure(f"{label} unexpectedly contains audio")
    duration = media_duration(payload)
    if abs(duration - LOOP_DURATION_SECONDS) > 0.15:
        raise EncodeFailure(f"{label} duration {duration:.2f}s is not 7.0s")
    rate = parse_rate(streams[0].get("avg_frame_rate")) or parse_rate(
        streams[0].get("r_frame_rate")
    )
    if not 29.5 <= rate <= 30.5:
        raise EncodeFailure(f"{label} frame rate is {rate:.2f}, expected 30")


def cover_filter(width: int, height: int) -> str:
    # Vertical masters are scaled to cover and centre-cropped to 9:16.
    # Horizontal sources never reach this point; they are rejected earlier.
    return (
        f"scale={width}:{height}:force_original_aspect_ratio=increase:"
        f"flags=lanczos,crop={width}:{height},fps={FPS},setsar=1"
    )


def common_video_arguments() -> list[str]:
    return [
        "-c:v",
        "libx264",
        "-profile:v",
        "high",
        "-preset",
        "slow",
        "-pix_fmt",
        "yuv420p",
        "-g",
        str(GOP_FRAMES),
        "-keyint_min",
        str(KEYINT_MIN_FRAMES),
        "-sc_threshold",
        str(SC_THRESHOLD),
        "-aq-mode",
        str(AQ_MODE),
        "-aq-strength",
        f"{AQ_STRENGTH:g}",
        "-deblock",
        DEBLOCK,
        "-an",
        "-sn",
        "-dn",
    ]


def input_arguments(source: Path, video_filter: str) -> list[str]:
    return [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
        "-ss",
        f"{LOOP_START_SECONDS:.1f}",
        "-t",
        f"{LOOP_DURATION_SECONDS:.1f}",
        "-i",
        str(source),
        "-map",
        "0:v:0",
        "-vf",
        video_filter,
        "-frames:v",
        str(FRAME_COUNT),
    ]


def encode_720(source: Path, output: Path, passlog: Path) -> None:
    prefix = input_arguments(source, cover_filter(MOBILE_WIDTH, MOBILE_HEIGHT))
    prefix += common_video_arguments()
    prefix += [
        "-b:v",
        MOBILE_BITRATE,
        "-maxrate",
        MOBILE_MAXRATE,
        "-bufsize",
        MOBILE_BUFSIZE,
    ]
    pass_one = prefix + [
        "-pass",
        "1",
        "-passlogfile",
        str(passlog),
        "-f",
        "mp4",
        str(output.with_name(f"{output.stem}-pass1.mp4")),
    ]
    pass_two = prefix + [
        "-pass",
        "2",
        "-passlogfile",
        str(passlog),
        "-movflags",
        "+faststart",
        str(output),
    ]
    run_ffmpeg(pass_one)
    run_ffmpeg(pass_two)


def encode_1080(source: Path, output: Path) -> None:
    command = input_arguments(source, cover_filter(DESKTOP_WIDTH, DESKTOP_HEIGHT))
    command += common_video_arguments()
    command += [
        "-crf",
        str(DESKTOP_CRF),
        "-maxrate",
        DESKTOP_MAXRATE,
        "-bufsize",
        DESKTOP_BUFSIZE,
        "-movflags",
        "+faststart",
        str(output),
    ]
    run_ffmpeg(command)


def cleanup_files(*paths: Path) -> None:
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass


def encode_candidate(source: Path, work_dir: Path, name: str) -> EncodedFiles:
    last_error: Exception | None = None
    for attempt in range(1, MAX_ENCODE_ATTEMPTS + 1):
        output_720 = work_dir / f"{name}-720.mp4"
        output_1080 = work_dir / f"{name}-1080.mp4"
        passlog = work_dir / f"{name}-720pass"
        cleanup_files(output_720, output_1080)
        try:
            encode_720(source, output_720, passlog)
            size_720 = output_720.stat().st_size
            if not MOBILE_MIN_BYTES <= size_720 <= MOBILE_MAX_BYTES:
                raise SizeRejected(
                    f"720p weight {size_720 / 1_000_000:.2f} MB outside "
                    f"1.95-2.45 MB"
                )
            validate_rendition(
                ffprobe_media(output_720), MOBILE_WIDTH, MOBILE_HEIGHT, "720p"
            )

            encode_1080(source, output_1080)
            size_1080 = output_1080.stat().st_size
            if size_1080 > DESKTOP_MAX_BYTES:
                raise SizeRejected(
                    f"1080p weight {size_1080 / 1_000_000:.2f} MB exceeds 6.5 MB"
                )
            validate_rendition(
                ffprobe_media(output_1080),
                DESKTOP_WIDTH,
                DESKTOP_HEIGHT,
                "1080p",
            )
            return EncodedFiles(
                path_720=output_720,
                path_1080=output_1080,
                size_720=size_720,
                size_1080=size_1080,
            )
        except SizeRejected:
            cleanup_files(output_720, output_1080)
            raise
        except (EncodeFailure, OSError) as exc:
            last_error = exc
            cleanup_files(output_720, output_1080)
            if attempt < MAX_ENCODE_ATTEMPTS:
                time.sleep(2)
                continue
    raise EncodeFailure(
        f"encoding failed after {MAX_ENCODE_ATTEMPTS} attempts: {last_error}"
    )


# ---------------------------------------------------------------------------
# Pixabay and download helpers
# ---------------------------------------------------------------------------


def import_requests() -> Any:
    try:
        import requests
    except ImportError as exc:
        raise BuildError(
            "the 'requests' package is required; install it with "
            "'python -m pip install requests'"
        ) from exc
    return requests


def pixabay_search(
    session: Any, api_key: str, query: str, order: str
) -> list[dict[str, Any]]:
    params = {
        "key": api_key,
        "q": query,
        "safesearch": "true",
        "video_type": "film",
        "orientation": "vertical",
        "per_page": str(PIXABAY_PAGE_SIZE),
        "order": order,
        "page": "1",
    }
    last_error = ""
    for attempt in range(1, API_RETRIES + 1):
        try:
            response = session.get(
                PIXABAY_VIDEO_API, params=params, timeout=API_TIMEOUT
            )
        except Exception as exc:  # requests raises several transport errors
            last_error = type(exc).__name__
            if attempt < API_RETRIES:
                time.sleep(2 * attempt)
                continue
            raise BuildError(
                f"Pixabay search failed for {query!r}: {last_error}"
            ) from exc

        if response.status_code == 200:
            try:
                payload = response.json()
            except ValueError as exc:
                raise BuildError("Pixabay returned invalid JSON") from exc
            hits = payload.get("hits") if isinstance(payload, dict) else None
            if not isinstance(hits, list):
                raise BuildError("Pixabay returned an unexpected payload")
            return [hit for hit in hits if isinstance(hit, dict)]

        if response.status_code in RETRYABLE_HTTP and attempt < API_RETRIES:
            time.sleep(3 * attempt)
            continue
        if response.status_code in (400, 401, 403):
            raise BuildError(
                f"Pixabay rejected the request (HTTP {response.status_code}); "
                "check PIXABAY_API_KEY and the query"
            )
        raise BuildError(
            f"Pixabay request failed (HTTP {response.status_code}) "
            f"for query {query!r}"
        )
    raise BuildError(f"Pixabay search failed for {query!r}: {last_error}")


def pick_rendition(hit: dict[str, Any]) -> dict[str, Any] | None:
    videos = hit.get("videos")
    if not isinstance(videos, dict):
        return None
    best: dict[str, Any] | None = None
    best_key = (-1, -1)
    for quality in ("large", "medium", "small", "tiny"):
        rendition = videos.get(quality)
        if not isinstance(rendition, dict) or not rendition.get("url"):
            continue
        try:
            width = int(rendition.get("width") or 0)
            height = int(rendition.get("height") or 0)
        except (TypeError, ValueError):
            continue
        if height < SOURCE_MIN_HEIGHT or height <= width:
            continue
        aspect = width / height if height else 0
        if not SOURCE_ASPECT_MIN <= aspect <= SOURCE_ASPECT_MAX:
            continue
        key = (height, width)
        if key > best_key:
            best = rendition
            best_key = key
    return best


def family_hits(
    session: Any,
    api_key: str,
    family: Family,
    order: str,
    stats: Stats,
):
    for query in family.queries:
        stats.api_queries += 1
        for hit in pixabay_search(session, api_key, query, order):
            yield hit


def download_master(session: Any, url: str, destination: Path) -> None:
    last_error = ""
    for attempt in range(1, DOWNLOAD_RETRIES + 1):
        try:
            with session.get(
                url, stream=True, timeout=DOWNLOAD_TIMEOUT
            ) as response:
                response.raise_for_status()
                with destination.open("wb") as handle:
                    for chunk in response.iter_content(DOWNLOAD_CHUNK_SIZE):
                        if chunk:
                            handle.write(chunk)
            if destination.stat().st_size > 0:
                return
            raise BuildError("downloaded master is empty")
        except Exception as exc:
            last_error = type(exc).__name__
            destination.unlink(missing_ok=True)
            if attempt < DOWNLOAD_RETRIES:
                time.sleep(2 * attempt)
                continue
    raise BuildError(
        f"download failed after {DOWNLOAD_RETRIES} attempts: {last_error}"
    )


# ---------------------------------------------------------------------------
# S3 helpers
# ---------------------------------------------------------------------------


def make_s3_client(env: dict[str, str]) -> Any:
    try:
        import boto3
        from botocore.config import Config
    except ImportError as exc:
        raise BuildError(
            "boto3 is required; install it with "
            "'python -m pip install boto3'"
        ) from exc
    region = os.environ.get("AWS_DEFAULT_REGION", "").strip() or DEFAULT_AWS_REGION
    config = Config(
        signature_version="s3v4",
        retries={"max_attempts": 3, "mode": "standard"},
        connect_timeout=15,
        read_timeout=180,
        max_pool_connections=10,
    )
    return boto3.client(
        "s3",
        endpoint_url=env["S3_ENDPOINT"],
        aws_access_key_id=env["S3_ACCESS_KEY"],
        aws_secret_access_key=env["S3_SECRET_KEY"],
        region_name=region,
        config=config,
    )


def object_exists(client: Any, bucket: str, key: str) -> bool:
    from botocore.exceptions import ClientError

    try:
        client.head_object(Bucket=bucket, Key=key)
        return True
    except ClientError as exc:
        error = exc.response.get("Error") or {}
        status = (exc.response.get("ResponseMetadata") or {}).get(
            "HTTPStatusCode"
        )
        if str(error.get("Code")) in {"404", "NoSuchKey", "NotFound"} or status == 404:
            return False
        raise


def upload_if_needed(
    client: Any,
    bucket: str,
    key: str,
    path: Path,
    force: bool,
    stats: Stats,
) -> None:
    if not force and object_exists(client, bucket, key):
        stats.uploads_skipped += 1
        return
    client.upload_file(
        str(path),
        bucket,
        key,
        ExtraArgs={
            "ContentType": CONTENT_TYPE,
            "CacheControl": CACHE_CONTROL,
        },
    )
    stats.uploads += 1


# ---------------------------------------------------------------------------
# Catalog entry construction and build loop
# ---------------------------------------------------------------------------


def make_entry(
    family: Family,
    scene_index: int,
    video_id: str,
    encoded: EncodedFiles,
    source_hash: str,
    hit: dict[str, Any],
    base: str,
    allocator: TrackAllocator,
) -> dict[str, Any]:
    if not 0 <= scene_index < len(family.captions_en):
        raise BuildError(
            f"family {family.key!r} has no copy for scene index {scene_index}"
        )
    stage = family.stages[scene_index % len(family.stages)]
    sound = family.sounds[scene_index % len(family.sounds)]
    title = family.titles[scene_index]
    # Mountains and overcast light carry the horizon finale: scene 2 is the
    # pale ridge / quiet horizon and scene 5 the soft closing light. app.js
    # anchors one such frame at the very end of the passage.
    is_finale = family.key in ("mountains", "overcast") and scene_index in (2, 5)
    url_1080 = f"{base}/{KEY_PREFIX_1080}/{video_id}.mp4"
    url_720 = f"{base}/{KEY_PREFIX_720}/{video_id}.mp4"
    page_url = str(hit.get("pageURL") or f"https://pixabay.com/videos/id-{hit.get('id')}/")
    credit = str(hit.get("user") or "Pixabay contributor")
    number = id_number(video_id) or 0
    return {
        "id": video_id,
        "title": title,
        "description": title,
        "title_ru": f"Сон {number:02d}",
        "url": url_1080,
        "url1080": url_1080,
        "url720": url_720,
        "size": encoded.size_1080,
        "size720": encoded.size_720,
        "stage": stage,
        "archetype": STAGE_ARCHETYPES[stage],
        "is_finale": is_finale,
        "is_surreal": False,
        "source": "pixabay",
        "sourcePage": page_url,
        "credit": credit,
        "license": LICENSE_NAME,
        "vertical": True,
        "width": DESKTOP_WIDTH,
        "height": DESKTOP_HEIGHT,
        "duration": LOOP_DURATION_SECONDS,
        "tier": "1080",
        "caption_en": family.captions_en[scene_index],
        "caption_ru": family.captions_ru[scene_index],
        "soundCategory": sound,
        "trackId": allocator.choose(sound),
        "fileHash": source_hash,
    }


def seed_track_usage(existing: list[dict[str, Any]]) -> dict[str, int]:
    usage: dict[str, int] = {}
    for entry in existing:
        track = entry.get("trackId")
        if isinstance(track, str) and track:
            usage[track] = usage.get(track, 0) + 1
    return usage


def build_entries(
    args: argparse.Namespace,
    families: list[Family],
    remaining: dict[str, int],
    caption_offsets: dict[str, int],
    existing: list[dict[str, Any]],
    env: dict[str, str],
    stats: Stats,
    work_dir: Path,
) -> list[dict[str, Any]]:
    requests = import_requests()
    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})
    client = make_s3_client(env)
    bucket = env["S3_BUCKET"]
    base = public_base(env)

    allocator = TrackAllocator(seed_track_usage(existing))
    seen_pixabay: set[str] = set()
    seen_hashes: set[str] = set()
    for entry in existing:
        pixabay_id = pixabay_id_from_entry(entry)
        if pixabay_id:
            seen_pixabay.add(pixabay_id)
        source_hash = source_hash_from_entry(entry)
        if source_hash:
            seen_hashes.add(source_hash)

    next_number = next_id_number(existing)
    new_entries: list[dict[str, Any]] = []

    for family in families:
        need = remaining.get(family.key, 0)
        if need <= 0:
            continue
        built_for_family = 0
        attempts = 0
        order = args.order or family.order

        hits = family_hits(session, env["PIXABAY_API_KEY"], family, order, stats)
        while built_for_family < need:
            if args.limit and attempts >= args.limit:
                stats.limit_stops += 1
                print(
                    f"  {family.key}: stopped at --limit {args.limit} "
                    f"({built_for_family}/{need} built)"
                )
                break
            hit = next(hits, None)
            if hit is None:
                break

            pixabay_id = str(hit.get("id") or "").strip()
            if not pixabay_id:
                continue
            if pixabay_id in seen_pixabay:
                stats.duplicate_pixabay += 1
                continue
            seen_pixabay.add(pixabay_id)

            rendition = pick_rendition(hit)
            if rendition is None:
                stats.rejected_rendition += 1
                continue

            attempts += 1
            stats.downloads += 1
            master = work_dir / f"master-{pixabay_id}.mp4"
            try:
                download_master(session, str(rendition["url"]), master)
            except BuildError as exc:
                stats.download_errors += 1
                print(f"  skip {pixabay_id}: {exc}")
                master.unlink(missing_ok=True)
                continue

            try:
                inspect_source(ffprobe_media(master))
            except (BuildError, SourceRejected) as exc:
                stats.rejected_source += 1
                print(f"  reject {pixabay_id}: {exc}")
                master.unlink(missing_ok=True)
                continue

            source_hash = sha256_file(master)
            if source_hash in seen_hashes:
                stats.duplicate_hash += 1
                print(f"  skip {pixabay_id}: duplicate source file")
                master.unlink(missing_ok=True)
                continue

            try:
                encoded = encode_candidate(master, work_dir, pixabay_id)
            except SizeRejected as exc:
                stats.size_rejections += 1
                print(f"  reject {pixabay_id}: {exc}")
                master.unlink(missing_ok=True)
                continue
            except EncodeFailure as exc:
                stats.encode_failures += 1
                print(f"  reject {pixabay_id}: {exc}")
                master.unlink(missing_ok=True)
                continue

            video_id = format_id(next_number)
            key_720 = f"{KEY_PREFIX_720}/{video_id}.mp4"
            key_1080 = f"{KEY_PREFIX_1080}/{video_id}.mp4"
            upload_if_needed(
                client, bucket, key_720, encoded.path_720, args.force, stats
            )
            upload_if_needed(
                client, bucket, key_1080, encoded.path_1080, args.force, stats
            )

            scene_index = caption_offsets.get(family.key, 0) + built_for_family
            entry = make_entry(
                family,
                scene_index,
                video_id,
                encoded,
                source_hash,
                hit,
                base,
                allocator,
            )
            new_entries.append(entry)
            seen_hashes.add(source_hash)
            next_number += 1
            built_for_family += 1
            stats.built += 1
            print(
                f"  built {video_id}: "
                f"1080={encoded.size_1080:,} B 720={encoded.size_720:,} B"
            )
            master.unlink(missing_ok=True)

        if built_for_family < need:
            raise BuildError(
                f"family {family.key!r}: built {built_for_family} of {need} "
                "requested scenes (sources exhausted or --limit reached)"
            )
    return new_entries


# ---------------------------------------------------------------------------
# Reporting and CLI
# ---------------------------------------------------------------------------


def print_plan(
    args: argparse.Namespace,
    families: list[Family],
    quotas: dict[str, int],
    remaining: dict[str, int],
    existing: list[dict[str, Any]],
    existing_new: list[dict[str, Any]],
    existing_counts: dict[str, int],
    ranges: dict[str, tuple[int, int]],
    env: dict[str, str],
    missing: list[str],
) -> None:
    print("=== Yoursanctuary catalog plan (dry run) ===")
    print(f"project root: {PROJECT_ROOT}")
    print(f"catalog: {args.videos_json} ({len(existing)} entries)")
    print(f"catalog script output: {args.videos_data_js}")
    print(f"existing new-prefix entries: {len(existing_new)}")
    print(f"target new scenes: {sum(quotas.values())}")
    print(f"scenes to build this run: {sum(remaining.values())}")
    print(f"next free id: {format_id(next_id_number(existing))}")
    print("families:")
    for family in families:
        low, high = ranges[family.key]
        id_range = (
            f"{format_id(low)}..{format_id(high)}"
            if quotas[family.key]
            else "none"
        )
        print(
            f"  {family.key:<10} target={quotas[family.key]:>2} "
            f"existing={existing_counts.get(family.key, 0):>2} "
            f"remaining={remaining[family.key]:>2} planned_ids={id_range}"
        )
    print("encode canon:")
    print(
        f"  source: height >= {SOURCE_MIN_HEIGHT}, vertical, "
        f"aspect {SOURCE_ASPECT_MIN:.2f}-{SOURCE_ASPECT_MAX:.2f}"
    )
    print(
        f"  loop: {LOOP_START_SECONDS:.1f}s..{LOOP_END_SECONDS:.1f}s "
        f"({LOOP_DURATION_SECONDS:.1f}s), {FPS} fps, no audio, lanczos"
    )
    print(
        f"  720p: 2-pass High {MOBILE_BITRATE} "
        f"({MOBILE_MAXRATE}/{MOBILE_BUFSIZE}), "
        f"target {MOBILE_MIN_BYTES / 1_000_000:.2f}-"
        f"{MOBILE_MAX_BYTES / 1_000_000:.2f} MB"
    )
    print(
        f"  1080p: CRF {DESKTOP_CRF} "
        f"({DESKTOP_MAXRATE}/{DESKTOP_BUFSIZE}), "
        f"max {DESKTOP_MAX_BYTES / 1_000_000:.1f} MB"
    )
    print(
        "  keyframes: every second, +faststart, "
        "aq-mode 2, aq-strength 1.15, deblock -1:-1"
    )
    print(f"S3 prefixes: {KEY_PREFIX_720}/ and {KEY_PREFIX_1080}/")
    print(f"public base: {public_base(env)}")
    for tool in ("ffmpeg", "ffprobe"):
        print(f"{tool}: {'found' if shutil.which(tool) else 'MISSING'}")
    if missing:
        print("missing env (a real build would fail): " + ", ".join(missing))
    else:
        print("env: all required keys are present")
    print("dry run: no network requests, no S3 writes, no file writes")


def print_summary(
    new_entries: list[dict[str, Any]],
    all_entries: list[dict[str, Any]],
    stats: Stats,
    env: dict[str, str],
    videos_json: Path,
    videos_data_js: Path,
) -> None:
    bucket = env.get("S3_BUCKET", "")
    print()
    print("=== build summary ===")
    print(
        f"built: {stats.built}  catalog: {len(all_entries)}  "
        f"existing kept: {len(all_entries) - len(new_entries)}"
    )
    if new_entries:
        print(f"new ids: {new_entries[0]['id']}..{new_entries[-1]['id']}")
    for entry in new_entries:
        print(
            f"  {entry['id']}  1080={entry['size'] / 1_000_000:.2f} MB  "
            f"720={entry['size720'] / 1_000_000:.2f} MB  "
            f"s3://{bucket}/{KEY_PREFIX_1080}/{entry['id']}.mp4  "
            f"s3://{bucket}/{KEY_PREFIX_720}/{entry['id']}.mp4"
        )
    counters = {
        "duplicate_pixabay": stats.duplicate_pixabay,
        "duplicate_hash": stats.duplicate_hash,
        "rejected_rendition": stats.rejected_rendition,
        "rejected_source": stats.rejected_source,
        "download_errors": stats.download_errors,
        "encode_failures": stats.encode_failures,
        "size_rejections": stats.size_rejections,
        "limit_stops": stats.limit_stops,
        "uploads": stats.uploads,
        "uploads_skipped": stats.uploads_skipped,
    }
    active = ", ".join(f"{key}={value}" for key, value in counters.items() if value)
    print(f"skipped/rejected: {active or 'none'}")
    print(f"api queries: {stats.api_queries}  downloads: {stats.downloads}")
    print(
        f"outputs: {videos_json} ({videos_json.stat().st_size:,} B), "
        f"{videos_data_js} ({videos_data_js.stat().st_size:,} B)"
    )


def positive_int(value: str) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError) as exc:
        raise argparse.ArgumentTypeError("must be an integer") from exc
    if parsed < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return parsed


def nonnegative_int(value: str) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError) as exc:
        raise argparse.ArgumentTypeError("must be an integer") from exc
    if parsed < 0:
        raise argparse.ArgumentTypeError("must be zero or greater")
    return parsed


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Build the Yoursanctuary vertical dream-video catalog.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "--count",
        type=nonnegative_int,
        default=DEFAULT_COUNT,
        help=(
            "target number of scenes in the new S3 prefixes (default "
            f"{DEFAULT_COUNT}); existing new-prefix entries count toward it"
        ),
    )
    parser.add_argument(
        "--per-family",
        type=positive_int,
        default=DEFAULT_PER_FAMILY,
        help=(
            "per-family scene target (default "
            f"{DEFAULT_PER_FAMILY}, maximum {MAX_PER_FAMILY_COPY})"
        ),
    )
    parser.add_argument(
        "--families",
        default="all",
        help="comma-separated family keys, or 'all' (default: all)",
    )
    parser.add_argument(
        "--limit",
        type=nonnegative_int,
        default=0,
        help="maximum source candidates downloaded per family (0 = unlimited)",
    )
    parser.add_argument(
        "--order",
        choices=("latest", "popular"),
        default=None,
        help="override the Pixabay ordering for every family",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="validate inputs and print the plan without network or writes",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="overwrite existing S3 objects",
    )
    parser.add_argument(
        "--videos-json",
        type=Path,
        default=DEFAULT_VIDEOS_JSON,
        help=f"pretty catalog JSON (default: {DEFAULT_VIDEOS_JSON})",
    )
    parser.add_argument(
        "--videos-data-js",
        type=Path,
        default=DEFAULT_VIDEOS_DATA_JS,
        help=f"compact JS catalog (default: {DEFAULT_VIDEOS_DATA_JS})",
    )
    parser.add_argument(
        "--work-dir",
        type=Path,
        default=None,
        help="optional parent directory for temporary master/encode files",
    )
    parser.add_argument(
        "--keep-work",
        action="store_true",
        help="keep temporary files for debugging",
    )
    return parser


def require_tools() -> None:
    for tool in ("ffmpeg", "ffprobe"):
        if shutil.which(tool) is None:
            raise BuildError(f"{tool} is required but was not found on PATH")


def require_python_dependencies() -> None:
    try:
        import requests  # noqa: F401
    except ImportError as exc:
        raise BuildError(
            "the 'requests' package is required; install it with "
            "'python -m pip install requests'"
        ) from exc
    try:
        import boto3  # noqa: F401
    except ImportError as exc:
        raise BuildError(
            "boto3 is required; install it with 'python -m pip install boto3'"
        ) from exc


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    stats = Stats()

    try:
        if args.per_family > MAX_PER_FAMILY_COPY:
            raise BuildError(
                f"--per-family maximum is {MAX_PER_FAMILY_COPY}"
            )
        validate_copy()
        families = select_families(args.families)
        quotas = allocate_quotas(families, args.count, args.per_family)
        existing = load_existing(args.videos_json)
        env = read_env()
        missing = missing_env(env)

        existing_new = [entry for entry in existing if is_new_prefix_entry(entry)]
        ranges = family_ranges(families, quotas)
        existing_counts = count_existing_by_range(existing_new, ranges)
        target_total = sum(quotas.values())

        if len(existing_new) >= target_total:
            remaining = {family.key: 0 for family in families}
        else:
            remaining = {
                family.key: max(0, quotas[family.key] - existing_counts[family.key])
                for family in families
            }
            desired = target_total - len(existing_new)
            if sum(remaining.values()) != desired:
                # Ids outside the planned ranges (for example after a manual
                # edit) still count toward the target; refill evenly.
                remaining = allocate_quotas(
                    families, desired, MAX_PER_FAMILY_COPY
                )
        caption_offsets = {
            family.key: existing_counts.get(family.key, 0) for family in families
        }

        if args.dry_run:
            print_plan(
                args,
                families,
                quotas,
                remaining,
                existing,
                existing_new,
                existing_counts,
                ranges,
                env,
                missing,
            )
            return 0

        if missing:
            raise BuildError(
                "missing required environment variable(s): " + ", ".join(missing)
            )

        if sum(remaining.values()) == 0:
            merged = merge_entries(existing, [])
            write_catalog(args.videos_json, args.videos_data_js, merged)
            print("catalog already at target; outputs refreshed unchanged")
            print_summary(
                [],
                merged,
                stats,
                env,
                args.videos_json,
                args.videos_data_js,
            )
            return 0

        require_tools()
        require_python_dependencies()

        work_dir = Path(
            tempfile.mkdtemp(
                prefix="yoursanctuary-catalog-",
                dir=str(args.work_dir) if args.work_dir else None,
            )
        )
        try:
            new_entries = build_entries(
                args,
                families,
                remaining,
                caption_offsets,
                existing,
                env,
                stats,
                work_dir,
            )
        finally:
            if args.keep_work:
                print(f"work directory kept: {work_dir}")
            else:
                shutil.rmtree(work_dir, ignore_errors=True)

        merged = merge_entries(existing, new_entries)
        write_catalog(args.videos_json, args.videos_data_js, merged)
        print_summary(
            new_entries,
            merged,
            stats,
            env,
            args.videos_json,
            args.videos_data_js,
        )
        return 0
    except BuildError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("interrupted", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
