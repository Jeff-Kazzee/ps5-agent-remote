"""Player-started, two-action Games-row route. The MCP client supplies vision."""
from __future__ import annotations

import asyncio
import base64
import io
import secrets
import time

from PIL import Image, ImageChops

TITLE = "Grand Theft Auto VI"
TIME_LIMIT = 60
FRAME_LIMIT = 8
STEPS = ("games_right", "play_game", "running")
MESSAGES = (f"Checking Games. Find {TITLE} one tile to the right.",
            f"Checking the selected {TITLE} tile for Play Game.",
            f"Checking that {TITLE} opened.")


def thumbnail(jpeg):
    with Image.open(io.BytesIO(jpeg)) as image:
        return image.convert("RGB").resize((96, 54))


def changed(before, after):
    # Conservative guard against a different screen appearing during reasoning.
    # The client still has to identify the title, focus and launch affordance.
    diff = ImageChops.difference(before, after)
    return any(peak > 32 for _, peak in diff.getextrema())


class Assist:
    def __init__(self, remote):
        self.remote = remote
        self.request_id = self.client = self.run = self.session = None
        self.frame = self.preview = self.timer = None
        self.message = ""
        self.phase = "idle"
        self.version = 0
        self.busy = False
        self.step = 0
        self.deadline = self.expires = 0

    def view(self):
        return dict(phase=self.phase, title=TITLE, message=self.message,
                    request_id=self.request_id, version=self.version)

    def update(self, phase, message):
        self.phase, self.message = phase, message
        self.version += 1
        for sock in self.remote.browser_seqs:
            asyncio.create_task(self.publish(sock, self.view()))

    async def publish(self, sock, view):
        try:
            await sock.send_json({"type": "assist", "view": view})
        except (ConnectionError, RuntimeError):
            pass

    def schedule(self, seconds):
        if self.timer:
            self.timer.cancel()
        self.timer = asyncio.get_running_loop().call_later(seconds, self.stop, "Assist timed out.")

    def ended(self, message="Manual control resumed."):
        if self.timer:
            self.timer.cancel()
        self.timer = self.run = self.session = self.frame = self.preview = None
        self.busy = False
        self.update("ended", message)

    def stop(self, message):
        if self.phase == "active":
            self.ended(message)
            self.remote.release_all()
        elif self.phase == "waiting":
            self.ended(message)
        return {"ok": False, "message": message}

    def request(self, title):
        if title != TITLE:
            return {"ok": False, "message": f"Assist only supports {TITLE}."}
        if self.phase in ("waiting", "active"):
            return {"ok": False, "message": "An Assist request is already in progress."}
        # Fence generic commands as soon as the client requests help, including
        # a request whose body is still arriving. Never supersede manual input.
        r = self.remote
        r.manual_only = True
        if r.inputs and r.inputs.owner is None:
            r.release_all()
        else:
            r.input_epoch += 1
        self.client = secrets.token_urlsafe(24)
        self.request_id = secrets.token_urlsafe(16)
        self.update("waiting", "Turn on Live view at Games, then choose Start Assist.")
        self.schedule(TIME_LIMIT)
        return {"ok": True, "session": self.client, "message": self.message}

    def start(self, sock, request_id):
        if request_id != self.request_id or self.phase != "waiting":
            return
        r = self.remote
        if not r.connected() or r.native.cant_display or not 0 <= time.time() - r.native.frame_time <= 2:
            self.stop("No fresh Games picture. Check Live view and request again.")
            return
        r.begin_assist(sock)
        self.run, self.session = r.inputs, r.native
        self.step = 0
        self.deadline = time.monotonic() + TIME_LIMIT
        self.update("active", MESSAGES[0])
        self.schedule(TIME_LIMIT)

    def valid(self, run):
        r = self.remote
        return (run is self.run and run is r.inputs and self.phase == "active"
                and r.native is self.session and r.connected() and not r.native.cant_display
                and time.monotonic() < self.deadline)

    async def handle(self, body):
        if not isinstance(body, dict):
            return {"ok": False, "message": "Invalid request."}
        if not body.get("session"):
            return self.request(body.get("title"))
        if body["session"] != self.client:
            return {"ok": False, "message": "Expired Assist request."}
        if self.phase != "active":
            return {"ok": self.phase == "waiting", "phase": self.phase, "message": self.message}
        run = self.run
        if self.busy:
            return {"ok": False, "message": "Step in progress. Do not retry."}
        self.busy = True
        try:
            return await run.submit(self.advance(run, body))
        except asyncio.CancelledError:
            if self.run is run:
                self.stop("Assist interrupted.")
            if asyncio.current_task().cancelling():
                raise
            return {"ok": False, "message": "Assist ended. No more input."}
        except Exception:
            if self.run is run:
                self.stop("Cannot verify the picture. You have control.")
            return {"ok": False, "message": "Unable to verify Assist."}
        finally:
            if self.run is run:
                self.busy = False

    async def advance(self, run, body):
        r = self.remote
        if not self.valid(run):
            return self.stop("Connection or picture lost.")
        if self.frame:
            if (body.get("frame") != self.frame or body.get("observed_title") != TITLE
                    or body.get("observation") != STEPS[self.step] or time.monotonic() >= self.expires):
                return self.stop("Unrecognized, expired or unsafe screen. You have control.")
            self.frame = None
            # Recheck immediately before input. No generic button is accepted.
            check = await r.screenshot(960, assist_id=run.assist_id)
            if self.run is not run:
                return {"ok": False, "message": "Assist ended."}
            if (not check or not self.valid(run) or time.monotonic() >= self.expires
                    or changed(self.preview, thumbnail(check))):
                return self.stop("Picture changed or expired. No action sent.")
            if self.step == 2:
                status = await asyncio.to_thread(r.running_status)
                if self.run is not run:
                    return {"ok": False, "message": "Assist ended."}
                if (not self.valid(run) or time.monotonic() >= self.expires or not status
                        or status.get("running-app-name") != TITLE or not status.get("running-app-titleid")):
                    return self.stop("Launch could not be verified. You have control.")
                self.stop(f"{TITLE} is open. You have control.")
                return {"ok": True, "phase": "ended", "message": self.message}
            key = ("RIGHT", "CROSS")[self.step]
            self.update("active", "Moving right once." if key == "RIGHT" else f"Opening {TITLE}.")
            await r.button(run, key, "tap", 80)
            self.step += 1
            await asyncio.sleep(.6 if key == "RIGHT" else 2)
            if self.run is not run:
                return {"ok": False, "message": "Assist ended."}
            self.update("active", MESSAGES[self.step])
        elif body.get("observation") or body.get("frame"):
            return self.stop("No picture has been verified.")
        image = await r.screenshot(960, assist_id=run.assist_id)
        if self.run is not run:
            return {"ok": False, "message": "Assist ended."}
        if not image or not self.valid(run):
            return self.stop("Fresh picture unavailable. You have control.")
        preview = thumbnail(image)
        if self.preview and not changed(self.preview, preview):
            return self.stop("No visible screen change. You have control.")
        self.preview = preview
        self.frame = secrets.token_urlsafe(16)
        self.expires = min(time.monotonic() + FRAME_LIMIT, self.deadline)
        self.schedule(max(0, self.expires - time.monotonic()))
        return {"ok": True, "message": self.message, "frame": self.frame, "phase": "active",
                "jpeg_b64": base64.b64encode(image).decode("ascii")}
