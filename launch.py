"""What the PS5 Remote shortcut runs: start the server if it is stopped, then open the page.

It runs under pythonw, so there is no window. A failure shows a Windows message
box, which a screen reader reads out. It never sends anything to the PS5.
"""
from __future__ import annotations

import ctypes
import http.client
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

from config import PORT, ROOT

URL = f"http://127.0.0.1:{PORT}"
LOG = ROOT / "server.log"
START_TIMEOUT_S = 60  # The first start on a slow PC can take a while.
_local = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class OldVersion(Exception):
    """A version from before guided setup is running. It cannot be asked to stop."""


def _get(path: str, post: bool = False) -> dict:
    try:
        with _local.open(URL + path, data=b"" if post else None, timeout=3) as reply:
            data = json.load(reply)
    except (OSError, ValueError, http.client.HTTPException):
        return {}
    return data if isinstance(data, dict) else {}


def _missing(path: str) -> bool:
    """Whether a server answers that it has no such page. No answer is not the same."""
    try:
        with _local.open(URL + path, timeout=3):
            return False
    except urllib.error.HTTPError as err:
        with err:
            return err.code == 404
    except (OSError, http.client.HTTPException):
        return False


def running_page() -> str | None:
    """The page to open on a server that is already running, or None."""
    info = _get("/api/setup")
    if info.get("app") == "ps5-agent-remote":
        if Path(info["folder"]) == ROOT:
            return "/setup"
        # Another copy, such as the one before an update. Only one can use the PS5, so this one replaces it.
        _get("/api/setup/quit", post=True)
        return None
    # Our own server may have started between the two questions, so ask about the first page again.
    if "reachable" in _get("/api/state") and _missing("/api/setup"):
        raise OldVersion
    return None


def start_server() -> subprocess.Popen:
    mode = "ab" if LOG.exists() and LOG.stat().st_size < 1_000_000 else "wb"
    with open(LOG, mode) as log:
        return subprocess.Popen(
            [sys.executable, str(ROOT / "server.py")], cwd=ROOT,
            stdin=subprocess.DEVNULL, stdout=log, stderr=log,
            env={**os.environ, "PYTHONUTF8": "1", "PYTHONUNBUFFERED": "1"},
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def ensure_running() -> str | None:
    page = running_page()
    if page:
        return page
    deadline = time.monotonic() + START_TIMEOUT_S
    while (info := _get("/api/setup")) and time.monotonic() < deadline:
        if Path(info.get("folder", "")) == ROOT:
            return "/setup"  # Another quick click started it just now.
        time.sleep(0.3)  # The other copy is still closing.
    server = start_server()
    while time.monotonic() < deadline:
        # Look at the exit first. After two quick clicks the second server stops
        # because the first has the port, and the page is there all the same.
        stopped = server.poll() is not None
        page = running_page()
        if page or stopped:
            return page
        time.sleep(0.3)
    server.terminate()
    return None


def tell(text: str) -> None:
    if sys.platform == "win32":
        ctypes.windll.user32.MessageBoxW(None, text, "PS5 Remote", 0x10 | 0x10000)  # Error icon, in front.
    else:
        print(text, file=sys.stderr)


def main() -> int:
    try:
        page = ensure_running()
    except OldVersion:
        tell("An older PS5 Remote is still running.\n\n"
             "Close its window, or restart the PC. Then open PS5 Remote again.")
        return 1
    except OSError as err:
        page = None
        try:
            with open(LOG, "a", encoding="utf-8") as log:
                log.write(f"Could not start: {err}\n")
        except OSError:
            pass  # The log itself may be what Windows blocks. Still show the message below.
    if not page:
        tell("PS5 Remote could not start.\n\n"
             "Restart the PC and try again. If it still fails, run \"Set up PS5 Remote\" again in this folder:\n"
             f"{ROOT}\n\nThe reason is at the end of server.log in that folder.")
        return 1
    settings = "?settings" if page == "/setup" and "--settings" in sys.argv else ""
    webbrowser.open(URL + page + settings)
    return 0


if __name__ == "__main__":
    sys.exit(main())
