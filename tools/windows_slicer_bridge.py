"""Windows Slicer Bridge implementing Bambuddy's sidecar API on port 8090.

Routes Snapmaker U1 / Klipper profiles to Snapmaker Orca U1 (`snapmaker-orca.exe`)
and Bambu Lab profiles to Bambu Studio (`bambu-studio.exe`).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import tempfile
import zipfile
from pathlib import Path

from aiohttp import web

if sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))
from backend.app.services.gcode_parser import parse_gcode_metadata  # noqa: E402

BAMBU_STUDIO_EXE = Path(os.environ.get("BAMBU_STUDIO_EXE", r"C:\Program Files\Bambu Studio\bambu-studio.exe"))
SNAPMAKER_ORCA_EXE = Path(os.environ.get("SNAPMAKER_ORCA_EXE", r"C:\Program Files\Snapmaker_Orca_U1\snapmaker-orca.exe"))
APPDATA = Path(os.environ.get("APPDATA", ""))

PROGRESS_STORE: dict[str, dict] = {}


def _detect_is_u1(printer_profile_raw: bytes | None, model_filename: str) -> bool:
    if printer_profile_raw:
        low = printer_profile_raw.decode("utf-8", errors="replace").lower()
        if "snapmaker" in low or '"u1"' in low or "snapmaker u1" in low or '"klipper"' in low:
            return True
    name_low = model_filename.lower()
    if "snapmaker" in name_low or "_u1" in name_low or "-u1" in name_low:
        return True
    return False


_PROFILE_CACHE: dict[str, dict[str, dict]] | None = None
_BUNDLED_CACHE: dict[str, list[dict]] | None = None


def _normalize_category(raw_cat: str) -> str | None:
    low = raw_cat.lower()
    if low in ("filament",):
        return "filament"
    if low in ("printer", "machine"):
        return "printer"
    if low in ("process", "print"):
        return "process"
    return None


def _is_a1_bundled(cat: str, name: str, compat: list) -> bool:
    low = name.lower()
    compat_str = " ".join(str(c).lower() for c in compat)
    if "a1 mini" in low or "a1m" in low or "a1 mini" in compat_str:
        return False
    if cat == "printer":
        return "bambu lab a1" in low
    if compat:
        return any("bambu lab a1" in str(c).lower() and "mini" not in str(c).lower() for c in compat)
    return bool(re.search(r"@bbl\s+a1\b|@bambu\s+lab\s+a1\b|\ba1\b", low))


def _is_u1_bundled(cat: str, name: str, compat: list) -> bool:
    low = name.lower()
    compat_str = " ".join(str(c).lower() for c in compat)
    if cat == "printer":
        return "snapmaker u1" in low or bool(re.search(r"\bu1\b", low))
    if compat:
        return any("u1" in str(c).lower() or "snapmaker u1" in str(c).lower() for c in compat)
    return "snapmaker u1" in low or bool(re.search(r"\bu1\b", low)) or ("snapmaker" in low and cat == "filament")


def _load_profile_index() -> tuple[dict[str, dict[str, dict]], dict[str, list[dict]]]:
    global _PROFILE_CACHE, _BUNDLED_CACHE
    if _PROFILE_CACHE is not None and _BUNDLED_CACHE is not None:
        return _PROFILE_CACHE, _BUNDLED_CACHE

    by_cat: dict[str, dict[str, dict]] = {"filament": {}, "printer": {}, "process": {}}
    bundled: dict[str, list[dict]] = {"filament": [], "printer": [], "process": []}
    seen_bundled: dict[str, set[str]] = {"filament": set(), "printer": set(), "process": set()}

    roots = [
        ("bambu", Path(r"C:\Program Files\Bambu Studio\resources\profiles")),
        ("bambu", APPDATA / "BambuStudio" / "system"),
        ("bambu", APPDATA / "BambuStudio" / "user"),
        ("snapmaker", Path(r"C:\Program Files\Snapmaker_Orca_U1\resources\profiles")),
        ("snapmaker", APPDATA / "Snapmaker_Orca" / "system"),
        ("snapmaker", APPDATA / "Snapmaker_Orca" / "user"),
    ]
    for source_kind, root in roots:
        if not root.exists():
            continue
        for p in root.rglob("*.json"):
            cat = _normalize_category(p.parent.name)
            if not cat:
                continue
            try:
                data = json.loads(p.read_text(encoding="utf-8", errors="replace"))
            except Exception:
                continue
            if not isinstance(data, dict):
                continue
            name = str(data.get("name") or p.stem)
            by_cat[cat][name] = data
            if str(data.get("instantiation", "")).lower() == "true" and name not in seen_bundled[cat]:
                compat = data.get("compatible_printers")
                compat_list = compat if isinstance(compat, list) else []
                keep = (
                    _is_a1_bundled(cat, name, compat_list)
                    if source_kind == "bambu"
                    else _is_u1_bundled(cat, name, compat_list)
                )
                if not keep:
                    continue
                seen_bundled[cat].add(name)
                entry: dict = {
                    "name": name,
                    "base_id": str(data.get("setting_id") or name),
                }
                if compat_list:
                    entry["compatible_printers"] = compat_list
                bundled[cat].append(entry)

    for cat in bundled:
        bundled[cat].sort(key=lambda item: item["name"].lower())

    _PROFILE_CACHE = by_cat
    _BUNDLED_CACHE = bundled
    return by_cat, bundled


def _resolve_inherits(category: str, profile: dict) -> dict:
    by_cat, _ = _load_profile_index()
    cat = _normalize_category(category) or "process"
    cat_map = by_cat.get(cat, {})

    chain: list[dict] = []
    cur: dict | None = profile
    visited: set[str] = set()
    for _ in range(20):
        if not isinstance(cur, dict):
            break
        chain.append(cur)
        parent_name = cur.get("inherits")
        if not isinstance(parent_name, str) or not parent_name.strip() or parent_name in visited:
            break
        visited.add(parent_name)
        cur = cat_map.get(parent_name)

    merged: dict = {}
    for item in reversed(chain):
        merged.update(item)
    return merged


async def handle_health(_request: web.Request) -> web.Response:
    return web.json_response(
        {
            "status": "ok",
            "slicers": {
                "bambu_studio": BAMBU_STUDIO_EXE.exists(),
                "snapmaker_orca": SNAPMAKER_ORCA_EXE.exists(),
            },
        }
    )


async def handle_bundled_profiles(_request: web.Request) -> web.Response:
    _, bundled = _load_profile_index()
    return web.json_response(bundled)


async def handle_resolve_profile(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON"}, status=400)
    category = str(body.get("category") or "process") if isinstance(body, dict) else "process"
    raw = body.get("profile") or body.get("setting") or body if isinstance(body, dict) else {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except Exception:
            raw = {}
    if not isinstance(raw, dict):
        raw = {}
    merged = _resolve_inherits(category, raw)
    return web.json_response({"profile": merged})


async def handle_progress(request: web.Request) -> web.Response:
    req_id = request.match_info["request_id"]
    info = PROGRESS_STORE.get(req_id)
    if not info:
        return web.json_response({"status": "running", "percent": 0, "stage": "Initializing"})
    return web.json_response(info)


def _extract_metrics(content: bytes, is_zip: bool) -> tuple[int, float, float]:
    gcode_bytes = content
    if is_zip:
        try:
            with zipfile.ZipFile(io_bytes := __import__("io").BytesIO(content), "r") as zf:
                for name in zf.namelist():
                    if name.startswith("Metadata/plate_") and name.endswith(".gcode"):
                        gcode_bytes = zf.read(name)
                        break
        except Exception:
            pass
    meta = parse_gcode_metadata(gcode_bytes)
    time_s = int(meta.get("print_time_seconds") or 0)
    fil_g = float(meta.get("filament_used_grams") or 0.0)
    fil_mm = 0.0
    m_mm = re.search(
        r"^;\s*filament used \[mm\]\s*=\s*(.+)$",
        gcode_bytes[:65536].decode("utf-8", errors="replace") + "\n" + gcode_bytes[-65536:].decode("utf-8", errors="replace"),
        re.MULTILINE,
    )
    if m_mm:
        try:
            fil_mm = round(sum(float(x.strip()) for x in m_mm.group(1).split(",") if x.strip()), 2)
        except ValueError:
            pass
    return time_s, fil_g, fil_mm


async def handle_slice(request: web.Request) -> web.Response:
    reader = await request.multipart()
    model_bytes = b""
    model_filename = "model.3mf"
    printer_bytes: bytes | None = None
    preset_bytes: bytes | None = None
    filament_list: list[bytes] = []
    plate: str | None = None
    export_type = "gcode"
    arrange = False
    orient = False
    request_id = ""

    while True:
        part = await reader.next()
        if part is None:
            break
        name = part.name or ""
        if name == "file":
            model_filename = part.filename or "model.3mf"
            model_bytes = await part.read()
        elif name == "printerProfile":
            printer_bytes = await part.read()
        elif name == "presetProfile":
            preset_bytes = await part.read()
        elif name == "filamentProfile":
            filament_list.append(await part.read())
        elif name == "plate":
            plate = (await part.text()).strip()
        elif name == "exportType":
            export_type = (await part.text()).strip().lower()
        elif name == "arrange":
            arrange = (await part.text()).strip().lower() in ("1", "true", "yes")
        elif name == "orient":
            orient = (await part.text()).strip().lower() in ("1", "true", "yes")
        elif name == "requestId":
            request_id = (await part.text()).strip()

    if not model_bytes:
        return web.json_response({"message": "Missing model file"}, status=400)

    is_u1 = _detect_is_u1(printer_bytes, model_filename)
    exe = SNAPMAKER_ORCA_EXE if is_u1 and SNAPMAKER_ORCA_EXE.exists() else BAMBU_STUDIO_EXE
    if not exe.exists():
        return web.json_response({"message": f"Slicer executable not found: {exe}"}, status=500)

    if request_id:
        PROGRESS_STORE[request_id] = {"status": "running", "percent": 15, "stage": f"Slicing with {exe.name}"}

    with tempfile.TemporaryDirectory(prefix="bambuddy_slice_") as tmp:
        tmp_dir = Path(tmp)
        in_path = tmp_dir / Path(model_filename).name
        in_path.write_bytes(model_bytes)

        out_dir = tmp_dir / "out"
        out_dir.mkdir(exist_ok=True)

        cmd = [str(exe), "--slice", plate or "0", "--allow-newer-file", "--outputdir", str(out_dir)]

        settings_files: list[str] = []
        if printer_bytes:
            p_path = tmp_dir / "printer.json"
            p_path.write_bytes(printer_bytes)
            settings_files.append(str(p_path))
        if preset_bytes:
            pr_path = tmp_dir / "process.json"
            pr_path.write_bytes(preset_bytes)
            settings_files.append(str(pr_path))
        if settings_files:
            cmd.extend(["--load-settings", ";".join(settings_files)])

        if filament_list:
            fil_paths: list[str] = []
            for idx, fbytes in enumerate(filament_list):
                fp = tmp_dir / f"filament_{idx}.json"
                fp.write_bytes(fbytes)
                fil_paths.append(str(fp))
            cmd.extend(["--load-filaments", ";".join(fil_paths)])

        if arrange:
            cmd.extend(["--arrange", "1"])
        if orient:
            cmd.extend(["--orient", "1"])

        want_3mf = export_type == "3mf" and not is_u1
        if want_3mf:
            # Slicer CLI joins --outputdir + --export-3mf; an absolute Windows path causes exit -13.
            cmd.extend(["--export-3mf", "sliced.gcode.3mf"])

        cmd.append(str(in_path))
        print(f"[slice] start exe={exe.name} file={model_filename} plate={plate or '0'} export={export_type or 'gcode'}", flush=True)

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await proc.communicate()
        if proc.returncode != 0:
            err_msg = (stderr or stdout or b"").decode("utf-8", errors="replace").strip()
            result_json = out_dir / "result.json"
            if not err_msg and result_json.exists():
                try:
                    rj = json.loads(result_json.read_text(encoding="utf-8", errors="replace"))
                    err_msg = str(rj.get("error_string") or f"return_code={rj.get('return_code')}")
                except Exception:
                    pass
            err_msg = (err_msg or f"exit code {proc.returncode}")[:500]
            print(f"[slice] failed exe={exe.name} rc={proc.returncode} err={err_msg}", flush=True)
            if request_id:
                PROGRESS_STORE[request_id] = {"status": "failed", "percent": 0, "stage": err_msg}
            return web.json_response({"message": f"Slicer CLI failed (code {proc.returncode}): {err_msg}", "details": err_msg}, status=500)

        out_file: Path | None = None
        if want_3mf and (out_dir / "sliced.gcode.3mf").exists():
            out_file = out_dir / "sliced.gcode.3mf"
        elif is_u1:
            gcodes = sorted(out_dir.rglob("*.gcode"))
            if gcodes:
                out_file = gcodes[0]
        if out_file is None:
            candidates = sorted(list(out_dir.rglob("*.gcode.3mf")) + list(out_dir.rglob("*.gcode")))
            if candidates:
                out_file = candidates[0]

        if out_file is None or not out_file.exists():
            return web.json_response({"message": "Slicer produced no output file"}, status=500)

        out_bytes = out_file.read_bytes()
        is_zip = out_bytes.startswith(b"PK\x03\x04")
        time_s, fil_g, fil_mm = _extract_metrics(out_bytes, is_zip)

        if request_id:
            PROGRESS_STORE[request_id] = {"status": "completed", "percent": 100, "stage": "Completed"}

        return web.Response(
            body=out_bytes,
            content_type="application/octet-stream",
            headers={
                "X-Print-Time-Seconds": str(time_s),
                "X-Filament-Used-G": str(fil_g),
                "X-Filament-Used-Mm": str(fil_mm),
            },
        )


def create_app() -> web.Application:
    app = web.Application(client_max_size=256 * 1024 * 1024)
    app.router.add_get("/health", handle_health)
    app.router.add_get("/profiles/bundled", handle_bundled_profiles)
    app.router.add_post("/profiles/resolve", handle_resolve_profile)
    app.router.add_get("/slice/progress/{request_id}", handle_progress)
    app.router.add_post("/slice", handle_slice)
    return app


if __name__ == "__main__":
    port = int(os.environ.get("SLICER_BRIDGE_PORT", "8090"))
    print(f"Starting Bambuddy Windows Slicer Bridge on 0.0.0.0:{port} ...")
    web.run_app(create_app(), host="0.0.0.0", port=port)
