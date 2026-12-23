"""Start with Windows: a copy of the PS5 Remote shortcut in this user's Startup folder."""
from __future__ import annotations

import os
import shutil
from pathlib import Path

NAME = "PS5 Remote.lnk"


def _programs() -> Path:
    return Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs"


def enabled() -> bool | None:
    """None when setup has not made the shortcut, so there is nothing to start."""
    if not os.environ.get("APPDATA") or not (_programs() / NAME).exists():
        return None
    return (_programs() / "Startup" / NAME).exists()


def turn(on: bool) -> None:
    target = _programs() / "Startup" / NAME
    if on:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(_programs() / NAME, target)
    else:
        target.unlink(missing_ok=True)
