"""Windows protocol handler for snapmakerorca://open?file=<URL>."""

import os
import re
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path

SNAPMAKER_ORCA_EXE = Path(r"C:\Program Files\Snapmaker_Orca_U1\snapmaker-orca.exe")


def _safe_filename(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    name = Path(urllib.parse.unquote(parsed.path)).name or "model.3mf"
    name = re.sub(r'[<>:"/\\|?*]', "_", name)
    return name


def main() -> int:
    if len(sys.argv) < 2:
        return 1
    raw_uri = sys.argv[1]
    parsed_uri = urllib.parse.urlparse(raw_uri)
    qs = urllib.parse.parse_qs(parsed_uri.query)
    file_url = (qs.get("file") or [""])[0]
    if not file_url:
        return 1
    file_url = urllib.parse.unquote(file_url)

    out_dir = Path(tempfile.gettempdir()) / "bambuddy_slicer"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / _safe_filename(file_url)

    urllib.request.urlretrieve(file_url, out_path)
    if SNAPMAKER_ORCA_EXE.exists():
        subprocess.Popen([str(SNAPMAKER_ORCA_EXE), str(out_path)], close_fds=True)
    else:
        os.startfile(str(out_path))  # type: ignore[attr-defined]
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
