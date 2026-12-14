"""Stage 2 verification against real U1 G-code files and a local Moonraker mock server."""

import asyncio
import hashlib
import os
import sys
import tempfile
import types
from pathlib import Path

from aiohttp import web

if sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

# Allow running on Windows host without paho-mqtt installed (only PrinterState dataclass is needed)
try:
    import paho.mqtt.client  # noqa: F401
except ModuleNotFoundError:
    paho_mod = types.ModuleType("paho")
    mqtt_mod = types.ModuleType("paho.mqtt")
    client_mod = types.ModuleType("paho.mqtt.client")
    client_mod.Client = object
    client_mod.CallbackAPIVersion = types.SimpleNamespace(VERSION2=2)
    sys.modules["paho"] = paho_mod
    sys.modules["paho.mqtt"] = mqtt_mod
    sys.modules["paho.mqtt.client"] = client_mod

from backend.app.services.gcode_parser import (  # noqa: E402
    extract_gcode_thumbnail,
    is_valid_klipper_gcode,
    parse_gcode_metadata,
)
from backend.app.services.moonraker_client import MoonrakerClient  # noqa: E402
from backend.app.utils.printer_models import is_gcode_compatible  # noqa: E402


def test_gcode_parser() -> None:
    gcode_dir = Path(os.environ.get("U1_TEST_GCODE_DIR", Path.home() / "Documents" / "gcode"))
    u1_a = gcode_dir / "1_a_dome_40mm_ZAA.gcode"
    u1_b = gcode_dir / "Final_Respooler+Updated-U1_PLA_47m14s.gcode"
    bad = gcode_dir / "a1_manual_bed_screws_adjust_assist.gcode"
    if not (u1_a.exists() and u1_b.exists() and bad.exists()):
        print("[SKIP] test_gcode_parser: sample G-code files not found (set U1_TEST_GCODE_DIR to enable)")
        return

    assert is_valid_klipper_gcode(u1_a), "1_a_dome_40mm_ZAA.gcode should be valid Klipper/U1 gcode"
    assert is_valid_klipper_gcode(u1_b), "Final_Respooler+Updated-U1_PLA_47m14s.gcode should be valid"
    assert not is_valid_klipper_gcode(bad), "a1_manual_bed_screws_adjust_assist.gcode must be rejected"

    meta_a = parse_gcode_metadata(u1_a)
    assert meta_a["printer_model"] == "Snapmaker U1", meta_a
    assert meta_a["sliced_for_model"] == "U1", meta_a
    assert meta_a["is_sliced"] is True, meta_a
    assert meta_a.get("total_layers", 0) > 0, meta_a

    meta_b = parse_gcode_metadata(u1_b)
    assert meta_b["printer_model"] == "Snapmaker U1", meta_b
    assert meta_b["sliced_for_model"] == "U1", meta_b
    thumb_b = extract_gcode_thumbnail(u1_b)
    assert thumb_b and thumb_b.startswith(b"\x89PNG"), "Expected PNG thumbnail from U1 gcode"

    assert is_gcode_compatible("Snapmaker U1", "U1") is True
    assert is_gcode_compatible("Snapmaker U1", "A1") is False
    assert is_gcode_compatible("Bambu Lab A1", "A1") is True
    assert is_gcode_compatible("Bambu Lab A1", "U1") is False
    print("[PASS] gcode_parser + is_gcode_compatible verified on real U1 files")


async def test_mock_moonraker() -> None:
    expected_key = "mock-api-key-0123456789"
    uploaded: dict[str, tuple[bytes, str]] = {}
    actions: list[str] = []

    def check_auth(req: web.Request) -> bool:
        return req.headers.get("X-Api-Key") == expected_key or req.query.get("token") == "oneshot-1"

    async def server_info(req: web.Request) -> web.Response:
        if not check_auth(req):
            return web.json_response({"error": "Unauthorized"}, status=401)
        return web.json_response({"result": {"klippy_state": "ready", "moonraker_version": "mock"}})

    async def oneshot_token(req: web.Request) -> web.Response:
        if not check_auth(req):
            return web.json_response({"error": "Unauthorized"}, status=401)
        return web.json_response({"result": "oneshot-1"})

    async def objects_query(req: web.Request) -> web.Response:
        if not check_auth(req):
            return web.json_response({"error": "Unauthorized"}, status=401)
        return web.json_response(
            {
                "result": {
                    "status": {
                        "print_stats": {"state": "standby", "filename": ""},
                        "display_status": {"progress": 0.0},
                        "extruder": {"temperature": 28.5, "target": 0.0},
                        "heater_bed": {"temperature": 26.0, "target": 0.0},
                    }
                }
            }
        )

    async def webcams_list(req: web.Request) -> web.Response:
        return web.json_response(
            {"result": {"webcams": [{"name": "case", "snapshot_url": "/webcam/snapshot.jpg"}]}}
        )

    async def snapshot_jpg(req: web.Request) -> web.Response:
        if not check_auth(req):
            return web.Response(status=401)
        return web.Response(body=b"\xff\xd8\xff\xe0MOCKJPEG", content_type="image/jpeg")

    async def files_upload(req: web.Request) -> web.Response:
        if not check_auth(req):
            return web.Response(status=401)
        reader = await req.multipart()
        file_bytes = b""
        filename = "unknown.gcode"
        print_flag = "false"
        while True:
            part = await reader.next()
            if part is None:
                break
            if part.name == "file":
                filename = part.filename or filename
                file_bytes = await part.read(decode=False)
            elif part.name == "print":
                print_flag = await part.text()
        uploaded[filename] = (file_bytes, print_flag)
        return web.json_response({"item": {"path": filename, "size": len(file_bytes)}}, status=201)

    async def delete_file(req: web.Request) -> web.Response:
        uploaded.pop(req.match_info["name"], None)
        return web.json_response({"result": "ok"})

    async def print_action(req: web.Request) -> web.Response:
        actions.append(req.match_info["act"])
        return web.json_response({"result": "ok"})

    gcodes_log: list[str] = []
    touch_log: list[tuple[str, str, str]] = []

    async def gcode_script(req: web.Request) -> web.Response:
        if not check_auth(req):
            return web.Response(status=401)
        data = await req.json()
        gcodes_log.append(str(data.get("script") or ""))
        return web.json_response({"result": "ok"})

    async def screen_snap(req: web.Request) -> web.Response:
        if not check_auth(req):
            return web.Response(status=401)
        if req.headers.get("If-None-Match") == '"mock-etag-1"':
            return web.Response(status=304, headers={"ETag": '"mock-etag-1"'})
        return web.Response(body=b"\x89PNG\r\n\x1a\nMOCKPNG", content_type="image/png", headers={"ETag": '"mock-etag-1"'})

    async def screen_touch(req: web.Request) -> web.Response:
        if not check_auth(req):
            return web.Response(status=401)
        touch_log.append((req.query.get("a", ""), req.query.get("x", ""), req.query.get("y", "")))
        return web.json_response({"result": "ok"})

    async def objects_list(req: web.Request) -> web.Response:
        return web.json_response({"result": {"objects": ["gcode_macro _HIDDEN", "gcode_macro INNER_TEST", "gcode_macro CLEAN_NOZZLE"]}})

    async def ws_handler(req: web.Request) -> web.WebSocketResponse:
        if not check_auth(req):
            return web.Response(status=401)
        ws = web.WebSocketResponse()
        await ws.prepare(req)
        async for msg in ws:
            if msg.type == web.WSMsgType.TEXT:
                data = msg.json()
                if data.get("method") == "printer.objects.subscribe":
                    await ws.send_json(
                        {
                            "jsonrpc": "2.0",
                            "id": data["id"],
                            "result": {
                                "status": {
                                    "print_stats": {"state": "standby", "filename": ""},
                                    "extruder": {"temperature": 29.0, "target": 0.0},
                                    "heater_bed": {"temperature": 27.0, "target": 0.0},
                                }
                            },
                        }
                    )
        return ws

    app = web.Application()
    app.router.add_get("/server/info", server_info)
    app.router.add_get("/access/oneshot_token", oneshot_token)
    app.router.add_get("/printer/objects/query", objects_query)
    app.router.add_get("/server/webcams/list", webcams_list)
    app.router.add_get("/webcam/snapshot.jpg", snapshot_jpg)
    app.router.add_post("/server/files/upload", files_upload)
    app.router.add_delete("/server/files/gcodes/{name}", delete_file)
    app.router.add_post("/printer/print/{act}", print_action)
    app.router.add_post("/printer/gcode/script", gcode_script)
    app.router.add_get("/printer/objects/list", objects_list)
    app.router.add_get("/screen/snapshot", screen_snap)
    app.router.add_post("/screen/touch", screen_touch)
    app.router.add_get("/websocket", ws_handler)

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 18098)
    await site.start()

    try:
        states = []
        client = MoonrakerClient(
            ip_address="127.0.0.1",
            port=18098,
            api_key=expected_key,
            on_state_change=lambda st: states.append((st.connected, st.state, dict(st.temperatures))),
        )
        try:
            info = await client.test_connection()
            assert info["klippy_state"] == "ready", info
            await client.start()
            for _ in range(25):
                if client.state.connected:
                    break
                await asyncio.sleep(0.1)
            assert client.state.connected, "MoonrakerClient failed to connect to mock WS"
            assert client.state.temperatures.get("nozzle") == 29.0

            snap = await client.fetch_snapshot()
            assert snap.startswith(b"\xff\xd8\xff"), "Expected JPEG snapshot"

            gcode_dir = Path(os.environ.get("U1_TEST_GCODE_DIR", Path.home() / "Documents" / "gcode"))
            u1_file = gcode_dir / "1_a_dome_40mm_ZAA.gcode"
            with tempfile.TemporaryDirectory() as tmpdir:
                if not u1_file.exists():
                    u1_file = Path(tmpdir) / "sample_u1.gcode"
                    u1_file.write_text(
                        "; printer_model = Snapmaker U1\n; gcode_flavor = klipper\nG28\n",
                        encoding="utf-8",
                    )
                orig_bytes = u1_file.read_bytes()
                orig_sha = hashlib.sha256(orig_bytes).hexdigest()

                await client.upload_gcode(u1_file, "mock_test.gcode", start_print=False)
                recv_bytes, recv_print = uploaded["mock_test.gcode"]
                recv_sha = hashlib.sha256(recv_bytes).hexdigest()
                assert recv_sha == orig_sha, f"SHA256 mismatch: {recv_sha} != {orig_sha}"
                assert recv_print == "false"

            await client.delete_gcode("mock_test.gcode")
            assert "mock_test.gcode" not in uploaded

            assert await client.pause_print()
            assert await client.resume_print()
            assert await client.stop_print()
            assert actions == ["pause", "resume", "cancel"], actions

            # Mục 7 G-code & Remote Screen proxy verification on mock
            assert (await client.set_heater_temp("extruder1", 230))[0]
            assert (await client.turn_off_heaters())[0]
            assert (await client.switch_tool(1))[0]
            assert (await client.extrude(10))[0]
            assert (await client.feed_lane(1))[0]
            assert (await client.unload_lane(1))[0]
            assert (await client.set_filament_meta(1, color="#39FF14", material="PETG", vendor="Generic"))[0]
            assert (await client.set_pa(1, 0.045))[0]
            assert (await client.jog("X", 10))[0]
            assert (await client.home("X Y"))[0]
            assert (await client.motors_off())[0]
            assert (await client.set_fan(50))[0]
            assert (await client.set_generic_fan("cavity_fan", 60))[0]
            assert (await client.set_led(True))[0]
            assert (await client.set_speed(110))[0]
            assert (await client.set_flow(98))[0]
            assert (await client.exclude_object("Part_1"))[0]
            assert (await client.emergency_stop())[0]
            assert await client.list_macros() == ["CLEAN_NOZZLE"]
            st1, png1, etag1 = await client.fetch_screen_snapshot()
            assert st1 == 200 and png1.startswith(b"\x89PNG") and etag1 == '"mock-etag-1"'
            st2, _, _ = await client.fetch_screen_snapshot(if_none_match=etag1)
            assert st2 == 304
            assert await client.send_screen_touch("down", 120, 80) == 200
            assert ("down", "120", "80") in touch_log
            assert "T1 A0" in gcodes_log
            assert "M112" in gcodes_log
            print(f"[PASS] MoonrakerClient WS + snapshot + raw upload (SHA256={orig_sha[:12]}...) + all Mục 7 G-code & screen proxy verified")
        finally:
            await client.stop()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    test_gcode_parser()
    asyncio.run(test_mock_moonraker())
