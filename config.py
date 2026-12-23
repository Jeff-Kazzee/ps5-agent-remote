"""Settings shared by the server and the desktop shortcut. Standard library only, so the shortcut starts fast."""
from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).parent


def _load_env_local() -> None:
    """Read KEY=value lines from .env.local unless already in the environment."""
    path = ROOT / ".env.local"
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"'))


_load_env_local()
try:
    PORT = int(os.environ.get("REMOTE_PORT", ""))
except ValueError:  # Not set, or left empty in .env.local.
    PORT = 8765
