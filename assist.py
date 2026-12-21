"""Player-started, two-action Games-row route. The MCP client supplies vision."""
from __future__ import annotations

import asyncio
import base64
import io
import secrets
import time
from dataclasses import dataclass

from PIL import Image, ImageChops, ImageFilter, ImageStat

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


# Regions in the 96 x 54 Games thumbnail. Never mask the selection, title,
# center (dialogs), or lower controls. Check small decorations separately.
ARTWORK = (72, 19, 96, 39)
FOCUS = (6, 5, 37, 16)
FAR_ROW = (48, 5, 96, 16)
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


def confined_to(delta, box):
    # The region check classifies motion. It never edits the player picture.
    mask = delta.point(lambda v: 255 if v > CHANNEL_DELTA else 0)
    if mask.histogram()[255] > MAX_MOTION:
        return False
    mask.paste(0, box)
    return mask.getbbox() is None


def artwork_only(delta):
    # A count alone could allow a small prompt or a changed selection.
    return confined_to(delta, ARTWORK)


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


def compensate_light(before, current, *, icon=False):
    """Remove smooth brightness drift behind a high-contrast source icon.

    Center the signed difference at 128. Subtract only its low-frequency
    luminance component, leaving edges and color changes for comparison.
    Never apply this correction to the destination game.
    """
    if pixel_delta(before, current).getextrema()[1] > 3 * CHANNEL_DELTA:
        return current
    if min(ImageStat.Stat(i.convert("L")).stddev[0] for i in (before, current)) < 40:
        return current
    offset = ImageChops.subtract(current, before, offset=128).convert("L")
    smooth = offset.filter(ImageFilter.GaussianBlur(1 if icon else 2))
    corrected = ImageChops.subtract(current, smooth.convert("RGB"), offset=128)
    # Small cross-size signatures are subject to rounding and resampling.
    # On same-size pictures require a tighter fit before adjusting anything.
    if not icon and tile_error(before, corrected) > MAX_TILE_ERROR / 2:
        return current
    return corrected


def same_pair(expected, current):
    if not expected or not current:
        return False
    source, target = expected
    other, game = current
    if tile_error(target, game) > MAX_TILE_ERROR:
        return False
    if tile_error(source, other) <= MAX_TILE_ERROR:
        return True
    corrected = compensate_light(source, other, icon=True)
    return tile_error(source, corrected) <= MAX_TILE_ERROR and not changed(source, corrected)


# Full-size coordinates, away from the selected tiles, title and lower controls.
DECORATIONS = (390, 50, 950, 155)


@dataclass
class GamesReference:
    icon: Image.Image
    strip: Image.Image
    moving: tuple = ()


def square_moves(shown, other, known):
    """Match isolated, solid squares exchanging places with plain background.

    At preview time (known is None) remember where each square is in the
    picture shown to the player. A recheck can only move those same squares.
    Any unexplained shape leaves the original screen comparison in force.
    """
    if known is not None and not known:
        return []
    # JPEG color can bleed over a square's edge. Locate the outline in
    # luminance, then compare both fills and the visible background in RGB.
    delta = ImageChops.difference(shown.convert("L"), other.convert("L"))
    mask = delta.point(lambda v: 255 if v > CHANNEL_DELTA else 0)
    old, new = [], []
    while bounds := mask.getbbox():
        if len(old) + len(new) >= 8:
            return []
        y = bounds[1]
        row = mask.crop((0, y, mask.width, y + 1)).tobytes()
        x = row.index(255)
        side = row.find(b"\x00", x) - x
        if not 6 <= side <= 24 or min(x, y, mask.width - x - side, mask.height - y - side) < 5:
            return []
        box = (x, y, x + side, y + side)
        if mask.crop(box).getextrema()[0] == 0:
            return []
        # Require a uniform fill, with a plain matching surround. An outlined
        # focus border, text, badge on a tile or banner is not background.
        patch = (x - 5, y - 5, x + side + 5, y + side + 5)
        a, b = shown.crop(patch), other.crop(patch)
        solid = [max(ImageStat.Stat(im).stddev) < 9 for im in (a, b)]
        if solid.count(True) != 1:
            return []
        blank, filled = (b, a) if solid[1] else (a, b)
        middle = (7, 7, side + 3, side + 3)
        if max(ImageStat.Stat(filled.crop(middle)).stddev) > 12:
            return []
        filled.paste(blank.crop((3, 3, side + 7, side + 7)), (3, 3))
        if changed(filled, blank):
            return []
        (old if solid[1] else new).append(box)
        mask.paste(0, box)

    if len(old) != len(new) or (known is not None and not set(old).issubset(known)):
        return []
    moves = []
    for src in old:
        for dst in new:
            if (src[2] - src[0] == dst[2] - dst[0]
                    and tile_error(shown.crop(src), other.crop(dst)) <= 12
                    and tile_error(other.crop(src), shown.crop(dst)) <= 12):
                new.remove(dst)
                moves.append((src, dst))
                break
        else:
            return []
    return moves


def games_picture(jpeg, step, reference=None, *, sample=False):
    """Normalize verified decoration motion only in the comparison copy."""
    if step >= 2:
        return thumbnail(jpeg), None
    with Image.open(io.BytesIO(jpeg)) as image:
        screen = image.convert("RGB").resize((960, 540))
    x, y, right, bottom = FOCUSED_TILE if step == 0 else LEFT_TILE
    box = x + 2, y + 2, right - 2, bottom - 2
    source = GamesReference(screen.crop(box), screen.crop(DECORATIONS))
    if reference is not None:
        screen.paste(compensate_light(reference.icon, source.icon), box)
        moves = square_moves(reference.strip, source.strip, None if sample else reference.moving)
        if sample:
            reference.moving = tuple(src for src, _ in moves)
        for pair in moves:
            for rect in pair:
                screen.paste(reference.strip.crop(rect),
                             (DECORATIONS[0] + rect[0], DECORATIONS[1] + rect[1]))
    return screen.resize((96, 54)), source


def action_area(jpeg):
    """Keep thin focus outlines that disappear in the 96 x 54 thumbnail."""
    with Image.open(io.BytesIO(jpeg)) as image:
        screen = image.convert("RGB").resize((480, 270))
    # The regular check still validates any motion inside the artwork.
    screen.paste(0, tuple(v * 5 for v in ARTWORK))
    return screen.crop((0, 80, 480, 270))  # Below the Games row.


def moved_right(expected, jpeg):
    # Both transfers must match. A flashing highlight or a changed background
    # cannot by itself show that the intended neighbor is now selected.
    current = tiles(jpeg, (LEFT_TILE, FOCUSED_TILE))
    return same_pair(expected, current)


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
        self.expected_tiles = self.source = self.controls = None
        self.review_upper = False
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
        self.expected_tiles = self.source = self.controls = None
        self.review_upper = False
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
        self.update("waiting", "Turn on Live view at Games. Wait for notifications to clear "
                    "before choosing Start Assist.")
        self.schedule(TIME_LIMIT)
        return {"ok": True, "session": self.client, "message": self.message}

    def start(self, sock, request_id):
        if request_id != self.request_id or self.phase != "waiting":
            return
        r = self.remote
        if (not r.connected() or r.native.cant_display or r.native.keyboard_open
                or not 0 <= time.time() - r.native.frame_time <= 2):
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
                and not r.native.keyboard_open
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
            expected = "games_right_clear" if self.review_upper else STEPS[self.step]
            if body.get("observation") != expected:
                return self.stop("Expected screen not confirmed. You have control.")
            self.frame = None
            # Recheck immediately before input. No generic button is accepted.
            check = await r.screenshot(960, assist_id=run.assist_id)
            if self.run is not run:
                return {"ok": False, "message": "Assist ended."}
            if not check or not self.valid(run):
                return self.stop("Fresh picture unavailable. No action sent.")
            current, _ = games_picture(check, self.step, self.source)
            if not matches_preview(self.earlier, self.preview, current):
                region = change_region(self.preview, current)
                hint = " Check for notifications." if region == "Upper screen" else ""
                return self.stop(f"{region} changed during confirmation. No action sent.{hint}")
            if self.step == 0:
                confirmed = tiles(check, (FOCUSED_TILE, RIGHT_TILE))
                if not same_pair(self.expected_tiles, confirmed):
                    return self.stop("Cannot verify the same two Games tiles. No Right sent.")
                if self.controls is None or changed(self.controls, action_area(check)):
                    return self.stop("Controls changed during confirmation. No Right sent.")
            elif self.step == 1:
                if not moved_right(self.expected_tiles, check):
                    return self.stop("Games row changed before launch. No Cross sent.")
                if self.controls is None or changed(self.controls, action_area(check)):
                    return self.stop("Controls changed before launch. No Cross sent.")
            if not self.valid(run) or time.monotonic() >= self.expires:
                return self.stop("Picture expired. No action sent.")
            if self.step == 2:
                status = await asyncio.to_thread(r.running_status)
                if self.run is not run:
                    return {"ok": False, "message": "Assist ended."}
                if (not self.valid(run) or time.monotonic() >= self.expires or not status
                        or status.get("status_code") != 200
                        or status.get("running-app-name") != TITLE or not status.get("running-app-titleid")):
                    return self.stop("Launch could not be verified. You have control.")
                self.stop(f"{TITLE} is open. You have control.")
                return {"ok": True, "phase": "ended", "message": self.message}
            key = ("RIGHT", "CROSS")[self.step]
            # This picture has now been consumed. Its eight-second timer
            # must not cancel the next capture. Keep the absolute deadline.
            self.schedule(max(0, self.deadline - time.monotonic()))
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
        sample = None
        if self.step < 2:
            sample = await r.screenshot(960, assist_id=run.assist_id)
            if self.run is not run:
                return {"ok": False, "message": "Assist ended."}
            if not sample or not self.valid(run):
                return self.stop("Fresh picture unavailable. You have control.")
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
        preview, source = games_picture(image, self.step)
        earlier = games_picture(sample, self.step, source, sample=True)[0] if sample else None
        self.review_upper = False
        if earlier is not None:
            delta = pixel_delta(earlier, preview)
            if not artwork_only(delta):
                # A change before the first preview is not a change to a picture
                # the player has approved. Only offer review for the far row.
                if self.step != 0 or not confined_to(delta, FAR_ROW):
                    region = change_region(earlier, preview)
                    return self.stop(f"{region} changed before preview. You have control.")
                self.review_upper = True
                # Discard the earlier sample as evidence of permitted animation.
                earlier = None
                source.moving = ()
        if self.step == 0:
            self.expected_tiles = tiles(image, (FOCUSED_TILE, RIGHT_TILE))
            if not self.expected_tiles:
                return self.stop("Cannot distinguish the two Games tiles. No Right sent.")
            self.controls = action_area(image)
            if self.review_upper:
                pair = tiles(sample, (FOCUSED_TILE, RIGHT_TILE))
                if not same_pair(self.expected_tiles, pair) or changed(action_area(sample), self.controls):
                    return self.stop("Games changed before preview. No Right sent.")
                self.update("active", "Upper screen changed before preview. Check the whole picture. "
                            "Stop for any banner or prompt.")
        if self.step == 1:
            if not moved_right(self.expected_tiles, image):
                return self.stop("Could not verify one step right in the Games row. No Cross sent.")
            self.controls = action_area(image)
            if changed(action_area(sample), self.controls):
                return self.stop("Controls changed before preview. No Cross sent.")
        if self.step == 2 and self.preview is not None:
            delta = pixel_delta(self.preview, preview).crop(FOCUS)
            if sum(delta.histogram()[CHANNEL_DELTA + 1:]) < 8:
                return self.stop("No visible transition after Play Game. You have control.")
        if not self.valid(run):
            return self.stop("Connection or picture lost.")
        self.earlier, self.preview = earlier, preview
        self.source = source
        self.frame = secrets.token_urlsafe(16)
        self.expires = min(time.monotonic() + FRAME_LIMIT, self.deadline)
        self.schedule(max(0, self.expires - time.monotonic()))
        return {"ok": True, "message": self.message, "frame": self.frame, "phase": "active",
                "review_upper": self.review_upper, "jpeg_b64": base64.b64encode(image).decode("ascii")}
