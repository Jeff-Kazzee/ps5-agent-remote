"""Player-started, two-action Games-row route. The MCP client supplies vision."""
from __future__ import annotations

import asyncio
import base64
import io
import secrets
import time

from PIL import Image, ImageChops, ImageStat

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


# Regions in the 96 x 54 Games thumbnail. Never disregard the Games row,
# title, center (dialogs), or lower controls. Only the right-side artwork
# can qualify for motion tolerance, and only where it was already moving.
ARTWORK = (72, 19, 96, 39)
FOCUS = (6, 5, 37, 16)
MAX_MOTION = 192  # Fewer than 4% of thumbnail pixels, even inside the artwork.
CHANNEL_DELTA = 32
# Observed 960x540 home row. These are consistency checks, not title recognition.
LEFT_TILE = (25, 63, 78, 116)
FOCUSED_TILE = (86, 63, 171, 148)
RIGHT_TILE = (179, 63, 232, 116)
MAX_TILE_ERROR = 12
MIN_TILE_SEPARATION = 3 * MAX_TILE_ERROR


def pixel_delta(before, after):
    r, g, b = ImageChops.difference(before, after).split()
    return ImageChops.lighter(ImageChops.lighter(r, g), b)


def changed(before, after):
    return pixel_delta(before, after).getextrema()[1] > CHANNEL_DELTA


def artwork_only(delta):
    # A count alone could allow a small prompt or a changed selection.
    mask = delta.point(lambda v: 255 if v > CHANNEL_DELTA else 0)
    if mask.histogram()[255] > MAX_MOTION:
        return False
    mask.paste(0, ARTWORK)
    return mask.getbbox() is None


def matches_preview(earlier, shown, current):
    delta = pixel_delta(shown, current)
    if delta.getextrema()[1] <= CHANNEL_DELTA:
        return True
    if earlier is None or not artwork_only(delta):
        return False
    # Each changed pixel must have moved before the player saw the preview
    # and must still match one of the sampled colors. No blanket exclusion.
    moving = pixel_delta(earlier, shown).point(lambda v: 255 if v > CHANNEL_DELTA else 0)
    delta.paste(ImageChops.darker(delta, pixel_delta(earlier, current)), mask=moving)
    return delta.getextrema()[1] <= CHANNEL_DELTA


def tiles(jpeg, boxes):
    # Compare the same icon at its small and enlarged sizes, excluding the
    # animated focus border. Reject other aspect ratios instead of guessing.
    with Image.open(io.BytesIO(jpeg)) as image:
        if image.width < 480 or abs(image.width * 9 - image.height * 16) > 16:
            return None
        row = image.convert("RGB").resize((960, 540))
        pair = tuple(row.crop(box).resize((16, 16)).crop((2, 2, 14, 14)) for box in boxes)
    if any(max(ImageStat.Stat(icon).stddev) < 10 for icon in pair):
        return None
    if tile_error(*pair) < MIN_TILE_SEPARATION:
        return None
    return pair


def tile_error(a, b):
    return max(ImageStat.Stat(ImageChops.difference(a, b)).mean)


def moved_right(expected, jpeg):
    # Both transfers must match. A flashing highlight or a changed background
    # cannot by itself show that the intended neighbor is now selected.
    current = tiles(jpeg, (LEFT_TILE, FOCUSED_TILE))
    return bool(expected and current and all(
        tile_error(a, b) <= MAX_TILE_ERROR for a, b in zip(expected, current)))


def change_region(before, after):
    delta = pixel_delta(before, after)
    if delta.crop(FOCUS).getextrema()[1] > CHANNEL_DELTA:
        return "Games row near the selection"
    if delta.crop((0, 0, 96, 19)).getextrema()[1] > CHANNEL_DELTA:
        return "Upper screen"
    return "Picture"


class Assist:
    def __init__(self, remote):
        self.remote = remote
        self.request_id = self.client = self.run = self.session = None
        self.frame = self.preview = self.earlier = self.timer = None
        self.expected_tiles = None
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
        self.timer = self.run = self.session = self.frame = self.preview = self.earlier = None
        self.expected_tiles = None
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
            if body.get("frame") != self.frame:
                return self.stop("Wrong or reused picture. You have control.")
            if time.monotonic() >= self.expires:
                return self.stop("Picture expired. You have control.")
            if body.get("observed_title") != TITLE:
                return self.stop("Game title did not match. You have control.")
            if body.get("observation") != STEPS[self.step]:
                return self.stop("Expected screen not confirmed. You have control.")
            self.frame = None
            # Recheck immediately before input. No generic button is accepted.
            check = await r.screenshot(960, assist_id=run.assist_id)
            if self.run is not run:
                return {"ok": False, "message": "Assist ended."}
            if not check or not self.valid(run):
                return self.stop("Fresh picture unavailable. No action sent.")
            current = thumbnail(check)
            if not matches_preview(self.earlier, self.preview, current):
                region = change_region(self.preview, current)
                return self.stop(f"{region} changed during confirmation. No action sent.")
            if self.step == 0:
                self.expected_tiles = tiles(check, (FOCUSED_TILE, RIGHT_TILE))
                if not self.expected_tiles:
                    return self.stop("Cannot distinguish the two Games tiles. No Right sent.")
            elif self.step == 1 and not moved_right(self.expected_tiles, check):
                return self.stop("Games row changed before launch. No Cross sent.")
            if not self.valid(run) or time.monotonic() >= self.expires:
                return self.stop("Picture expired. No action sent.")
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
        # Sample motion before issuing the single-use frame. This does not
        # consume the player's eight seconds or extend the session deadline.
        earlier = None
        if self.step < 2:
            sample = await r.screenshot(960, assist_id=run.assist_id)
            if self.run is not run:
                return {"ok": False, "message": "Assist ended."}
            if not sample or not self.valid(run):
                return self.stop("Fresh picture unavailable. You have control.")
            earlier = thumbnail(sample)
            await asyncio.sleep(.25)
            if self.run is not run:
                return {"ok": False, "message": "Assist ended."}
            if not self.valid(run):
                return self.stop("Connection or picture lost.")
        image = await r.screenshot(960, assist_id=run.assist_id)
        if self.run is not run:
            return {"ok": False, "message": "Assist ended."}
        if not image or not self.valid(run):
            return self.stop("Fresh picture unavailable. You have control.")
        preview = thumbnail(image)
        if earlier is not None and not artwork_only(pixel_delta(earlier, preview)):
            region = change_region(earlier, preview)
            return self.stop(f"{region} changed before preview. You have control.")
        if self.step == 1 and not moved_right(self.expected_tiles, image):
            return self.stop("Could not verify one step right in the Games row. No Cross sent.")
        if self.step == 2 and self.preview is not None:
            delta = pixel_delta(self.preview, preview).crop(FOCUS)
            if sum(delta.histogram()[CHANNEL_DELTA + 1:]) < 8:
                return self.stop("No visible transition after Play Game. You have control.")
        if not self.valid(run):
            return self.stop("Connection or picture lost.")
        self.earlier, self.preview = earlier, preview
        self.frame = secrets.token_urlsafe(16)
        self.expires = min(time.monotonic() + FRAME_LIMIT, self.deadline)
        self.schedule(max(0, self.expires - time.monotonic()))
        return {"ok": True, "message": self.message, "frame": self.frame, "phase": "active",
                "jpeg_b64": base64.b64encode(image).decode("ascii")}
