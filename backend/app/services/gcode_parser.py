"""G-code metadata, thumbnail, and printer-model parser for Klipper / Snapmaker U1 files."""

from __future__ import annotations

import base64
import io
import json
import logging
import re
import zipfile
from pathlib import Path

from backend.app.utils.printer_models import normalize_printer_model

logger = logging.getLogger(__name__)

_CHUNK_SIZE = 65536  # 64 KB head + 64 KB tail


def _read_head_tail_text(source: bytes | Path) -> str:
    """Read first 64 KB and last 64 KB of a G-code file as UTF-8 text."""
    if isinstance(source, (bytes, bytearray)):
        if len(source) <= _CHUNK_SIZE * 2:
            raw = bytes(source)
        else:
            raw = bytes(source[:_CHUNK_SIZE]) + b"\n" + bytes(source[-_CHUNK_SIZE:])
    else:
        size = source.stat().st_size
        with open(source, "rb") as f:
            if size <= _CHUNK_SIZE * 2:
                raw = f.read()
            else:
                head = f.read(_CHUNK_SIZE)
                f.seek(max(0, size - _CHUNK_SIZE))
                tail = f.read(_CHUNK_SIZE)
                raw = head + b"\n" + tail
    return raw.decode("utf-8", errors="replace")


def _parse_duration_seconds(text: str | None) -> int | None:
    """Parse slicer duration strings like '2d 4h 48m 34s' or '47m 14s' into seconds."""
    if not text:
        return None
    total = 0
    matched = False
    for val, unit in re.findall(r"(\d+)\s*([dhms])", text.lower()):
        matched = True
        n = int(val)
        if unit == "d":
            total += n * 86400
        elif unit == "h":
            total += n * 3600
        elif unit == "m":
            total += n * 60
        elif unit == "s":
            total += n
    return total if matched else None


def is_valid_klipper_gcode(source: bytes | Path) -> bool:
    """Return True if raw .gcode contains valid slicer/Klipper printer metadata.

    Used by upload validation so valid Snapmaker U1 / Klipper .gcode files
    are accepted into the library while arbitrary/corrupt .gcode files remain
    rejected.
    """
    text = _read_head_tail_text(source)
    has_printer_model = bool(re.search(r"^;\s*printer_model\s*=\s*\S+", text, re.MULTILINE))
    has_klipper = bool(re.search(r"^;\s*gcode_flavor\s*=\s*klipper\b", text, re.MULTILINE | re.IGNORECASE))
    has_u1_settings = bool(re.search(r"^;\s*printer_settings_id\s*=.*Snapmaker U1", text, re.MULTILINE | re.IGNORECASE))
    return has_printer_model and (has_klipper or has_u1_settings)


def parse_gcode_metadata(source: bytes | Path) -> dict:
    """Extract printer_model, print time, filament weight, layer count, and flavor from .gcode."""
    text = _read_head_tail_text(source)
    meta: dict = {"is_sliced": True}

    m_model = re.search(r"^;\s*printer_model\s*=\s*(.+)$", text, re.MULTILINE)
    if m_model:
        raw_model = m_model.group(1).strip()
        meta["printer_model"] = raw_model
        meta["sliced_for_model"] = normalize_printer_model(raw_model) or raw_model
    else:
        m_settings = re.search(r"^;\s*printer_settings_id\s*=\s*(.+)$", text, re.MULTILINE)
        if m_settings and "snapmaker u1" in m_settings.group(1).lower():
            meta["printer_model"] = "Snapmaker U1"
            meta["sliced_for_model"] = "U1"

    m_flavor = re.search(r"^;\s*gcode_flavor\s*=\s*(.+)$", text, re.MULTILINE)
    if m_flavor:
        meta["gcode_flavor"] = m_flavor.group(1).strip()

    m_layers = re.search(r"^;\s*total layer(?:s count| number)\s*[:=]\s*(\d+)", text, re.MULTILINE)
    if m_layers:
        meta["total_layers"] = int(m_layers.group(1))

    m_time = re.search(r"^;\s*estimated printing time(?:\s*\([^)]*\))?\s*=\s*(.+)$", text, re.MULTILINE)
    if m_time:
        secs = _parse_duration_seconds(m_time.group(1).strip())
        if secs is not None:
            meta["print_time_seconds"] = secs

    m_grams = re.search(r"^;\s*filament used \[g\]\s*=\s*(.+)$", text, re.MULTILINE)
    if m_grams:
        try:
            weights = [float(x.strip()) for x in m_grams.group(1).split(",") if x.strip()]
            total_g = round(sum(weights), 2)
            if total_g > 0:
                meta["filament_used_grams"] = total_g
        except ValueError:
            pass

    m_type = re.search(r"^;\s*filament_type\s*=\s*(.+)$", text, re.MULTILINE)
    if m_type:
        types = [t.strip() for t in m_type.group(1).split(";") if t.strip()]
        if types:
            meta["filament_type"] = types[0]
            meta["filament_types"] = types

    return meta


def extract_gcode_thumbnail(source: bytes | Path) -> bytes | None:
    """Decode the largest embedded PNG thumbnail (; thumbnail begin WxH ...) from a .gcode file."""
    if isinstance(source, (bytes, bytearray)):
        head_bytes = bytes(source[:524288])  # Thumbnails sit in the first 512 KB
    else:
        with open(source, "rb") as f:
            head_bytes = f.read(524288)

    text = head_bytes.decode("utf-8", errors="replace")
    pattern = re.compile(
        r";\s*thumbnail begin\s+(\d+)x(\d+)\s+\d+\r?\n(.*?);\s*thumbnail end",
        re.DOTALL,
    )
    best_area = -1
    best_png: bytes | None = None
    for match in pattern.finditer(text):
        w, h = int(match.group(1)), int(match.group(2))
        area = w * h
        if area <= best_area:
            continue
        b64_lines = []
        for line in match.group(3).splitlines():
            stripped = line.strip()
            if stripped.startswith(";"):
                stripped = stripped[1:].strip()
            if stripped:
                b64_lines.append(stripped)
        try:
            decoded = base64.b64decode("".join(b64_lines))
            if decoded.startswith(b"\x89PNG\r\n\x1a\n"):
                best_area = area
                best_png = decoded
        except Exception:
            continue
    return best_png


def extract_3mf_model_and_sliced(source: bytes | Path) -> tuple[str | None, str | None, bool]:
    """Return (raw_printer_model, normalized_model, is_sliced) from a 3MF archive."""
    try:
        ctx = zipfile.ZipFile(io.BytesIO(source), "r") if isinstance(source, (bytes, bytearray)) else zipfile.ZipFile(source, "r")
        with ctx as zf:
            names = zf.namelist()
            is_sliced = any(
                name.startswith("Metadata/plate_") and name.endswith(".gcode")
                for name in names
            )
            raw_model: str | None = None
            if "Metadata/project_settings.config" in names:
                try:
                    cfg = json.loads(zf.read("Metadata/project_settings.config").decode("utf-8", errors="replace"))
                    pm = cfg.get("printer_model")
                    if isinstance(pm, str) and pm.strip():
                        raw_model = pm.strip()
                except Exception:
                    pass
            if not raw_model and "Metadata/slice_info.config" in names:
                try:
                    slice_xml = zf.read("Metadata/slice_info.config").decode("utf-8", errors="replace")
                    m = re.search(r'key="printer_model_id"\s+value="([^"]+)"', slice_xml)
                    if m:
                        raw_model = m.group(1).strip()
                except Exception:
                    pass
            norm = normalize_printer_model(raw_model) if raw_model else None
            return raw_model, norm, is_sliced
    except Exception:
        return None, None, False


async def backfill_library_printer_models(db) -> int:
    """Populate file_metadata['printer_model'] and ['is_sliced'] for legacy library files."""
    from sqlalchemy import select
    from backend.app.core.config import settings
    from backend.app.models.library import LibraryFile

    result = await db.execute(select(LibraryFile).where(LibraryFile.deleted_at.is_(None)))
    files = result.scalars().all()
    updated = 0
    for lf in files:
        meta = dict(lf.file_metadata or {})
        if meta.get("printer_model") and "is_sliced" in meta:
            continue
        p = Path(lf.file_path)
        full_path = p if p.is_absolute() else settings.base_dir / lf.file_path
        if not full_path.exists():
            continue
        lower = lf.filename.lower()
        changed = False
        if lower.endswith(".gcode") and not lower.endswith(".gcode.3mf"):
            try:
                parsed = parse_gcode_metadata(full_path)
                for k, v in parsed.items():
                    if k not in meta or meta[k] is None:
                        meta[k] = v
                        changed = True
            except Exception:
                pass
        elif lower.endswith(".3mf"):
            raw_pm, norm_pm, is_sliced = extract_3mf_model_and_sliced(full_path)
            if raw_pm and not meta.get("printer_model"):
                meta["printer_model"] = raw_pm
                changed = True
            if norm_pm and not meta.get("sliced_for_model"):
                meta["sliced_for_model"] = norm_pm
                changed = True
            if "is_sliced" not in meta:
                meta["is_sliced"] = is_sliced
                changed = True
        if changed:
            lf.file_metadata = meta
            updated += 1
    if updated:
        await db.commit()
    return updated
