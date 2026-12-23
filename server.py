"""PS5 Agent Remote: local web server on 127.0.0.1.

Owns the single Remote Play session. The browser page and the agent MCP
server are both clients of this HTTP API, so they never fight over the PS5.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import math
import os
import secrets
import time
from collections import deque
from pathlib import Path

from aiohttp import WSMsgType, web

from assist import Assist
import ddp
import store
from helper import CLIENT as HELPER, Helper
from ps5native import NativeSession, register
from psn import PSN, PSNError
from shortcuts import ANY_GAME, Shortcuts, VALID_BUTTONS, check_steps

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

PS5_HOST = os.environ.get("PS5_HOST", "").strip()
PORT = int(os.environ.get("REMOTE_PORT", "8765"))
IDLE_DISCONNECT_S = int(os.environ.get("IDLE_DISCONNECT_S", "900"))
RESOLUTION = os.environ.get("PS5_RESOLUTION", "720p")
FPS = int(os.environ.get("PS5_FPS", "60"))
MAX_PLAY_FRAMES = 12
SHORTCUT = "shortcut"  # The client name of a saved move, which the page may cut short.
MAX_FRAME_AGE_S = 2.0
PICTURE_RECHECK_S = 0.04  # While waiting for a picture, how often to look at the session again.

log = logging.getLogger("ps5remote")
psn = PSN()


class InputRun:
    """One socket, HTTP operation, or player-authorized assist. Never reused."""
    def __init__(self, owner=None, assist_id: str | None = None):
        self.owner = owner
        self.http = False
        self.client = ""
        self.assist_id = assist_id
        self.tasks: set[asyncio.Task] = set()
        self.ready = asyncio.Lock()
        self.seq = None
        self.held: set[str] = set()
        self.drags: set[str] = set()
        self.taps: dict[str, asyncio.Task] = {}

    def submit(self, coroutine):
        task = asyncio.create_task(coroutine)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task


async def notify_reset(sock, seq):
    try:
        await sock.send_json({"type": "input_reset", "seq": seq})
    except (ConnectionError, RuntimeError):
        pass  # A closing socket cannot acknowledge a reset.


async def notify_shortcut(sock, name, result):
    try:
        await sock.send_json({"type": "shortcut", "name": name, "ok": result["ok"], "error": result.get("error", "")})
    except (ConnectionError, RuntimeError):
        pass  # The page has gone.


class Viewer:
    """One page playing the PS5's own video. It starts, and restarts, on a key picture.

    The PS5 sends one when a session starts and then only now and then. Reporting
    a sample as failed does not bring one. It only loses pictures.
    """

    def __init__(self):
        self.queue: asyncio.Queue[bytes] = asyncio.Queue(30)  # Half a second, so a burst fits.
        self.waiting = True

    def restart(self) -> None:
        """Drop what is queued. Later samples build on it, so wait for a key picture."""
        while not self.queue.empty():
            self.queue.get_nowait()
        self.waiting = True

    def push(self, key: bool, data: bytes) -> None:
        if self.queue.full():
            self.restart()  # The page stopped keeping up.
        if key:
            self.waiting = False
        if not self.waiting:
            self.queue.put_nowait(bytes([key]) + data)


class Remote:
    def __init__(self, host: str):
        self.host = host
        self.status: dict = {}
        self.last_status: dict = {}
        self.missed = 0
        self.names_games = False
        self.lock = asyncio.Lock()
        self.last_input = 0.0
        self.retry_after = 0.0
        self.message = ""
        self.native: NativeSession | None = None
        self.inputs: InputRun | None = None
        self.input_epoch = 0
        self.browser_seqs = {}
        self.assist = Assist(self)
        self.shortcuts = Shortcuts()
        self.helper = Helper(self)
        self.manual_only = False
        self.manual_keys = {}
        self.browser_releases = {}
        self._connecting: asyncio.Task | None = None
        self.frame_ready = asyncio.Event()
        self.viewers: set[Viewer] = set()
        self.activity: deque[dict] = deque(maxlen=60)

    def note(self, source: str, text: str) -> None:
        self.activity.appendleft({"t": time.time(), "source": source, "text": text})
        log.info("[%s] %s", source, text)

    # ---------- console state ----------
    def mac(self) -> str | None:
        return self.status.get("host-id")

    def linked_console(self) -> dict | None:
        return store.console(store.load(), self.mac())

    def connected(self) -> bool:
        s = self.native
        return bool(s and s.connected and not s.stopped)

    def running_status(self):
        return ddp.status(self.host) if self.host else None

    def from_browser(self, req):
        key = req.headers.get("X-Manual-Key")
        return next((sock for sock, value in self.manual_keys.items() if value == key), None)

    def helper_stopped(self, req) -> bool:
        """The player stopped or turned off the character, but its last command was already on the way."""
        return req.headers.get("X-Client") == HELPER and (
            self.helper.phase != "working" or req.headers.get("X-Helper-Key") != self.helper.key)

    def locked(self, req) -> bool:
        """An Assist request shuts out other agents. The character stays, because the player asks it in person."""
        return "X-Manual-Key" in req.headers or (self.manual_only and req.headers.get("X-Client") != HELPER)

    def request_epoch(self, req):
        # Snapshot before awaiting the HTTP body. A tab may release while idle.
        return self.input_epoch, self.browser_releases.get(self.from_browser(req), 0)

    def game(self) -> tuple[str, str]:
        """Title id and name. A lost status reply says nothing about the game, so the last one counts for a few."""
        status = self.status or (self.last_status if self.missed <= 3 else {})
        title_id = status.get("running-app-titleid") or ""
        self.names_games = self.names_games or bool(title_id)
        if not self.names_games and status.get("status_code") == 200:
            return ANY_GAME  # Some PS5s never report what is running. Their shortcuts share one list.
        return title_id, status.get("running-app-name") or ""

    def title_id(self) -> str:
        return self.game()[0]

    def snapshot(self) -> dict:
        st = self.status
        data = store.load()
        s = self.native
        on = st.get("status_code") == 200
        return {
            "assist": self.assist.view(),
            "helper": self.helper.view(),
            "reachable": bool(st),
            "host": self.host,
            "name": st.get("host-name"),
            "firmware": st.get("system-version"),
            "power": "on" if on else ("standby" if st else "unknown"),
            "app": st.get("running-app-name") or "",
            "title_id": self.title_id(),
            "shortcuts": list(self.shortcuts.of(self.title_id())),
            "signed_in": (data.get("account") or {}).get("online_id"),
            "linked": bool(store.console(data, self.mac())),
            "connected": self.connected(),
            "connecting": self.lock.locked(),
            "keyboard_open": bool(s and s.keyboard_open),
            "keyboard_text": s.keyboard_text if s else "",
            "frame_age_s": round(time.time() - s.frame_time, 1) if s and s.frame_time else None,
            "protected_content": bool(s and s.cant_display),
            "message": self.message,
        }

    async def refresh_status(self) -> None:
        if not self.host:
            consoles = await asyncio.to_thread(ddp.search, None, 2.0)
            if not consoles:
                self.status = {}
                self.message = "No PS5 found on this network. Turn it on, or set PS5_HOST."
                return
            linked = store.load()["consoles"]
            pick = next((c for c in consoles if c.get("host-id", "").upper() in linked), consoles[0])
            self.host = pick["ip"]
            self.status = pick
            log.info("Found %s at %s", pick.get("host-name"), self.host)
            if self.message.startswith("No PS5 found"):
                self.message = ""
            return
        st = await asyncio.to_thread(ddp.status, self.host)
        self.status = st or {}
        self.missed = 0 if st else self.missed + 1
        self.last_status = st or self.last_status

    async def poll(self) -> None:
        while True:
            self.retire_lost_session()
            try:
                await self.refresh_status()
            except OSError as err:
                log.debug("status poll failed: %s", err)
            idle = time.monotonic() - self.last_input
            if self.connected() and idle > IDLE_DISCONNECT_S:
                self.disconnect()
                self.note("server", f"Closed Remote Play after {int(idle)}s idle")
                self.message = "Disconnected after being idle."
            await asyncio.sleep(3)

    # ---------- session ----------
    def retire_lost_session(self):
        """Retire the old owner before accepting the first new input."""
        if self.native and not self.connected() and (not self._connecting or self._connecting.done()):
            self.disconnect()

    async def ensure_session(self) -> bool:
        if self.connected():
            return True
        if time.monotonic() < self.retry_after:
            return False
        # Canceling an input must not abandon a native constructor in a thread.
        # A new manual command can use the same connection attempt.
        self.retire_lost_session()
        if self._connecting is None or self._connecting.done():
            self._connecting = asyncio.create_task(self._connect())
        job = self._connecting
        ok = await asyncio.shield(job)
        if self._connecting is not job:
            return False
        if not ok:
            # The PS5 keeps a dropped session for a few seconds. Do not hammer it.
            self.retry_after = time.monotonic() + 8
        return ok

    async def _connect(self) -> bool:
        async with self.lock:
            job = asyncio.current_task()
            if self._connecting is not job:
                return False
            if self.connected():
                return True
            await self.refresh_status()
            if self._connecting is not job:
                return False
            if not self.status:
                self.message = self.message or "PS5 not reachable."
                return False
            data = store.load()
            account_id = store.account_id_bytes(data)
            entry = store.console(data, self.mac())
            if not account_id or not entry:
                self.message = "This computer is not linked to the PS5 yet. Finish setup on the remote page."
                return False
            if self.status.get("status_code") != 200:
                self.message = "PS5 is in rest mode. Power it on first."
                return False
            regist_key, rp_key = store.keys(entry)
            self.message = "Connecting to PS5..."
            try:
                session = await asyncio.to_thread(
                    NativeSession, self.host, regist_key, rp_key, account_id,
                    resolution=RESOLUTION, fps=FPS)
            except (OSError, RuntimeError) as err:
                self.message = f"Connect failed: {err}"
                self.note("server", self.message)
                return False
            if self._connecting is not job:
                session.stop()
                return False
            loop = asyncio.get_running_loop()

            def on_frame():
                try:
                    loop.call_soon_threadsafe(self.frame_decoded)
                except RuntimeError:
                    pass  # The server is shutting down.
            session.on_frame = on_frame

            def on_video(key, data):
                try:
                    if self.viewers:
                        loop.call_soon_threadsafe(self.video_sample, session, key, data)
                except RuntimeError:
                    pass  # The server is shutting down.
            session.on_video = on_video
            for viewer in self.viewers:
                viewer.restart()
            self.native = session
            if not await asyncio.to_thread(session.wait_connected, 20):
                if self.native is not session:
                    return False
                self.message = f"Connect failed: {session.quit_reason or 'timed out'}"
                self.note("server", self.message)
                self.native = None
                session.stop()
                return False
            if self.native is not session:
                return False
            self.message = "Connected."
            self.note("server", "Remote Play session connected")
            return True

    def disconnect(self) -> None:
        if self.assist.phase in ("active", "waiting"):
            self.assist.ended("Disconnected. Assistance stopped.")
        self.release_all()
        self._connecting = None
        s, self.native = self.native, None
        if s:
            s.stop()

    def touch(self) -> None:
        self.last_input = time.monotonic()

    # All ownership changes and controller writes run on the event loop.
    # Invalidate synchronously, before any work from a new owner can run.
    def release_all(self, owner=None) -> None:
        run = self.inputs
        if owner is not None and owner in self.manual_keys:
            self.browser_releases[owner] = self.browser_releases.get(owner, 0) + 1
        if owner is not None and (run is None or run.owner is not owner):
            return
        if self.assist.phase == "active":
            self.assist.ended()
        self.inputs = None
        self.input_epoch += 1
        if run:
            for task in run.tasks:
                if task is not asyncio.current_task():
                    task.cancel()
        if owner is None:
            # Even an idle browser may be awaiting Space-up on a focused control.
            for sock, seq in self.browser_seqs.items():
                if run and run.owner is sock and run.seq is not None:
                    seq = run.seq
                asyncio.create_task(notify_reset(sock, seq))
        if self.connected():
            self.native.set_state(set())

    def take_over(self) -> None:
        """The player acted on the page. That ends the character's whole job, even while it is only thinking."""
        self.helper.stop("You took over, so I stopped.")

    def begin_assist(self, owner) -> str:
        """Internal hook for the player start action. No client can mint an ID."""
        self.retire_lost_session()
        self.release_all()
        token = secrets.token_urlsafe(24)
        self.inputs = InputRun(owner, token)
        return token

    def controller(self, run: InputRun) -> NativeSession:
        if run is not self.inputs or not self.connected():
            raise asyncio.CancelledError
        return self.native

    def blind(self, run: InputRun) -> dict | None:
        """The character may not press what it cannot see, such as a video app. Home and Rest still work."""
        if run.client == HELPER and self.controller(run).cant_display:
            return {"ok": False, "error": "The PS5 is hiding this picture, so you cannot press anything here. "
                                          "A video app may be open. Tell the player."}
        return None

    async def execute(self, run, operation, *args):
        # Preserve WebSocket order during startup. Never lock out a release
        # or hold the lock during a tap, delayed keyboard submit or play step.
        async with run.ready:
            if run is not self.inputs:
                raise asyncio.CancelledError
            self.touch()
            if not await self.ensure_session():
                if run is self.inputs:
                    self.release_all()
                return {"ok": False, "error": self.message}
            self.controller(run)
        return await operation(run, *args)

    async def http_input(self, req, epoch, operation, *args):
        # Check after parsing the request body. A stop may have raced the read.
        token = req.headers.get("X-Assist-Id")
        stale = {"ok": False, "error": "Input canceled or stale. Control returned to the player."}
        if epoch != self.request_epoch(req) or self.helper_stopped(req):
            return stale
        browser = self.from_browser(req)
        if browser is None and self.locked(req):
            return stale
        if browser is not None:
            if token is not None:
                return stale
            if self.assist.phase in ("waiting", "active"):
                self.assist.stop("You took manual control.")
            self.take_over()
            if self.inputs and self.inputs.client == SHORTCUT:
                self.release_all()
        self.retire_lost_session()
        run = self.inputs
        # A manual Home or Rest from the tab holding the controls is also a
        # release. Reset the indicators through the normal sequenced reset.
        if (browser is not None and run and run.owner is browser
                and not run.http and not run.assist_id
                and operation in (self.go_home, self.rest)):
            self.release_all()
            run = None
        if token is not None:
            if not run or not token or token != run.assist_id or operation != self.press_sequence:
                return stale
            if len(args[0]) != 1:
                return {"ok": False, "error": "Assist requires one button at a time."}
        elif run and run.assist_id:
            return stale
        if run and (run.held or run.drags or any(not t.done() for t in run.tasks)):
            return {"ok": False, "error": "Controller busy."}
        if token is None:
            run = self.inputs = InputRun(browser)
            run.http = True
            run.client = req.headers.get("X-Client", "")
            if run.client == HELPER:
                self.helper.pressed()
        try:
            return await run.submit(self.execute(run, operation, *args))
        except asyncio.CancelledError:
            if run is self.inputs:
                self.release_all()
            if asyncio.current_task().cancelling():
                raise
            return stale
        finally:
            if self.inputs is run and not run.assist_id:
                self.inputs = None

    async def button(self, run, name: str, action: str = "tap", hold_ms: int = 100, force: float = 1):
        down = action != "release"
        self.controller(run).button(name, down, force)
        run.taps.pop(name, None)
        if down:
            run.held.add(name)
        else:
            run.held.discard(name)
        if action == "tap":
            run.taps[name] = asyncio.current_task()
            try:
                await asyncio.sleep(hold_ms / 1000)
            finally:
                if run is self.inputs and run.taps.get(name) is asyncio.current_task():
                    del run.taps[name]
                    self.controller(run).button(name, False)
                    run.held.discard(name)

    async def press_sequence(self, run, buttons: list[str], hold_ms: int, gap_ms: int, source: str) -> dict:
        bad = [b for b in buttons if b.upper() not in VALID_BUTTONS]
        if bad:
            return {"ok": False, "error": f"Unknown buttons: {bad}. Valid: {sorted(VALID_BUTTONS)}"}
        self.note(source, "press " + " ".join(b.upper() for b in buttons))
        for b in buttons:
            if blocked := self.blind(run):
                return blocked
            await self.button(run, b.upper(), "tap", hold_ms)
            await asyncio.sleep(gap_ms / 1000)
        return {"ok": True}

    async def stick(self, run, which: str, x: float, y: float) -> None:
        self.controller(run).stick(which, x, y)
        if x or y:
            run.held.add(which)
        else:
            run.held.discard(which)

    def current_view(self, assist_id):
        return assist_id is None or bool(assist_id and self.inputs and
                                         self.inputs.assist_id == assist_id and self.connected())

    async def capture(self, session, width, quality, enhance, crop=None):
        """Check the same session and the original frame age across encoding."""
        stamp = session.frame_time
        if (not stamp or session is not self.native or not self.connected() or
                session.cant_display or not 0 <= time.time() - stamp <= MAX_FRAME_AGE_S):
            return None
        jpg = await asyncio.to_thread(session.jpeg, width, quality, enhance, crop)
        if (session is self.native and self.connected() and not session.cant_display
                and 0 <= time.time() - stamp <= MAX_FRAME_AGE_S):
            return jpg
        return None

    def video_sample(self, session, key: bool, data: bytes) -> None:
        if session is not self.native:
            return
        for viewer in self.viewers:
            if session.cant_display:
                viewer.restart()
            else:
                viewer.push(key, data)

    def frame_decoded(self):
        """Wake everyone waiting for a picture. Later waiters get a new event."""
        ready, self.frame_ready = self.frame_ready, asyncio.Event()
        ready.set()

    async def screenshot(self, *args, **kw) -> bytes | None:
        picture = await self.picture(*args, **kw)
        return picture and picture[1]

    async def picture(self, width: int, wait_s: float = 2.0, enhance: bool = False,
                      crop: tuple | None = None, *, assist_id=None, live=False,
                      after: float | None = None) -> tuple[float, bytes] | None:
        """The newest picture and its time.

        Waits for one decoded after this call, or after the time `after`, so
        Live view can take a picture that landed while it showed the last one.
        """
        # Only an independent look can open a connection. Browser polling and
        # a delayed assist follow-up cannot undo a player's disconnect.
        if not self.current_view(assist_id):
            return None
        if not self.connected() and (live or assist_id is not None or not await self.ensure_session()):
            return None
        self.touch()
        session = self.native
        requested = time.time() if after is None else min(after, time.time())
        deadline = time.monotonic() + wait_s
        while time.monotonic() < deadline:
            if (session is not self.native or not self.connected() or session.cant_display
                    or not self.current_view(assist_id)):
                return None
            ready, stamp = self.frame_ready, session.frame_time
            if stamp > requested:
                jpg = await self.capture(session, width, 80, enhance, crop)
                return (stamp, jpg) if jpg and self.current_view(assist_id) else None
            try:
                await asyncio.wait_for(ready.wait(), PICTURE_RECHECK_S)
            except asyncio.TimeoutError:
                pass
        return None

    async def play(self, run, steps: list[dict], frame_every_ms: int, width: int, enhance: bool,
                   source: str) -> dict:
        """Run timed controller steps on the server clock, grabbing frames as it goes.

        Each step sets the whole controller for `ms` milliseconds: `hold` lists
        the buttons down, `left` and `right` are stick positions [x, y] from -1
        to 1 (up is negative y). Everything is released at the end.
        """
        s = self.controller(run)
        frames: list[tuple[float, bytes]] = []
        t0 = time.monotonic()
        next_shot = 0.0 if frame_every_ms else float("inf")

        async def maybe_shot() -> None:
            nonlocal next_shot
            now = time.monotonic() - t0
            if now >= next_shot and len(frames) < MAX_PLAY_FRAMES:
                jpg = await self.capture(s, width, 75, enhance)
                self.controller(run)
                if jpg:
                    frames.append((round(now, 2), jpg))
                next_shot = now + frame_every_ms / 1000

        summary = []
        try:
            for step in steps:
                if blocked := self.blind(run):
                    return blocked
                held = {b.upper() for b in step.get("hold", [])}
                left = tuple(step.get("left") or (0, 0))[:2]
                right = tuple(step.get("right") or (0, 0))[:2]
                ms = max(0, min(10000, int(step.get("ms", 100))))
                self.controller(run).set_state(held, left, right)
                summary.append("+".join(sorted(held)) + (f" L{list(left)}" if any(left) else "")
                               + (f" R{list(right)}" if any(right) else "") + f" {ms}ms")
                end = time.monotonic() + ms / 1000
                while True:
                    await maybe_shot()
                    left_s = end - time.monotonic()
                    if left_s <= 0:
                        break
                    await asyncio.sleep(min(0.03, left_s))
        finally:
            if run is self.inputs:
                self.controller(run).set_state(set())
        await asyncio.sleep(0.15)
        if frame_every_ms or not frames:
            self.controller(run)
            jpg = await self.capture(s, width, 80, enhance)
            self.controller(run)
            if jpg:
                frames.append((round(time.monotonic() - t0, 2), jpg))
        self.note(source, "play " + " | ".join(summary)[:180])
        return {"ok": True, "frames": frames}

    async def run_shortcut(self, run, name: str, steps: list[dict]) -> None:
        """Play a saved move for the page that asked, then tell it how that went."""
        result = {"ok": False, "error": "Stopped."}
        try:
            self.note("ui", f"shortcut {name}")
            result = await self.execute(run, self.play, steps, 0, 320, False, "ui")
        except Exception:
            log.exception("Shortcut failed")
            result["error"] = "The shortcut failed."
            if self.inputs is run:
                self.release_all()
        finally:
            if self.inputs is run:
                self.inputs = None
            asyncio.create_task(notify_shortcut(run.owner, name, result))

    async def type_text(self, run, text: str, submit: bool, source: str) -> dict:
        s = self.controller(run)
        if blocked := self.blind(run):
            return blocked
        was_open = s.keyboard_open
        s.keyboard_set_text(text)
        await asyncio.sleep(0.4)
        if submit:
            self.controller(run).keyboard_accept()
        self.note(source, f"type {text!r}" + (" and submit" if submit else ""))
        return {
            "ok": True,
            "keyboard_was_open": was_open,
            "keyboard_text": s.keyboard_text,
            "hint": "" if was_open else "The PS5 had not reported an open keyboard. Select a text field first, then check a screenshot.",
        }

    async def go_home(self, run, source: str) -> dict:
        self.controller(run).go_home()
        self.note(source, "go to Home screen")
        return {"ok": True}

    # ---------- power ----------
    async def wake(self, source: str) -> dict:
        epoch = self.input_epoch
        await self.refresh_status()
        if epoch != self.input_epoch:
            return {"ok": False, "error": "Wake canceled."}
        entry = self.linked_console()
        if not self.host or not entry:
            return {"ok": False, "error": "Link this computer to the PS5 first."}
        regist_key, _ = store.keys(entry)
        await asyncio.to_thread(ddp.wake, self.host, regist_key)
        self.note(source, "power on")
        self.message = "Wake signal sent. The PS5 takes about 20 seconds."
        return {"ok": True}

    async def rest(self, run, source: str) -> dict:
        self.controller(run).goto_bed()
        await asyncio.sleep(1.0)
        if self.inputs is not run:
            raise asyncio.CancelledError
        self.disconnect()
        self.note(source, "rest mode")
        self.message = "Rest mode signal sent."
        return {"ok": True}

    # ---------- setup ----------
    async def sign_in(self, npsso: str) -> dict:
        res = await asyncio.to_thread(psn.set_npsso, npsso)
        if not res.get("ok"):
            return res
        account_id = await asyncio.to_thread(lambda: psn.client().me().account_id)
        store.set_account(res["online_id"], account_id)
        self.note("setup", f"signed in as {res['online_id']}")
        return {"ok": True, "user": res["online_id"]}

    async def link(self, pin: str) -> dict:
        data = store.load()
        account_id = store.account_id_bytes(data)
        if not account_id:
            return {"ok": False, "error": "Sign in first (step 1)."}
        await self.refresh_status()
        if self.status.get("status_code") != 200:
            return {"ok": False, "error": "The PS5 must be on (not in rest mode) to link."}
        try:
            res = await asyncio.to_thread(register, self.host, account_id, pin)
        except (ValueError, RuntimeError) as err:
            return {"ok": False, "error": str(err)}
        mac = res["mac"] if res["mac"] != "000000000000" else self.mac()
        store.add_console(mac, res["nickname"], self.host, res["regist_key"], res["rp_key"])
        self.note("setup", f"linked to {res['nickname'] or mac}")
        return {"ok": True, "nickname": res["nickname"]}


remote: Remote


def source_of(req: web.Request) -> str:
    return req.headers.get("X-Client", "ui")[:20]


async def body_of(req: web.Request) -> dict:
    try:
        return await req.json()
    except (json.JSONDecodeError, ValueError):
        return {}


async def index(_req):
    return web.FileResponse(ROOT / "web" / "index.html")


async def assist_step(req):
    result = await remote.assist.handle(await body_of(req))
    return web.json_response(result, headers={"Cache-Control": "no-store"})


async def state(req):
    if not remote.current_view(req.headers.get("X-Assist-Id")):
        return web.json_response({"ok": False, "error": "Assist ended."}, status=409)
    return web.json_response(remote.snapshot())


async def debug(_req):
    s = remote.native
    return web.json_response({
        "session": await asyncio.to_thread(s.stats) if s else None,
        "resolution": RESOLUTION, "fps": FPS, "status": remote.status,
    })


async def activity(_req):
    return web.json_response(list(remote.activity))


async def sign_in(req):
    b = await body_of(req)
    return web.json_response(await remote.sign_in(str(b.get("npsso") or b.get("redirect_url") or "")))


async def link(req):
    return web.json_response(await remote.link(str((await body_of(req)).get("pin", ""))))


def _crop_of(value: str | None) -> tuple | None:
    if not value:
        return None
    try:
        parts = tuple(float(v) for v in value.split(","))
    except ValueError:
        return None
    return parts if len(parts) == 4 else None


async def screen(req):
    if remote.helper_stopped(req):  # A picture can reconnect, for example after the player chose Rest mode.
        return web.json_response({"ok": False, "error": "The player stopped you."}, status=409)
    width = max(320, min(1920, int(req.query.get("w", "1280"))))
    try:
        after = float(req.query["after"])
    except (KeyError, ValueError):
        after = None
    shot = await remote.picture(width, after=after, enhance=req.query.get("enhance") == "1",
                                  crop=_crop_of(req.query.get("crop")),
                                  assist_id=req.headers.get("X-Assist-Id"), live=remote.locked(req) or req.query.get("live") == "1")
    if shot is None:
        return web.json_response({"ok": False, "error": "No fresh picture available."}, status=503)
    stamp, jpg = shot
    return web.Response(body=jpg, content_type="image/jpeg",
                        headers={"Cache-Control": "no-store", "X-Frame-Time": repr(stamp)})


async def press(req):
    epoch = remote.request_epoch(req)
    b = await body_of(req)
    buttons = b.get("buttons") or []
    if isinstance(buttons, str):
        buttons = buttons.replace(",", " ").split()
    hold = max(30, min(3000, int(b.get("hold_ms", 100))))
    gap = max(0, min(5000, int(b.get("gap_ms", 250))))
    return web.json_response(await remote.http_input(req, epoch, remote.press_sequence,
                                                      buttons, hold, gap, source_of(req)))


async def play(req):
    """POST {"steps": [...], "frame_every_ms": 500, "width": 960, "enhance": false}.

    Returns {"ok", "frames": [{"t": seconds, "jpeg_b64": ...}]}.
    """
    epoch = remote.request_epoch(req)
    b = await body_of(req)
    try:
        steps = check_steps(b.get("steps"))
    except ValueError as err:
        return web.json_response({"ok": False, "error": str(err)}, status=400)
    every = max(0, int(b.get("frame_every_ms", 0)))
    if every:
        every = max(150, every)
    width = max(320, min(1920, int(b.get("width", 960))))
    res = await remote.http_input(req, epoch, remote.play, steps, every, width,
                                  bool(b.get("enhance")), source_of(req))
    if not res.get("ok"):
        return web.json_response(res, status=503)
    return web.json_response({"ok": True, "frames": [
        {"t": t, "jpeg_b64": base64.b64encode(j).decode()} for t, j in res["frames"]]})


async def shortcuts(req):
    """GET the running game's shortcuts. POST {"name", "steps"} saves one, and empty steps remove it."""
    title_id, game = remote.game()
    if req.method == "POST":
        b = await body_of(req)
        if remote.helper_stopped(req):
            return web.json_response({"ok": False, "error": "The player stopped you."})
        name, steps = b.get("name", ""), b.get("steps")
        if b.get("title_id", title_id) != title_id:  # The page's buttons can be a moment behind the PS5.
            return web.json_response({"ok": False, "error": "Another game is running now."}, status=409)
        try:
            remote.shortcuts.save(title_id, game, name, steps)
        except (ValueError, OSError) as err:
            return web.json_response({"ok": False, "error": str(err)}, status=400)
        remote.note(source_of(req), f"{'save' if steps else 'remove'} shortcut {name}")
    return web.json_response({"ok": True, "game": game, "shortcuts": remote.shortcuts.of(title_id)})


async def text(req):
    epoch = remote.request_epoch(req)
    b = await body_of(req)
    t = str(b.get("text", ""))[:500]
    return web.json_response(await remote.http_input(req, epoch, remote.type_text, t,
                                                      bool(b.get("submit", True)), source_of(req)))


async def action(req):
    name = req.match_info["name"]
    src = source_of(req)
    if "X-Assist-Id" in req.headers:
        return web.json_response({"ok": False, "error": "Assist cannot call system actions."})
    if remote.helper_stopped(req):
        return web.json_response({"ok": False, "error": "The player stopped you."})
    if name == "release":
        remote.helper.stop()
        if remote.assist.phase == "waiting":
            remote.assist.stop("Canceled by player.")
        remote.release_all()
        return web.json_response({"ok": True})
    if remote.locked(req) and remote.from_browser(req) is None:
        return web.json_response({"ok": False, "error": "Player has control."})
    if name == "wake":
        if remote.inputs and remote.inputs.assist_id:
            return web.json_response({"ok": False, "error": "Stop assistance first."})
        result = await remote.wake(src)
    elif name == "rest":
        result = await remote.http_input(req, remote.request_epoch(req), remote.rest, src)
    elif name == "home":
        result = await remote.http_input(req, remote.request_epoch(req), remote.go_home, src)
    elif name == "connect":
        remote.touch()
        result = {"ok": await remote.ensure_session(), "error": remote.message}
    elif name == "disconnect":
        remote.helper.stop("You disconnected, so I stopped.")
        remote.disconnect()
        remote.message = "Disconnected."
        result = {"ok": True}
    else:
        raise web.HTTPNotFound()
    return web.json_response({**result, "state": remote.snapshot()})


async def psn_call(fn, *args):
    try:
        return web.json_response({"ok": True, **(await asyncio.to_thread(fn, *args))})
    except PSNError as err:
        return web.json_response({"ok": False, "error": str(err)}, status=400)
    except Exception as err:  # noqa: BLE001
        log.exception("PSN call failed")
        return web.json_response({"ok": False, "error": f"PSN request failed: {err}"}, status=502)


async def psn_status(_req):
    return web.json_response({"configured": psn.configured})


async def psn_npsso(req):
    return web.json_response(await remote.sign_in(str((await body_of(req)).get("npsso", ""))))


async def psn_presence(_req):
    return await psn_call(psn.presence)


async def psn_library(req):
    q = req.query.get("q", "")
    limit = max(1, min(200, int(req.query.get("limit", "25"))))
    remote.note(source_of(req), f"library lookup {q!r}" if q else "library list")
    return await psn_call(psn.library, q, limit, req.query.get("refresh") == "1")


async def psn_store(req):
    q = req.query.get("q", "").strip()
    if not q:
        return web.json_response({"ok": False, "error": "q is required"}, status=400)
    limit = max(1, min(30, int(req.query.get("limit", "10"))))
    remote.note(source_of(req), f"store search {q!r}")
    return await psn_call(psn.store_search, q, limit)


def start_shortcut(sock, name, seq):
    """The player's own click, so it takes over like any other press."""
    steps = remote.shortcuts.of(remote.title_id()).get(name)
    if steps is None:
        asyncio.create_task(notify_shortcut(sock, name, {"ok": False, "error": "That shortcut is not for this game."}))
        return
    if remote.assist.phase == "waiting":
        remote.assist.stop("You took manual control.")
    remote.retire_lost_session()
    remote.take_over()
    if remote.inputs:
        remote.release_all()
    run = remote.inputs = InputRun(sock)
    run.client = SHORTCUT
    run.http = True  # One whole move. The player's next press replaces it instead of joining in.
    run.seq = seq
    remote.input_epoch += 1
    run.submit(remote.run_shortcut(run, name, steps))


def manual_input(sock, data):
    """Claim before scheduling. Even a task that hasn't started can be revoked."""
    if not isinstance(data, dict):
        return
    kind = data.get("type")
    phase = None
    if kind == "assist_start":
        remote.assist.start(sock, data.get("request_id"))
        return
    if kind == "assist_stop":
        if data.get("request_id") == remote.assist.request_id:
            remote.assist.stop("Stopped. You have control.")
        return
    if kind == "release_all":
        remote.release_all(sock)
        return
    if kind == "helper_on":
        remote.helper.turn_on()
        return
    if kind == "helper_off":
        remote.helper.stop()
        remote.helper.turn_off()
        return
    if kind == "helper_ask":
        remote.helper.ask(str(data.get("text", "")))
        return
    if kind == "helper_stop":
        remote.helper.stop()
        return
    if kind == "shortcut":
        start_shortcut(sock, str(data.get("name", "")), data.get("seq"))
        return
    if kind == "button":
        btn = str(data["button"]).upper()
        act = data.get("action", "tap")
        force = float(data.get("force", 1))
        if btn not in VALID_BUTTONS or act not in ("tap", "press", "adjust", "release") or not 0 <= force <= 1:
            return
        operation, args = remote.button, (btn, act, 100, force)
        releasing = act in ("adjust", "release")  # Easing a held trigger cannot retake control either.
    elif kind == "stick":
        which = data.get("stick")
        x, y = float(data["x"]), float(data["y"])
        if which not in ("left", "right") or not math.isfinite(x) or not math.isfinite(y):
            return
        phase = data.get("phase")
        if phase not in (None, "start", "move", "end") or (phase == "end" and (x or y)):
            return
        operation, args = remote.stick, (which, x, y)
        releasing = phase == "end" or (phase is None and not x and not y)
    else:
        return
    if remote.assist.phase == "waiting" and not releasing:
        remote.assist.stop("You took manual control.")
    remote.retire_lost_session()
    run = remote.inputs
    # Frames already in flight from a previous drag cannot retake control.
    if phase in ("move", "end") and (not run or run.owner is not sock or which not in run.drags):
        if data.get("seq") is not None and (not run or run.owner is not sock):
            asyncio.create_task(notify_reset(sock, data["seq"]))
        return
    if not releasing:
        remote.take_over()
        run = remote.inputs
    if not run or run.owner is not sock or run.assist_id or run.http:
        if releasing:  # A late key-up from a previous browser cannot take over.
            if data.get("seq") is not None:
                asyncio.create_task(notify_reset(sock, data["seq"]))
            return
        if run:
            remote.release_all()
        run = remote.inputs = InputRun(sock)
    if phase == "start":
        run.drags.add(which)
    elif phase == "end":
        run.drags.discard(which)
    remote.input_epoch += 1
    run.seq = data.get("seq")

    async def apply_input():
        try:
            await remote.execute(run, operation, *args)
        except Exception:
            log.exception("Manual input failed")
            if remote.inputs is run:
                remote.release_all()

    run.submit(apply_input())


async def ws(req):
    sock = web.WebSocketResponse(heartbeat=5)
    await sock.prepare(req)
    remote.browser_seqs[sock] = 0
    remote.manual_keys[sock] = secrets.token_urlsafe(24)
    try:
        await sock.send_json({"type": "manual", "key": remote.manual_keys[sock]})
        async for msg in sock:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
                manual_input(sock, data)
                # Update after takeover, so a reset issued inside manual_input
                # cannot discard the fresh gesture which triggered it.
                if isinstance(data, dict) and isinstance(data.get("seq"), int):
                    remote.browser_seqs[sock] = data["seq"]
            except (ValueError, KeyError, TypeError, OverflowError) as err:
                log.warning("bad ws message: %s", err)
    finally:
        remote.manual_keys.pop(sock, None)
        remote.browser_releases.pop(sock, None)
        remote.browser_seqs.pop(sock, None)
        remote.release_all(sock)
        if not remote.browser_seqs:
            remote.helper.stop("The page closed, so I stopped.")
    return sock


async def ws_video(req):
    """The PS5's own H.264: one byte, 1 for a key picture, then the data. Never connects."""
    sock = web.WebSocketResponse(heartbeat=5, compress=False)
    await sock.prepare(req)
    viewer = Viewer()
    remote.viewers.add(viewer)

    async def send():
        while True:
            data = await viewer.queue.get()
            remote.touch()
            await sock.send_bytes(data)

    sending = asyncio.create_task(send())
    try:
        async for _ in sock:  # Ends when the page closes the socket.
            pass
    finally:
        remote.viewers.discard(viewer)
        sending.cancel()
        await asyncio.gather(sending, return_exceptions=True)
    return sock


async def on_startup(app):
    app["poller"] = asyncio.create_task(remote.poll())


async def on_cleanup(app):
    app["poller"].cancel()
    remote.helper.kill()
    remote.disconnect()


async def local_browser_only(request, handler):
    """Check the browser origin before any HTTP action or WebSocket upgrade."""
    allowed = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
    if PORT == 80:
        allowed.update(("127.0.0.1", "localhost"))
    hosts = request.headers.getall("Host", [])
    origins = request.headers.getall("Origin", [])
    # Local non-browser clients (including MCP) do not send Origin.
    if (len(hosts) != 1 or hosts[0] not in allowed
            or (origins and origins != ["http://" + hosts[0]])):
        raise web.HTTPForbidden(text="Open the remote from its local address.")
    return await handler(request)


def main() -> None:
    global remote
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)
    remote = Remote(PS5_HOST)
    app = web.Application(middlewares=[web.middleware(local_browser_only)])
    app.add_routes([
        web.get("/", index),
        web.get("/api/state", state),
        web.get("/api/activity", activity),
        web.get("/api/debug", debug),
        web.post("/api/sign-in", sign_in),
        web.post("/api/link", link),
        web.get("/api/screen.jpg", screen),
        web.post("/api/assist", assist_step),
        web.post("/api/press", press),
        web.post("/api/text", text),
        web.post("/api/play", play),
        web.get("/api/shortcuts", shortcuts),
        web.post("/api/shortcuts", shortcuts),
        web.post("/api/action/{name}", action),
        web.get("/api/psn/status", psn_status),
        web.post("/api/psn/npsso", psn_npsso),
        web.get("/api/psn/presence", psn_presence),
        web.get("/api/psn/library", psn_library),
        web.get("/api/psn/store", psn_store),
        web.get("/ws", ws),
        web.get("/ws/video", ws_video),
    ])
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    where = PS5_HOST or "auto-discovery"
    print(f"PS5 Agent Remote: http://127.0.0.1:{PORT}  (PS5: {where})", flush=True)
    web.run_app(app, host="127.0.0.1", port=PORT, print=None)


if __name__ == "__main__":
    main()
