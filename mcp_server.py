"""MCP server that lets an agent see and drive the user's PS5.

Stdio transport. It is a thin client of the local remote server
(server.py, default http://127.0.0.1:8765), which owns the Remote Play
session, so the agent and the browser remote share one connection.
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import time
from typing import Literal

import requests
from pydantic import BaseModel, Field
from mcp.server.mcpserver import Image, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations

BASE = os.environ.get("PS5_REMOTE_URL", "http://127.0.0.1:8765")
HEADERS = {"X-Client": os.environ.get("PS5_REMOTE_CLIENT", "agent")}
if "PS5_REMOTE_HELPER_KEY" in os.environ:  # Set by helper.py for the character on the page.
    HEADERS["X-Helper-Key"] = os.environ["PS5_REMOTE_HELPER_KEY"]
SETTLE_S = 0.9
WAKE_S = 45

INSTRUCTIONS = """\
These tools see and drive the user's PS5 over Remote Play, and query their PlayStation Network account.

For an Assist Mode request use only ps5_assist. The player must start it. Never send fallback actions \
or use the general tools for this task. Stop on any uncertainty or after launch.

Work in small steps: look, act with one to four presses, look at the returned screenshot, repeat. The \
screen is the only ground truth for what is selected. Report what you see rather than assuming a press worked.

PS5 controls: D-pad moves focus. CROSS selects. CIRCLE goes back. OPTIONS opens the item menu. \
L1/R1 switch tabs. A short PS press opens the Control Center, which also shows the Downloads card. \
ps5_home jumps to the Home screen. On Home, the top row holds games and apps (Game Library is the last \
tile of the Games row, and apps such as YouTube and Spotify are in the Media tab). The magnifier at the \
top right is system search. Text entry: select a text field with CROSS so the PS5 keyboard opens, then \
use ps5_type.

If the status line says the picture is blocked, a video app is on screen: the PS5 hides protected \
content from Remote Play. Input still works.

Playing games: use ps5_play. It runs a timed list of controller states on the server clock (sticks, \
held buttons and triggers together, with exact durations) and returns frames captured during the run, \
so you see what happened while you acted, not only the end. Work in bursts of 1 to 4 seconds: look, \
plan a burst, play it, read the frames, adjust. Learn each game's controls from its on-screen hints or \
its Controls menu, then test one control at a time with a short ps5_play and frames. Use enhance=true \
for dark scenes and ps5_look zoom to read small HUD text such as health or ammo. Real time keeps \
running between your calls, so in action games pause (usually OPTIONS) before long thinking, and \
pause before handing back to the user.

Helping while the user plays: they are often in the middle of a game, and may not be able to use a \
controller. When they ask for a job, such as taking a weapon, getting through a menu or changing a game \
setting, do the whole job, leave the game as you found it, and say what changed. Put every move you are \
sure of into one ps5_play instead of one press per call. Some wheels and menus stay open only while a \
button is held. For those, first hold the button alone for about a second and read the frames to find the \
item. Then in one ps5_play hold the button for 600 ms, keep holding it and push the stick toward the item \
for 300 ms, and finish with an empty step so it lets go. "Controller busy" means the user is holding \
something: ask them to let go, and do not keep trying. If they press anything while you act, your input \
stops. That is their choice, so do not resume until they ask.

Shortcuts: you need seconds to look and think, so you cannot do a quick move for them in the middle of a \
fight. Prepare it instead. Once a move has worked with ps5_play, offer to save it with ps5_save_shortcut. It \
becomes a button on their page for that game, and one click runs it at full speed without you. A shortcut \
plays blind, so save only moves that work from ordinary play every time. Some PS5s do not report which \
game is running. Their shortcuts show in every game, so put the game in the name, such as "GTA rifle". Never save \
one that could buy or delete something, send a message, or confirm a dialog.

Use psn_library to check whether the user owns a game and psn_store_search for prices before navigating \
the console store.

Hard rules. Never complete a payment on your own: stop before any Confirm Purchase, Buy, Pre-order, Subscribe, \
or add-funds step and ask the user, stating the item and price. Do not change account settings, delete games or \
saves, or accept new terms without asking. Change a system setting only when they asked for that. Starting a download of something the user \
owns, or of a free game they asked for, is allowed.\
"""

mcp = MCPServer("ps5", instructions=INSTRUCTIONS)


def _hints(*, read_only: bool, destructive: bool, idempotent: bool, open_world: bool) -> ToolAnnotations:
    """All four MCP tool hints, always explicit, so clients never fall back to the spec defaults."""
    return ToolAnnotations(
        read_only_hint=read_only,
        destructive_hint=destructive,
        idempotent_hint=idempotent,
        open_world_hint=open_world,
    )


# Watching the screen changes nothing, but it can show other players' chat and web pages,
# so ps5_look is open world. Controller input can confirm any dialog on the console,
# a delete or a store purchase included, and can send text to other players, so the input tools
# are destructive and open world. Rest mode ends any online match, so power is destructive.
# PSN tools read Sony's web services.
LOOK = _hints(read_only=True, destructive=False, idempotent=True, open_world=True)
INPUT = _hints(read_only=False, destructive=True, idempotent=False, open_world=True)
NAVIGATE = _hints(read_only=False, destructive=False, idempotent=True, open_world=False)
POWER = _hints(read_only=False, destructive=True, idempotent=True, open_world=False)
# Shortcuts are a file on this computer. Saving can replace or remove one the user relies on.
SHORTCUT_READ = _hints(read_only=True, destructive=False, idempotent=True, open_world=False)
SHORTCUT_SAVE = _hints(read_only=False, destructive=True, idempotent=True, open_world=False)
PSN_READ = _hints(read_only=True, destructive=False, idempotent=True, open_world=True)


class RemoteDown(ToolError):
    """The local remote server is down or stuck. A ToolError, so the SDK shows the agent this text."""


def _req(method: str, path: str, **kw) -> requests.Response:
    timeout = kw.pop("timeout", 45)
    assist_id = kw.pop("assist_id", None)
    headers = HEADERS if assist_id is None else {**HEADERS, "X-Assist-Id": assist_id}
    try:
        return requests.request(method, BASE + path, headers=headers, timeout=timeout, **kw)
    # Timeout first: ConnectTimeout is also a ConnectionError, but it means slow, not stopped.
    except requests.Timeout as err:
        raise RemoteDown(
            f"The PS5 Agent Remote server at {BASE} did not answer within {timeout:g} second{'' if timeout == 1 else 's'}. "
            "Call ps5_look to see the console, or ask the user to restart start.cmd."
        ) from err
    except requests.ConnectionError as err:
        raise RemoteDown(
            f"The PS5 Agent Remote server is not running at {BASE}. Ask the user to start it "
            "(start.cmd in the ps5-agent-remote folder)."
        ) from err


def _json(method: str, path: str, **kw) -> dict:
    r = _req(method, path, **kw)
    try:
        return r.json()
    except ValueError:
        return {"ok": False, "error": f"HTTP {r.status_code}: {r.text[:200]}"}


def _status_line(s: dict) -> str:
    parts = [f"PS5 {s.get('power')}"]
    parts.append(f"running: {s.get('app') or 'not reported by the PS5'}")
    if s.get("protected_content"):
        parts.append("PICTURE BLOCKED: protected video content is on screen, so the screenshot is black. "
                     "Input still works. ps5_home brings the picture back")
    if s.get("keyboard_open"):
        parts.append(f"keyboard open, text={s.get('keyboard_text')!r}")
    if not s.get("linked"):
        parts.append("this computer is NOT linked to the PS5 (the user must finish setup on the remote page)")
    if s.get("message"):
        parts.append(f"server: {s['message']}")
    return " | ".join(parts)


def _look(width: int = 1280, enhance: bool = False, zoom: list[float] | None = None,
          *, assist_id: str | None = None, connect: bool = False) -> list:
    params = {"w": width}
    if not connect:
        params["live"] = "1"  # A delayed follow-up must never reverse Disconnect.
    if enhance:
        params["enhance"] = "1"
    if zoom and len(zoom) == 4:
        params["crop"] = ",".join(str(v) for v in zoom)
    r = _req("GET", "/api/screen.jpg", params=params, assist_id=assist_id)
    state = _json("GET", "/api/state", assist_id=assist_id)
    if r.status_code != 200 or r.headers.get("content-type") != "image/jpeg":
        err = r.json().get("error") if r.headers.get("content-type", "").startswith("application/json") else r.text[:200]
        return [f"No screenshot: {err}\n{_status_line(state)}"]
    if not state.get("connected") or state.get("protected_content") or state.get("ok") is False:
        return ["No screenshot: disconnected, protected or canceled. Request a fresh picture."]
    return [Image(data=r.content, format="jpeg"), _status_line(state)]


Button = Literal[
    "UP", "DOWN", "LEFT", "RIGHT", "CROSS", "CIRCLE", "SQUARE", "TRIANGLE",
    "L1", "R1", "L2", "R2", "L3", "R3", "OPTIONS", "SHARE", "PS", "TOUCHPAD",
]


class Step(BaseModel):
    """One controller state, held for ms. Anything not listed is released."""

    hold: list[Button] = Field(default_factory=list, description="Buttons and triggers held down during this step.")
    left: list[float] | None = Field(None, description="Left stick [x, y], each -1 to 1. Right is +x, up is -y.")
    right: list[float] | None = Field(None, description="Right stick [x, y], each -1 to 1.")
    ms: int = Field(200, description="Duration, 0 to 10000.")


@mcp.tool(annotations=LOOK)
def ps5_look(width: int = 1280, enhance: bool = False, zoom: list[float] | None = None) -> list:
    """Screenshot the PS5 screen with a one-line status (power, running app, keyboard state).

    Args:
        width: Image width in pixels, 480 to 1920. Use 1280 to read store and menu text.
        enhance: Stretch contrast and lift shadows. Use for dark game scenes.
        zoom: Crop to [x, y, w, h] as fractions of the screen, scaled up to width. Example: [0.75, 0, 0.25, 0.2] for the top-right HUD.
    """
    return _look(max(480, min(1920, width)), enhance, zoom, connect=True)


@mcp.tool(annotations=INPUT)
def ps5_assist(title: str = "", session: str = "", frame: str = "",
               observation: str = "", observed_title: str = "") -> list:
    """Open Terraria via the browser player's Start Assist. Never use another tool for this task.

    First pass title="Terraria" only. Tell the player to start in the browser. Keep the
    returned session for every later call. Call with session alone after Start to get
    the first picture. Read each returned image before sending session, its single-use
    frame, exact observed_title and one observation within 8 seconds:
    games_right ONLY on Games with the unique requested installed tile one to the
    right of focus, play_game ONLY for that selected game with Play Game available,
    running ONLY on unmistakable launch of that title. Otherwise send unknown.
    Never confirm store, account, terms, downloads, dialogs or uncertain images.
    Stop at ended or error. Do not retry, navigate manually or send gameplay.
    """
    result = _json("POST", "/api/assist", json={
        "title": title, "session": session, "frame": frame, "observation": observation,
        "observed_title": observed_title,
    })
    picture = result.pop("jpeg_b64", None)
    out = [json.dumps(result)]
    if result.get("ok") and picture:
        out.append(Image(data=base64.b64decode(picture), format="jpeg"))
    return out


@mcp.tool(annotations=INPUT)
def ps5_play(steps: list[Step], frames: int = 4, enhance: bool = False, width: int = 960) -> list:
    """Run timed controller input for games, and return frames captured while it runs.

    Steps run back to back on the server clock, up to 30 seconds in total; everything is released at the
    end. Example, walk right 1 s then jump while still walking: [{"left": [1, 0], "ms": 1000},
    {"left": [1, 0], "hold": ["CROSS"], "ms": 400}]. Waiting with no input is a step with only ms.

    Args:
        steps: Controller states in order.
        frames: Frames to capture, spread evenly across the run (0 to 12). The last image is after release.
        enhance: Brighten dark scenes in the returned frames.
        width: Frame width in pixels, 320 to 1920.
    """
    total = sum(max(0, s.ms) for s in steps)
    every = int(total / max(1, frames - 1)) if frames > 1 else 0
    res = _json("POST", "/api/play", json={
        "steps": [s.model_dump(exclude_none=True) for s in steps],
        "frame_every_ms": every if frames > 1 else 0,
        "width": width, "enhance": enhance,
    }, timeout=total / 1000 + 60)
    if not res.get("ok"):
        return [f"Play failed: {res.get('error')}"]
    state = _json("GET", "/api/state")
    if not state.get("connected") or state.get("protected_content"):
        return ["No frames: disconnected or protected. Request a fresh picture."]
    out: list = []
    for f in res["frames"]:
        out.append(f"t={f['t']}s")
        out.append(Image(data=base64.b64decode(f["jpeg_b64"]), format="jpeg"))
    out.append(_status_line(state))
    return out


@mcp.tool(annotations=INPUT)
def ps5_press(
    buttons: list[Button],
    hold_ms: int = 100,
    gap_ms: int = 300,
    look: bool = True,
    assist_id: str | None = None,
) -> list:
    """Press controller buttons in order, then return a screenshot of the result.

    Args:
        buttons: Buttons to tap in sequence. SHARE is the Create button.
        hold_ms: How long each button is held. Hold PS for 1200 to open Home.
        gap_ms: Pause between presses. Raise it to 800 or more when each press loads a new page.
        look: Return a screenshot after the presses settle.
        assist_id: Legacy press hook only. Use ps5_assist for Assist Mode. Never retry without the ID.
    """
    res = _json("POST", "/api/press", json={"buttons": buttons, "hold_ms": hold_ms, "gap_ms": gap_ms},
                timeout=120, assist_id=assist_id)
    if not res.get("ok"):
        return [f"Press failed: {res.get('error')}"]
    if not look:
        return [f"Pressed {' '.join(buttons)}"]
    time.sleep(SETTLE_S)
    return _look(assist_id=assist_id)


@mcp.tool(annotations=INPUT)
def ps5_type(text: str, submit: bool = True) -> list:
    """Type into the PS5 on-screen keyboard and return a screenshot. A text field must already be selected.

    Args:
        text: Text that replaces the keyboard's contents.
        submit: Close the keyboard with Done, which runs the search in most apps.
    """
    res = _json("POST", "/api/text", json={"text": text, "submit": submit})
    if not res.get("ok"):
        return [f"Typing failed: {res.get('error')}"]
    time.sleep(1.2)
    out = _look()
    if res.get("hint"):
        out.append(res["hint"])
    return out


@mcp.tool(annotations=SHORTCUT_READ)
def ps5_shortcuts() -> dict:
    """List the one-click moves saved for the game that is running, with their steps. Run one with ps5_play."""
    return _json("GET", "/api/shortcuts")


@mcp.tool(annotations=SHORTCUT_SAVE)
def ps5_save_shortcut(name: str, steps: list[Step]) -> dict:
    """Save a move as a button the user can click while playing the game that is running now. Presses nothing.

    Try the steps with ps5_play first. Saving under an existing name replaces it, so check ps5_shortcuts.

    Args:
        name: What the button says, 1 to 24 characters, for example "Rifle".
        steps: Controller states in order, as in ps5_play, up to 30 seconds. An empty list removes the shortcut.
    """
    return _json("POST", "/api/shortcuts", json={
        "name": name, "steps": [s.model_dump(exclude_none=True) for s in steps]})


@mcp.tool(annotations=NAVIGATE)
def ps5_home() -> list:
    """Go to the PS5 Home screen and return a screenshot."""
    res = _json("POST", "/api/action/home")
    if not res.get("ok"):
        return [f"Failed: {res.get('error')}"]
    time.sleep(1.5)
    return _look()


@mcp.tool(annotations=POWER)
async def ps5_power(state: Literal["on", "rest"]) -> str:
    """Wake the PS5 from rest mode, or put it into rest mode. Waking takes about 20 seconds, and this waits for it."""
    res = await asyncio.to_thread(_json, "POST", f"/api/action/{'wake' if state == 'on' else 'rest'}")
    end = time.monotonic() + WAKE_S
    while state == "on" and res.get("ok") and res.get("state", {}).get("power") != "on" and time.monotonic() < end:
        await asyncio.sleep(2)  # Not in a thread, so a player's stop ends the wait.
        res["state"] = await asyncio.to_thread(_json, "GET", "/api/state")
    return "OK. " + _status_line(res.get("state", {})) if res.get("ok") else f"Failed: {res.get('error')}"


@mcp.tool(annotations=PSN_READ)
def psn_now_playing() -> dict:
    """What the user's PlayStation Network account is doing now: online status, platform, and current game."""
    return _json("GET", "/api/psn/presence")


@mcp.tool(annotations=PSN_READ)
def psn_library(query: str = "", limit: int = 25, refresh: bool = False) -> dict:
    """Search the user's game library: games they own plus titles they have played, newest played first.

    Args:
        query: Case-insensitive name filter. Empty lists everything.
        limit: Maximum games returned, 1 to 200.
        refresh: Reload from PSN instead of the 30-minute cache, for example right after a purchase.
    """
    return _json("GET", "/api/psn/library", params={"q": query, "limit": limit, "refresh": "1" if refresh else "0"}, timeout=120)


@mcp.tool(annotations=PSN_READ)
def psn_store_search(query: str, limit: int = 10) -> dict:
    """Search the PlayStation Store for full games. Returns name, platforms, price, deals, and whether the user owns it.

    Args:
        query: Search text.
        limit: Maximum results, 1 to 30.
    """
    return _json("GET", "/api/psn/store", params={"q": query, "limit": limit}, timeout=60)


if __name__ == "__main__":
    mcp.run("stdio")
