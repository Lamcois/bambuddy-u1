"""Moonraker HTTP + WebSocket client for Klipper / Snapmaker U1 printers."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from urllib.parse import quote

import aiohttp

from backend.app.services.bambu_mqtt import PrinterState

logger = logging.getLogger(__name__)

_STATE_MAP = {
    "standby": "IDLE",
    "printing": "RUNNING",
    "paused": "PAUSE",
    "complete": "FINISH",
    "cancelled": "FAILED",
    "error": "FAILED",
}

_SUBSCRIBE_OBJECTS = {
    "print_stats": None,
    "display_status": None,
    "virtual_sdcard": None,
    "extruder": None,
    "extruder1": None,
    "extruder2": None,
    "extruder3": None,
    "toolhead": None,
    "heater_bed": None,
    "print_task_config": None,
    "filament_detect": None,
    "temperature_sensor cavity": None,
    "tmc2240 stepper_x": None,
    "tmc2240 stepper_y": None,
    "led cavity_led": None,
    "fan": None,
    "fan_generic cavity_fan": None,
    "fan_generic exhaust_fan": None,
    "fan_generic circulation_fan": None,
    "gcode_move": None,
    "exclude_object": None,
}

_QUERY_QS = "&".join(quote(k, safe="") for k in _SUBSCRIBE_OBJECTS)


def _active_extruder_index(toolhead: dict, extruders: list[dict]) -> int:
    name = str(toolhead.get("extruder") or "")
    if name == "extruder":
        return 0
    if name.startswith("extruder") and name[8:].isdigit():
        idx = int(name[8:])
        if 0 <= idx < 4:
            return idx
    for i, ext in enumerate(extruders):
        if str(ext.get("state") or "").upper() == "ACTIVATE" or ext.get("active_pin") is True:
            return i
    return 0


def _normalize_hex(raw: str | None) -> str:
    if not raw:
        return "#6b7280"
    cleaned = raw.strip().lstrip("#")
    if len(cleaned) >= 6:
        return f"#{cleaned[:6].upper()}"
    return "#6b7280"


def _fan_pct(obj: dict) -> int:
    return int(round(float(obj.get("speed") or 0.0) * 100))


class MoonrakerClient:
    """Async Moonraker client matching Bambuddy's PrinterState contract."""

    def __init__(
        self,
        ip_address: str,
        port: int = 7125,
        api_key: str | None = None,
        on_state_change: Callable[[PrinterState], None] | None = None,
    ):
        self.ip_address = ip_address
        self.port = port or 7125
        self._api_key = api_key or ""
        self.on_state_change = on_state_change

        self.state = PrinterState()
        self._running = False
        self._task: asyncio.Task | None = None
        self._session: aiohttp.ClientSession | None = None
        self._raw_status: dict = {}
        self._cached_snapshot_path: str | None = None
        self._cached_snapshot_ts: float = 0.0
        self._cached_stream_path: str | None = None
        self._cached_stream_ts: float = 0.0
        self._last_emit_ts: float = 0.0
        self._last_emitted_sig: tuple | None = None
        self._meta_filename: str | None = None
        self._meta_estimated_time: float | None = None
        self._meta_thumbnail_path: str | None = None
        self._meta_task: asyncio.Task | None = None

    @property
    def base_url(self) -> str:
        return f"http://{self.ip_address}:{self.port}"

    @property
    def ws_url(self) -> str:
        return f"ws://{self.ip_address}:{self.port}/websocket"

    def _headers(self) -> dict[str, str]:
        if self._api_key:
            return {"X-Api-Key": self._api_key}
        return {}

    async def _ensure_session(self) -> aiohttp.ClientSession:
        if self._session is None or self._session.closed:
            timeout = aiohttp.ClientTimeout(total=15, connect=6)
            self._session = aiohttp.ClientSession(timeout=timeout)
        return self._session

    async def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._task = asyncio.create_task(self._run_loop())

    async def stop(self) -> None:
        self._running = False
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        self._task = None
        if self._meta_task and not self._meta_task.done():
            self._meta_task.cancel()
        self._meta_task = None
        if self._session and not self._session.closed:
            await self._session.close()
        self._session = None
        if self.state.connected:
            self.state.connected = False
            self._emit(force=True)

    def _emit(self, force: bool = False) -> None:
        if not self.on_state_change:
            return
        temps = self.state.temperatures or {}
        mr = (self.state.raw_data or {}).get("moonraker") or {}
        sig = (
            self.state.connected,
            self.state.state,
            self.state.current_print,
            round(self.state.progress or 0.0, 1),
            self.state.remaining_time,
            self.state.layer_num,
            self.state.total_layers,
            self.state.active_extruder,
            self.state.chamber_light,
            mr.get("speed_percent"),
            mr.get("flow_percent"),
            mr.get("fan_percent"),
            round(temps.get("nozzle", 0.0), 1),
            round(temps.get("bed", 0.0), 1),
            round(temps.get("chamber", 0.0), 1),
        )
        now = time.monotonic()
        if not force and sig == self._last_emitted_sig and (now - self._last_emit_ts) < 5.0:
            return
        self._last_emitted_sig = sig
        self._last_emit_ts = now
        try:
            self.on_state_change(self.state)
        except Exception as exc:
            logger.debug("Moonraker on_state_change callback error: %s", exc)

    def _apply_status_objects(self, objects: dict, force_emit: bool = False) -> None:
        for k, v in objects.items():
            if isinstance(v, dict):
                existing = self._raw_status.get(k)
                if isinstance(existing, dict):
                    existing.update(v)
                else:
                    self._raw_status[k] = dict(v)

        ps = self._raw_status.get("print_stats", {})
        ds = self._raw_status.get("display_status", {})
        vsd = self._raw_status.get("virtual_sdcard", {})
        bed = self._raw_status.get("heater_bed", {})
        toolhead = self._raw_status.get("toolhead", {})
        task_cfg = self._raw_status.get("print_task_config", {})
        fdetect = self._raw_status.get("filament_detect", {})
        cavity = self._raw_status.get("temperature_sensor cavity", {})
        drv_x = self._raw_status.get("tmc2240 stepper_x", {})
        drv_y = self._raw_status.get("tmc2240 stepper_y", {})
        led_obj = self._raw_status.get("led cavity_led", {})
        fan_obj = self._raw_status.get("fan", {})
        cav_fan = self._raw_status.get("fan_generic cavity_fan", {})
        exh_fan = self._raw_status.get("fan_generic exhaust_fan", {})
        cir_fan = self._raw_status.get("fan_generic circulation_fan", {})
        gmove = self._raw_status.get("gcode_move", {})
        eo = self._raw_status.get("exclude_object", {})

        extruder_keys = ("extruder", "extruder1", "extruder2", "extruder3")
        extruders = [self._raw_status.get(k, {}) for k in extruder_keys]
        active_idx = _active_extruder_index(toolhead, extruders)
        self.state.active_extruder = active_idx

        mr_state = str(ps.get("state") or "standby").lower()
        self.state.state = _STATE_MAP.get(mr_state, "IDLE")

        filename = ps.get("filename") or ""
        if self.state.state in ("RUNNING", "PAUSE", "FINISH", "FAILED") and filename:
            self.state.gcode_file = filename
            self.state.current_print = Path(filename).stem
            self.state.subtask_name = self.state.current_print
            if self.state.state in ("RUNNING", "PAUSE") and filename != self._meta_filename:
                self._meta_filename = filename
                self._meta_estimated_time = None
                self._meta_thumbnail_path = None
                if self._meta_task and not self._meta_task.done():
                    self._meta_task.cancel()
                try:
                    self._meta_task = asyncio.create_task(self._fetch_file_metadata(filename))
                except RuntimeError:
                    pass
        elif self.state.state == "IDLE":
            self.state.gcode_file = None
            self.state.current_print = None
            self.state.subtask_name = None
            self._meta_filename = None
            self._meta_estimated_time = None
            self._meta_thumbnail_path = None

        raw_prog = ds.get("progress")
        if raw_prog is None:
            raw_prog = vsd.get("progress")

        info = ps.get("info") if isinstance(ps.get("info"), dict) else {}
        if info.get("current_layer") is not None:
            self.state.layer_num = int(info.get("current_layer") or 0)
        if info.get("total_layer") is not None:
            self.state.total_layers = int(info.get("total_layer") or 0)

        print_dur = float(ps.get("print_duration") or 0.0)
        prog_frac: float | None = None
        if raw_prog is not None:
            try:
                prog_frac = min(1.0, max(0.0, float(raw_prog)))
            except (TypeError, ValueError):
                prog_frac = None

        if self.state.state == "FINISH":
            self.state.progress = 100.0
            self.state.remaining_time = 0
        else:
            # Ưu tiên % trực tiếp từ Klipper (`display_status.progress` từ M73 P,
            # fallback `virtual_sdcard.progress`) để khớp đúng màn hình Snapmaker U1.
            if prog_frac is not None:
                self.state.progress = round(prog_frac * 100.0, 1)

            if self.state.state in ("RUNNING", "PAUSE"):
                if self._meta_estimated_time and self._meta_estimated_time > 0 and prog_frac is not None:
                    # Khớp M73 R trên màn hình U1: thời gian còn lại = estimated_time * (1 - progress)
                    rem_sec = max(0.0, self._meta_estimated_time * (1.0 - prog_frac))
                    self.state.remaining_time = int(round(rem_sec / 60.0))
                elif prog_frac is not None and 0.01 < prog_frac < 1.0 and print_dur > 5.0:
                    est_total = print_dur / prog_frac
                    rem_sec = max(0.0, est_total - print_dur)
                    self.state.remaining_time = int(round(rem_sec / 60.0))
                elif self._meta_estimated_time and self._meta_estimated_time > 0:
                    rem_sec = max(0.0, self._meta_estimated_time - print_dur)
                    self.state.remaining_time = int(round(rem_sec / 60.0))
                else:
                    self.state.remaining_time = 0
            else:
                self.state.remaining_time = 0

        active_ext = extruders[active_idx] if active_idx < len(extruders) else {}
        nozzle_temp = float(active_ext.get("temperature") or 0.0)
        nozzle_target = float(active_ext.get("target") or 0.0)
        bed_temp = float(bed.get("temperature") or 0.0)
        bed_target = float(bed.get("target") or 0.0)
        cavity_temp = float(cavity.get("temperature") or 0.0)
        drv_x_temp = drv_x.get("temperature")
        drv_y_temp = drv_y.get("temperature")

        self.state.temperatures = {
            "nozzle": nozzle_temp,
            "nozzle_target": nozzle_target,
            "nozzle_heating": nozzle_target > 0 and nozzle_temp < (nozzle_target - 2.0),
            "bed": bed_temp,
            "bed_target": bed_target,
            "chamber": cavity_temp,
        }

        part_pct = _fan_pct(fan_obj)
        self.state.cooling_fan_speed = part_pct

        color_data = led_obj.get("color_data") or []
        led_on = False
        if isinstance(color_data, list) and color_data and isinstance(color_data[0], list):
            led_on = any(float(c or 0.0) > 0.0 for c in color_data[0])
        self.state.chamber_light = led_on

        fd_info = fdetect.get("info") if isinstance(fdetect.get("info"), list) else []
        cfg_types = task_cfg.get("filament_type") or []
        cfg_vendors = task_cfg.get("filament_vendor") or []
        cfg_colors = task_cfg.get("filament_color_rgba") or []

        toolheads = []
        for idx, ext in enumerate(extruders):
            fd = fd_info[idx] if idx < len(fd_info) and isinstance(fd_info[idx], dict) else {}
            fd_main = str(fd.get("MAIN_TYPE") or "").strip()
            fd_vendor = str(fd.get("VENDOR") or "").strip()
            material = fd_main if fd_main and fd_main.upper() != "NONE" else (cfg_types[idx] if idx < len(cfg_types) else "")
            vendor = fd_vendor if fd_vendor and fd_vendor.upper() != "NONE" else (cfg_vendors[idx] if idx < len(cfg_vendors) else "")
            raw_rgba = cfg_colors[idx] if idx < len(cfg_colors) else ""
            pa_val = ext.get("pressure_advance")
            toolheads.append(
                {
                    "index": idx,
                    "label": f"T{idx + 1}",
                    "active": idx == active_idx,
                    "temp": round(float(ext.get("temperature") or 0.0), 1),
                    "target": round(float(ext.get("target") or 0.0), 1),
                    "pa": round(float(pa_val), 6) if pa_val is not None else None,
                    "material": str(material or ""),
                    "vendor": str(vendor or ""),
                    "color": _normalize_hex(raw_rgba),
                }
            )

        gpos = gmove.get("gcode_position") or [0.0, 0.0, 0.0]
        pos_xyz = [round(float(gpos[i] or 0.0), 1) for i in range(min(3, len(gpos)))]
        while len(pos_xyz) < 3:
            pos_xyz.append(0.0)

        eo_objs = [o.get("name") for o in (eo.get("objects") or []) if isinstance(o, dict) and o.get("name")]
        eo_excl = list(eo.get("excluded_objects") or [])

        self.state.raw_data = {
            **(self.state.raw_data or {}),
            "moonraker": {
                "active_extruder": active_idx,
                "toolheads": toolheads,
                "cavity_temp": round(cavity_temp, 1) if cavity else None,
                "driver_x_temp": round(float(drv_x_temp), 1) if drv_x_temp is not None else None,
                "driver_y_temp": round(float(drv_y_temp), 1) if drv_y_temp is not None else None,
                "speed_percent": int(round(float(gmove.get("speed_factor") or 1.0) * 100)),
                "flow_percent": int(round(float(gmove.get("extrude_factor") or 1.0) * 100)),
                "fan_percent": part_pct,
                "fans": {
                    "part": part_pct,
                    "cavity": _fan_pct(cav_fan),
                    "exhaust": _fan_pct(exh_fan),
                    "circulation": _fan_pct(cir_fan),
                },
                "led_on": led_on,
                "position": pos_xyz,
                "exclude_object": {
                    "objects": eo_objs,
                    "excluded_objects": eo_excl,
                    "current_object": eo.get("current_object"),
                },
                "screen_url": f"http://{self.ip_address}/screen/",
            },
        }
        self._emit(force=force_emit)

    @staticmethod
    def _pick_best_thumbnail_path(filename: str, thumbnails: list | None) -> str | None:
        if not isinstance(thumbnails, list) or not thumbnails:
            return None
        candidates: list[tuple[int, int, str]] = []
        for item in thumbnails:
            if not isinstance(item, dict):
                continue
            rel = str(item.get("relative_path") or "").strip().lstrip("/")
            if not rel:
                continue
            w = int(item.get("width") or 0)
            h = int(item.get("height") or 0)
            sz = int(item.get("size") or 0)
            candidates.append((w * h, sz, rel))
        if not candidates:
            return None
        candidates.sort(key=lambda t: (t[0], t[1]), reverse=True)
        best_rel = candidates[0][2]
        parent = str(PurePosixPath(filename).parent)
        if parent and parent != "." and not best_rel.startswith(f"{parent}/"):
            return f"{parent}/{best_rel}"
        return best_rel

    async def _fetch_file_metadata(self, filename: str) -> None:
        try:
            session = await self._ensure_session()
            encoded = quote(filename, safe="/")
            async with session.get(
                f"{self.base_url}/server/files/metadata?filename={encoded}",
                headers=self._headers(),
            ) as resp:
                if resp.status != 200:
                    return
                data = await resp.json()
                result = data.get("result") or {}
                if self._meta_filename != filename:
                    return
                thumb_path = self._pick_best_thumbnail_path(filename, result.get("thumbnails"))
                if thumb_path:
                    self._meta_thumbnail_path = thumb_path
                est = result.get("estimated_time")
                if est is not None:
                    est_f = float(est)
                    if est_f > 0:
                        self._meta_estimated_time = est_f
                        self._apply_status_objects({}, force_emit=True)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("Moonraker metadata fetch failed for %s: %s", filename, exc)

    async def get_thumbnail_bytes(self, filename: str) -> tuple[bytes, str] | None:
        """Fetch the largest Moonraker G-code thumbnail image for ``filename``."""
        try:
            session = await self._ensure_session()
            thumb_rel = self._meta_thumbnail_path if filename == self._meta_filename else None
            if not thumb_rel:
                encoded = quote(filename, safe="/")
                async with session.get(
                    f"{self.base_url}/server/files/metadata?filename={encoded}",
                    headers=self._headers(),
                ) as meta_resp:
                    if meta_resp.status != 200:
                        return None
                    meta_data = await meta_resp.json()
                    result = meta_data.get("result") or {}
                    thumb_rel = self._pick_best_thumbnail_path(filename, result.get("thumbnails"))
                    if thumb_rel and filename == self._meta_filename:
                        self._meta_thumbnail_path = thumb_rel
            if not thumb_rel:
                return None

            encoded_thumb = quote(thumb_rel, safe="/")
            async with session.get(
                f"{self.base_url}/server/files/gcodes/{encoded_thumb}",
                headers=self._headers(),
            ) as img_resp:
                if img_resp.status != 200:
                    return None
                raw = await img_resp.read()
                if not raw:
                    return None
                ctype = (img_resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                if not ctype.startswith("image/"):
                    if raw.startswith(b"\xff\xd8"):
                        ctype = "image/jpeg"
                    elif raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
                        ctype = "image/webp"
                    else:
                        ctype = "image/png"
                return raw, ctype
        except Exception as exc:
            logger.debug("Moonraker thumbnail fetch failed for %s: %s", filename, exc)
            return None

    async def _query_initial_status(self, session: aiohttp.ClientSession) -> None:
        url = f"{self.base_url}/printer/objects/query?{_QUERY_QS}"
        async with session.get(url, headers=self._headers()) as resp:
            if resp.status == 200:
                payload = await resp.json()
                status = (payload.get("result") or {}).get("status") or {}
                self._apply_status_objects(status, force_emit=True)

    async def _ws_connect_url(self, session: aiohttp.ClientSession) -> str:
        if not self._api_key:
            return self.ws_url
        try:
            async with session.get(f"{self.base_url}/access/oneshot_token", headers=self._headers()) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    tok = data.get("result")
                    if isinstance(tok, str) and tok:
                        return f"{self.ws_url}?token={quote(tok, safe='')}"
        except Exception:
            pass
        return self.ws_url

    async def _run_loop(self) -> None:
        backoff = 2.0
        while self._running:
            try:
                session = await self._ensure_session()
                await self._query_initial_status(session)
                connect_url = await self._ws_connect_url(session)
                async with session.ws_connect(
                    connect_url,
                    headers=self._headers(),
                    heartbeat=20.0,
                ) as ws:
                    self.state.connected = True
                    backoff = 2.0
                    self._emit(force=True)

                    await ws.send_json(
                        {
                            "jsonrpc": "2.0",
                            "method": "printer.objects.subscribe",
                            "params": {"objects": _SUBSCRIBE_OBJECTS},
                            "id": 1,
                        }
                    )

                    async for msg in ws:
                        if not self._running:
                            break
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            try:
                                data = json.loads(msg.data)
                            except json.JSONDecodeError:
                                continue
                            if data.get("id") == 1 and "result" in data:
                                status = (data["result"] or {}).get("status") or {}
                                if status:
                                    self._apply_status_objects(status, force_emit=True)
                            elif data.get("method") == "notify_status_update":
                                params = data.get("params") or []
                                if params and isinstance(params[0], dict):
                                    self._apply_status_objects(params[0])
                        elif msg.type in (aiohttp.WSMsgType.ERROR, aiohttp.WSMsgType.CLOSED):
                            break
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.debug("Moonraker WS (%s:%s) disconnected: %s", self.ip_address, self.port, exc)

            if self.state.connected:
                self.state.connected = False
                self._emit(force=True)

            if self._running:
                await asyncio.sleep(backoff)
                backoff = min(30.0, backoff * 2.0)

    async def test_connection(self) -> dict:
        session = await self._ensure_session()
        async with session.get(f"{self.base_url}/server/info", headers=self._headers()) as resp:
            if resp.status == 401:
                raise PermissionError("Moonraker rejected API key (HTTP 401)")
            if resp.status != 200:
                raise ConnectionError(f"Moonraker returned HTTP {resp.status}")
            info = await resp.json()
        return info.get("result") or info

    async def upload_gcode(self, file_path: Path, filename: str, start_print: bool = True) -> dict:
        session = await self._ensure_session()
        form = aiohttp.FormData()
        form.add_field("root", "gcodes")
        form.add_field("print", "true" if start_print else "false")
        with open(file_path, "rb") as f:
            form.add_field("file", f, filename=filename, content_type="application/octet-stream")
            timeout = aiohttp.ClientTimeout(total=300, connect=10)
            async with session.post(
                f"{self.base_url}/server/files/upload",
                data=form,
                headers=self._headers(),
                timeout=timeout,
            ) as resp:
                body_text = await resp.text()
                if resp.status not in (200, 201):
                    raise RuntimeError(f"Moonraker upload failed (HTTP {resp.status}): {body_text[:200]}")
                try:
                    return json.loads(body_text)
                except json.JSONDecodeError:
                    return {"status": "ok"}

    async def delete_gcode(self, filename: str) -> None:
        session = await self._ensure_session()
        encoded = quote(filename, safe="")
        async with session.delete(f"{self.base_url}/server/files/gcodes/{encoded}", headers=self._headers()) as resp:
            if resp.status not in (200, 204, 404):
                raise RuntimeError(f"Moonraker delete failed (HTTP {resp.status})")

    async def pause_print(self) -> bool:
        session = await self._ensure_session()
        async with session.post(f"{self.base_url}/printer/print/pause", headers=self._headers()) as resp:
            return resp.status == 200

    async def resume_print(self) -> bool:
        session = await self._ensure_session()
        async with session.post(f"{self.base_url}/printer/print/resume", headers=self._headers()) as resp:
            return resp.status == 200

    async def stop_print(self) -> bool:
        session = await self._ensure_session()
        async with session.post(f"{self.base_url}/printer/print/cancel", headers=self._headers()) as resp:
            return resp.status == 200

    async def run_gcode(self, script: str) -> tuple[bool, str | None]:
        """Run a Klipper G-code script; logs command name only (never API key)."""
        cmd_name = script.strip().splitlines()[0][:64] if script.strip() else ""
        logger.info("Moonraker G-code (%s:%s): %s", self.ip_address, self.port, cmd_name)
        session = await self._ensure_session()
        async with session.post(
            f"{self.base_url}/printer/gcode/script",
            json={"script": script},
            headers=self._headers(),
        ) as resp:
            if resp.status == 200:
                return True, None
            body = await resp.text()
            try:
                err_json = json.loads(body)
                msg = (err_json.get("error") or {}).get("message") or body[:200]
            except Exception:
                msg = body[:200] or f"HTTP {resp.status}"
            return False, msg

    async def set_heater_temp(self, heater: str, target: int) -> tuple[bool, str | None]:
        t = max(0, min(320, int(target)))
        return await self.run_gcode(f"SET_HEATER_TEMPERATURE HEATER={heater} TARGET={t}")

    async def turn_off_heaters(self) -> tuple[bool, str | None]:
        return await self.run_gcode("TURN_OFF_HEATERS")

    async def set_led(self, on: bool) -> tuple[bool, str | None]:
        return await self.run_gcode(f"SET_LED LED=cavity_led RED=0 GREEN=0 BLUE=0 WHITE={1 if on else 0} SYNC=0")

    async def set_speed(self, percent: int) -> tuple[bool, str | None]:
        pct = max(1, min(300, int(percent)))
        return await self.run_gcode(f"M220 S{pct}")

    async def set_flow(self, percent: int) -> tuple[bool, str | None]:
        pct = max(10, min(200, int(percent)))
        return await self.run_gcode(f"M221 S{pct}")

    async def set_fan(self, percent: int) -> tuple[bool, str | None]:
        pct = max(0, min(100, int(percent)))
        pwm = int(round((pct / 100.0) * 255))
        return await self.run_gcode(f"M106 S{pwm}")

    async def set_generic_fan(self, fan: str, percent: int) -> tuple[bool, str | None]:
        if fan not in ("cavity_fan", "exhaust_fan", "circulation_fan"):
            return False, f"Unknown fan: {fan}"
        pct = max(0, min(100, int(percent)))
        spd = round(pct / 100.0, 2)
        return await self.run_gcode(f"SET_FAN_SPEED FAN={fan} SPEED={spd}")

    async def switch_tool(self, index: int) -> tuple[bool, str | None]:
        idx = max(0, min(3, int(index)))
        return await self.run_gcode(f"T{idx} A0")

    async def jog(self, axis: str, delta: float) -> tuple[bool, str | None]:
        ax = axis.upper()
        if ax not in ("X", "Y", "Z"):
            return False, f"Invalid axis: {axis}"
        feed = 600 if ax == "Z" else 3000
        return await self.run_gcode(
            f"SAVE_GCODE_STATE NAME=_bambuddy_jog\nG91\nG1 {ax}{delta} F{feed}\nRESTORE_GCODE_STATE NAME=_bambuddy_jog"
        )

    async def home(self, axes: str = "") -> tuple[bool, str | None]:
        ax = axes.strip().upper()
        if ax and ax not in ("X Y", "Z", "X", "Y"):
            return False, f"Invalid home axes: {axes}"
        return await self.run_gcode(f"G28 {ax}".strip())

    async def motors_off(self) -> tuple[bool, str | None]:
        return await self.run_gcode("M84")

    async def extrude(self, delta: float) -> tuple[bool, str | None]:
        return await self.run_gcode(
            f"SAVE_GCODE_STATE NAME=_bambuddy_extrude\nM83\nG1 E{delta} F300\nRESTORE_GCODE_STATE NAME=_bambuddy_extrude"
        )

    async def feed_lane(self, index: int) -> tuple[bool, str | None]:
        idx = max(0, min(3, int(index)))
        return await self.run_gcode(f"AUTO_FEEDING EXTRUDER={idx}")

    async def unload_lane(self, index: int) -> tuple[bool, str | None]:
        idx = max(0, min(3, int(index)))
        return await self.run_gcode(f"TOOL_UNLOAD TOOL={idx}")

    async def set_pa(self, index: int, advance: float) -> tuple[bool, str | None]:
        idx = max(0, min(3, int(index)))
        ext = "extruder" if idx == 0 else f"extruder{idx}"
        return await self.run_gcode(f"SET_PRESSURE_ADVANCE EXTRUDER={ext} ADVANCE={float(advance):.6f}")

    async def set_filament_meta(
        self, index: int, color: str | None = None, material: str | None = None, vendor: str | None = None
    ) -> tuple[bool, str | None]:
        idx = max(0, min(3, int(index)))
        lane = f"E{idx}"
        cmds = []
        if color:
            c = color.strip().lstrip("#").upper()
            if len(c) == 6:
                c = f"{c}FF"
            cmds.append(f"SET_COLOR LANE={lane} COLOR={c}")
        if material:
            cmds.append(f"SET_MATERIAL LANE={lane} MATERIAL={material.strip()}")
        if vendor:
            cmds.append(f"SET_VENDOR LANE={lane} VENDOR={vendor.strip()}")
        if not cmds:
            return False, "No filament metadata provided"
        return await self.run_gcode("\n".join(cmds))

    async def exclude_object(self, name: str) -> tuple[bool, str | None]:
        safe_name = name.replace('"', "").strip()
        return await self.run_gcode(f'EXCLUDE_OBJECT NAME="{safe_name}"')

    async def emergency_stop(self) -> tuple[bool, str | None]:
        return await self.run_gcode("M112")

    async def list_macros(self) -> list[str]:
        session = await self._ensure_session()
        async with session.get(f"{self.base_url}/printer/objects/list", headers=self._headers()) as resp:
            if resp.status != 200:
                return []
            data = await resp.json()
            objs = (data.get("result") or {}).get("objects") or []
        macros = []
        for obj in objs:
            if isinstance(obj, str) and obj.startswith("gcode_macro "):
                name = obj[len("gcode_macro ") :].strip()
                upper = name.upper()
                if not name.startswith("_") and not upper.startswith("INNER_"):
                    macros.append(name)
        return sorted(macros)

    async def fetch_screen_snapshot(self, if_none_match: str | None = None) -> tuple[int, bytes, str | None]:
        """Proxy GET /screen/snapshot with X-Api-Key and ETag/If-None-Match support."""
        session = await self._ensure_session()
        headers = self._headers()
        if if_none_match:
            headers["If-None-Match"] = if_none_match
        screen_url = (
            f"http://{self.ip_address}/screen/snapshot"
            if self.port == 7125
            else f"{self.base_url}/screen/snapshot"
        )
        async with session.get(screen_url, headers=headers) as resp:
            etag = resp.headers.get("ETag")
            if resp.status == 304:
                return 304, b"", etag
            if resp.status != 200:
                raise RuntimeError(f"Screen snapshot failed (HTTP {resp.status})")
            return 200, await resp.read(), etag

    async def send_screen_touch(self, a: str, x: int, y: int) -> int:
        """Proxy POST /screen/touch?a=down|move|up&x=&y= with X-Api-Key."""
        session = await self._ensure_session()
        touch_url = (
            f"http://{self.ip_address}/screen/touch"
            if self.port == 7125
            else f"{self.base_url}/screen/touch"
        )
        async with session.post(
            touch_url,
            params={"a": a, "x": int(x), "y": int(y)},
            headers=self._headers(),
        ) as resp:
            return resp.status

    async def _resolve_snapshot_url(self) -> str:
        now = time.monotonic()
        if self._cached_snapshot_path and (now - self._cached_snapshot_ts) < 60.0:
            return self._cached_snapshot_path

        snapshot_path = "/webcam/snapshot.jpg"
        try:
            session = await self._ensure_session()
            async with session.get(f"{self.base_url}/server/webcams/list", headers=self._headers()) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    webcams = (data.get("result") or {}).get("webcams") or []
                    for cam in webcams:
                        name = str(cam.get("name") or "").lower()
                        stream = str(cam.get("stream_url") or "").lower()
                        snap = str(cam.get("snapshot_url") or "")
                        if name == "gui" or "/screen" in stream:
                            continue
                        if snap:
                            snapshot_path = snap
                            break
        except Exception:
            pass

        if snapshot_path.startswith(("http://", "https://")):
            resolved = snapshot_path
        elif snapshot_path.startswith("/webcam/") and self.port == 7125:
            resolved = f"http://{self.ip_address}{snapshot_path}"
        else:
            path = snapshot_path if snapshot_path.startswith("/") else f"/{snapshot_path}"
            resolved = f"{self.base_url}{path}"

        self._cached_snapshot_path = resolved
        self._cached_snapshot_ts = now
        return resolved

    async def fetch_snapshot(self) -> bytes:
        session = await self._ensure_session()
        url = await self._resolve_snapshot_url()
        async with session.get(url, headers=self._headers()) as resp:
            if resp.status != 200:
                raise RuntimeError(f"Snapshot fetch failed (HTTP {resp.status})")
            return await resp.read()

    async def resolve_stream_url(self) -> str:
        now = time.monotonic()
        if self._cached_stream_path and (now - self._cached_stream_ts) < 60.0:
            return self._cached_stream_path

        stream_path = "/webcam/stream.mjpg"
        try:
            session = await self._ensure_session()
            async with session.get(f"{self.base_url}/server/webcams/list", headers=self._headers()) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    webcams = (data.get("result") or {}).get("webcams") or []
                    for cam in webcams:
                        name = str(cam.get("name") or "").lower()
                        stream = str(cam.get("stream_url") or "")
                        if name == "gui" or "/screen" in stream.lower() or "webrtc" in stream.lower():
                            continue
                        if stream and (".mjpg" in stream.lower() or "action=stream" in stream.lower()):
                            stream_path = stream
                            break
        except Exception:
            pass

        if stream_path.startswith(("http://", "https://")):
            resolved = stream_path
        elif stream_path.startswith("/webcam/") and self.port == 7125:
            resolved = f"http://{self.ip_address}{stream_path}"
        else:
            path = stream_path if stream_path.startswith("/") else f"/{stream_path}"
            resolved = f"{self.base_url}{path}"

        self._cached_stream_path = resolved
        self._cached_stream_ts = now
        return resolved

    async def iter_mjpeg_frames(self, stop_event: asyncio.Event | None = None):
        """Stream JPEG frames directly from Moonraker/ustreamer MJPEG endpoint."""
        session = await self._ensure_session()
        url = await self.resolve_stream_url()
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=10, sock_read=15)
        async with session.get(url, headers=self._headers(), timeout=timeout) as resp:
            if resp.status != 200:
                raise RuntimeError(f"MJPEG stream failed (HTTP {resp.status})")
            buf = bytearray()
            async for chunk in resp.content.iter_chunked(16384):
                if stop_event is not None and stop_event.is_set():
                    break
                if not chunk:
                    continue
                buf.extend(chunk)
                while True:
                    soi = buf.find(b"\xff\xd8")
                    if soi < 0:
                        if len(buf) > 4096:
                            del buf[:-2]
                        break
                    if soi > 0:
                        del buf[:soi]
                    eoi = buf.find(b"\xff\xd9", 2)
                    if eoi < 0:
                        if len(buf) > 4 * 1024 * 1024:
                            buf.clear()
                        break
                    frame = bytes(buf[: eoi + 2])
                    del buf[: eoi + 2]
                    yield frame
