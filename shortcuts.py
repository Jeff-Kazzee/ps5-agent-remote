"""One-click moves saved for each game: ~/.ps5-remote/shortcuts.json.

An agent works out a move once, such as holding L1 and pushing the right stick to
pick a weapon. After that the player runs it with one click, with no agent involved.
"""
from __future__ import annotations

import json
import logging
import math

from store import HOME

FILE = HOME / "shortcuts.json"
ANY_GAME = ("any", "Any game, because this PS5 does not say which one is running")
MAX_PER_GAME = 12
MAX_NAME = 24
MAX_STEP_MS = 10000
MAX_TOTAL_MS = 30000
VALID_BUTTONS = {
    "UP", "DOWN", "LEFT", "RIGHT", "L1", "R1", "L2", "R2", "CROSS", "CIRCLE",
    "SQUARE", "TRIANGLE", "OPTIONS", "SHARE", "PS", "L3", "R3", "TOUCHPAD",
}

log = logging.getLogger("ps5remote")


def _stick(value) -> list[float]:
    try:
        x, y = (float(v) for v in value or (0, 0))
    except (TypeError, ValueError):
        raise ValueError("A stick must be two numbers, [x, y].") from None
    if not math.isfinite(x) or not math.isfinite(y):
        raise ValueError("A stick must be two numbers, [x, y].")
    return [max(-1.0, min(1.0, x)), max(-1.0, min(1.0, y))]


def check_steps(steps) -> list[dict]:
    """Timed controller states in one tidy form. Raises ValueError if they cannot be played."""
    if not isinstance(steps, list) or not steps:
        raise ValueError("steps must be a non-empty list")
    out = []
    for step in steps:
        hold = step.get("hold") or [] if isinstance(step, dict) else None
        if not isinstance(hold, list):
            raise ValueError("Each step must be an object, and its hold a list of buttons.")
        held = [str(button).upper() for button in hold]
        bad = sorted(set(held) - VALID_BUTTONS)
        if bad:
            raise ValueError(f"Unknown buttons {bad}. Valid: {sorted(VALID_BUTTONS)}")
        try:
            ms = max(0, int(step.get("ms", 100)))
        except (TypeError, ValueError, OverflowError):
            raise ValueError("ms must be a number.") from None
        if ms > MAX_STEP_MS:
            raise ValueError(f"A step is {ms} ms; the limit is {MAX_STEP_MS}. Repeat the step to hold longer.")
        out.append({"hold": held, "left": _stick(step.get("left")), "right": _stick(step.get("right")), "ms": ms})
    total = sum(step["ms"] for step in out)
    if total > MAX_TOTAL_MS:
        raise ValueError(f"Sequence is {total} ms; the limit is {MAX_TOTAL_MS}.")
    return out


class Shortcuts:
    def __init__(self):
        self.games: dict[str, dict] = {}
        self.broken = False
        try:
            games = json.loads(FILE.read_text(encoding="utf-8"))
            if not isinstance(games, dict):
                raise ValueError("not a list of games")
            for title_id, entry in games.items():
                if not isinstance(entry, dict) or not isinstance(entry.get("shortcuts"), dict):
                    raise ValueError(f"{title_id} has no list of shortcuts")
                for steps in entry["shortcuts"].values():
                    check_steps(steps)
            self.games = games
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as err:
            self.broken = True  # Never write over a file that might still be repaired.
            log.warning("Cannot read %s: %s", FILE, err)

    def of(self, title_id: str) -> dict[str, list[dict]]:
        return self.games.get(title_id, {}).get("shortcuts", {})

    def save(self, title_id: str, game: str, name: str, steps: list) -> None:
        """Add or replace one shortcut. No steps removes it."""
        name = " ".join(str(name).split())
        if not title_id:
            raise ValueError("No game is running. Open the game first, because each shortcut belongs to one game.")
        if self.broken:
            raise ValueError(f"The saved shortcuts could not be read. Repair or remove {FILE}, then restart the remote.")
        if not 0 < len(name) <= MAX_NAME:
            raise ValueError(f"The name must have 1 to {MAX_NAME} characters.")
        saved = dict(self.of(title_id))
        if steps == []:
            if saved.pop(name, None) is None:
                raise ValueError(f"There is no shortcut named {name!r} for this game.")
        else:
            saved[name] = check_steps(steps)
            if len(saved) > MAX_PER_GAME:
                raise ValueError(f"This game already has {MAX_PER_GAME} shortcuts. Remove one first.")
        games = {**self.games, title_id: {"game": game, "shortcuts": saved}}
        HOME.mkdir(parents=True, exist_ok=True)
        tmp = FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(games, indent=2), encoding="utf-8")
        tmp.replace(FILE)
        self.games = games
