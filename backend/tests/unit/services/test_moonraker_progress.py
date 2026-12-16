"""Unit tests for MoonrakerClient U1 progress & remaining_time matching printer screen."""

import sys
import types
import unittest
from dataclasses import dataclass, field


def _ensure_stub_modules() -> None:
    if "aiohttp" not in sys.modules:
        aiohttp_mod = types.ModuleType("aiohttp")
        aiohttp_mod.ClientSession = object
        aiohttp_mod.ClientTimeout = object
        sys.modules["aiohttp"] = aiohttp_mod
    if "backend.app.services.bambu_mqtt" not in sys.modules:
        try:
            import paho.mqtt.client  # noqa: F401
        except ImportError:
            bambu_mod = types.ModuleType("backend.app.services.bambu_mqtt")

            @dataclass
            class PrinterState:
                connected: bool = False
                state: str = "IDLE"
                current_print: str | None = None
                subtask_name: str | None = None
                gcode_file: str | None = None
                progress: float = 0.0
                remaining_time: int = 0
                layer_num: int = 0
                total_layers: int = 0
                active_extruder: int = 0
                cooling_fan_speed: int = 0
                chamber_light: bool = False
                temperatures: dict = field(default_factory=dict)
                raw_data: dict = field(default_factory=dict)

            bambu_mod.PrinterState = PrinterState
            sys.modules["backend.app.services.bambu_mqtt"] = bambu_mod


_ensure_stub_modules()

from backend.app.services.moonraker_client import MoonrakerClient  # noqa: E402


class TestMoonrakerProgress(unittest.TestCase):
    def test_progress_matches_display_status_not_print_duration_ratio(self) -> None:
        client = MoonrakerClient("192.168.5.100", port=7125)
        client._meta_filename = "Ban 5_PETG_2h43m.gcode"
        client._meta_estimated_time = 163 * 60.0  # 2h43m = 9780s

        # Actual print took longer than slicer estimate: 160m elapsed, M73 is at 89%
        client._apply_status_objects(
            {
                "print_stats": {
                    "state": "printing",
                    "filename": "Ban 5_PETG_2h43m.gcode",
                    "print_duration": 160 * 60.0,
                    "info": {"current_layer": 15, "total_layer": 25},
                },
                "display_status": {"progress": 0.89},
                "virtual_sdcard": {"progress": 0.91},
            }
        )

        # Must match U1 screen (89%, Remaining 18m), NOT print_duration/estimated_time (98%, 3m)
        self.assertEqual(client.state.progress, 89.0)
        self.assertEqual(client.state.remaining_time, 18)

    def test_progress_does_not_freeze_at_99_9_when_overtime(self) -> None:
        client = MoonrakerClient("192.168.5.100", port=7125)
        client._meta_filename = "overtime.gcode"
        client._meta_estimated_time = 163 * 60.0

        client._apply_status_objects(
            {
                "print_stats": {
                    "state": "printing",
                    "filename": "overtime.gcode",
                    "print_duration": 175 * 60.0,  # > estimated_time
                },
                "display_status": {"progress": 0.92},
            }
        )

        self.assertEqual(client.state.progress, 92.0)
        self.assertEqual(client.state.remaining_time, 13)

    def test_finish_state_reports_100_and_zero_remaining(self) -> None:
        client = MoonrakerClient("192.168.5.100", port=7125)
        client._meta_filename = "done.gcode"
        client._meta_estimated_time = 3600.0

        client._apply_status_objects(
            {
                "print_stats": {"state": "complete", "filename": "done.gcode", "print_duration": 3700.0},
                "display_status": {"progress": 0.99},
            }
        )

        self.assertEqual(client.state.progress, 100.0)
        self.assertEqual(client.state.remaining_time, 0)

    def test_pick_best_thumbnail_path(self) -> None:
        thumbs = [
            {"width": 32, "height": 32, "size": 900, "relative_path": ".thumbs/Ban 5_PETG_2h43m-32x32.png"},
            {"width": 300, "height": 300, "size": 24000, "relative_path": ".thumbs/Ban 5_PETG_2h43m-300x300.png"},
        ]
        self.assertEqual(
            MoonrakerClient._pick_best_thumbnail_path("Ban 5_PETG_2h43m.gcode", thumbs),
            ".thumbs/Ban 5_PETG_2h43m-300x300.png",
        )
        self.assertEqual(
            MoonrakerClient._pick_best_thumbnail_path("folder/Ban 5_PETG_2h43m.gcode", thumbs),
            "folder/.thumbs/Ban 5_PETG_2h43m-300x300.png",
        )
        self.assertIsNone(MoonrakerClient._pick_best_thumbnail_path("Ban 5_PETG_2h43m.gcode", []))


if __name__ == "__main__":
    unittest.main()
