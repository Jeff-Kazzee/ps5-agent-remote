"""Player-started launch against a fake controller and labelled synthetic pictures."""
import asyncio
import io
import time
import unittest
from unittest.mock import AsyncMock, patch

from PIL import Image, ImageDraw

from assist import (FOCUSED_TILE, RIGHT_TILE, games_picture, matches_preview, moved_right,
                    same_pair, thumbnail, tiles)
from test_input_release import Controller, NEUTRAL, Request, server


def picture(color):
    buf = io.BytesIO()
    Image.new("RGB", (120, 80), color).save(buf, "JPEG")
    return buf.getvalue()


RUNNING = picture("orange")
GAME = "Grand Theft Auto VI"


def games_screen(selected=False, animation=False, overlay=None, icons=None):
    # Synthetic home row. The large tile stays in place as the icons slide.
    screen = Image.new("RGB", (960, 540), "#151b29")
    if icons is None:
        icons = ("blue", "green", "purple") if selected else ("gray", "blue", "green")
    for (x, size), color in zip(((25, 53), (86, 85), (179, 53)), icons):
        screen.paste(color, (x, 63, x + size, 63 + size))
        pad = size // 3
        screen.paste("white", (x + pad, 63 + pad, x + size - pad, 63 + size - pad))
    screen.paste("white", (86, 149, 171, 153))
    screen.paste("white", (90, 170, 370, 188))
    screen.paste("gray", (80, 420, 260, 465))
    if animation:
        screen.paste("orange", (780, 230, 880, 360))
    if overlay:
        screen.paste("red", overlay)
    buf = io.BytesIO()
    screen.save(buf, "JPEG", quality=80)
    return buf.getvalue()


GAMES, SELECTED = games_screen(), games_screen(True)


def lit_row(selected=False, light=0, overlay=None):
    """Synthetic translucent source icon. The target and focus border stay fixed."""
    with Image.open(io.BytesIO(SELECTED if selected else GAMES)) as im:
        x, size = (25, 53) if selected else (86, 85)
        for y in range(size):
            value = 18 + int(light * (1 - y / size))
            im.paste((value, value, value + 5), (x, 63 + y, x + size, 64 + y))
        for corner in (0.26, 0.55):
            for top in (0.26, 0.55):
                im.paste("white", (x + round(size * corner), 63 + round(size * top),
                                   x + round(size * (corner + .19)), 63 + round(size * (top + .19))))
        if overlay:
            im.paste("red", overlay)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=80)
        return buf.getvalue()


def with_squares(base, *points, size=8, color=(180, 195, 210)):
    with Image.open(io.BytesIO(base)) as image:
        for x, y in points:
            image.paste(color, (x, y, x + size, y + size))
        buf = io.BytesIO()
        image.save(buf, "JPEG", quality=80)
        return buf.getvalue()


def welcome_flecks(phase, overlay=None, base=GAMES):
    # Synthetic moving silver marks on a muted background, no console images.
    with Image.open(io.BytesIO(base)) as image:
        image.paste((95, 99, 108), (640, 140, 800, 210))
        draw = ImageDraw.Draw(image)
        for x, y in ((693, 155), (720, 179), (747, 160), (765, 188)):
            x += phase * 9
            draw.polygon([(x, y), (x + 6, y + 3), (x + 1, y + 7)], fill=(170, 174, 183))
        if overlay in ("label", "dark label"):
            ink = (168, 172, 181) if overlay == "label" else (28, 32, 41)
            draw.text((710, 164), "BUY", fill=ink)
        elif overlay:
            image.paste(*overlay)
        buf = io.BytesIO()
        image.save(buf, "JPEG", quality=80)
        return buf.getvalue()


class AssistTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        server.remote = self.remote = server.Remote("fake")
        self.remote.native = self.pad = Controller()
        self.remote.screenshot = AsyncMock(side_effect=[GAMES] * 3 + [SELECTED] * 3 + [RUNNING] * 2)
        self.remote.running_status = lambda: {"status_code": 200, "running-app-name": GAME,
                                              "running-app-titleid": "fake"}
        self.assist = self.remote.assist
        self.owner = object()
        self.addCleanup(self.assist.stop, "test ended")

    async def start(self):
        result = await server.assist_step(Request(title=GAME))
        self.token = result["session"]
        self.assertEqual(self.assist.phase, "waiting")
        self.assertEqual(self.pad.writes, [])
        self.assertNotIn(self.token, str(self.remote.snapshot()))
        server.manual_input(self.owner, dict(type="assist_start", request_id="expired"))
        self.assertEqual(self.assist.phase, "waiting")
        server.manual_input(self.owner, dict(type="assist_start", request_id=self.assist.request_id))
        self.assertEqual(self.assist.phase, "active")

    async def report(self, observation="", frame="", title=GAME):
        return await server.assist_step(Request(session=self.token, observation=observation,
                                                observed_title=title, frame=frame))

    def actions(self):
        return [held for held, _, _ in self.pad.writes if held]

    async def test_other_games_cannot_start_assist(self):
        for title in ("Grand Theft Auto V", "Terraria", "Grand Theft Auto VI Online", ""):
            with self.subTest(title=title):
                result = await server.assist_step(Request(title=title))
                self.assertFalse(result["ok"])
                self.assertEqual(self.assist.phase, "idle")
                self.assertFalse(self.remote.manual_only)
                self.assertEqual(self.pad.writes, [])

    async def test_gta_v_selected_instead_of_vi_never_gets_cross(self):
        await self.start()
        second = await self.report("games_right", (await self.report())["frame"])
        result = await self.report("play_game", second["frame"], "Grand Theft Auto V")
        self.assertFalse(result["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertEqual(self.assist.phase, "ended")

    async def test_launch_needs_three_pictures_and_returns_control(self):
        await self.start()
        first = await self.report()
        self.assertEqual(self.actions(), [])
        second = await self.report("games_right", first["frame"])
        self.assertNotEqual(first["frame"], second["frame"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        third = await self.report("play_game", second["frame"])
        self.assertEqual(self.actions(), [{"RIGHT"}, {"CROSS"}])
        done = await self.report("running", third["frame"])
        self.assertTrue(done["ok"])
        self.assertEqual(done["message"], "Grand Theft Auto VI is open. You have control.")
        self.assertEqual(self.assist.phase, "ended")
        self.assertIsNone(self.remote.inputs)
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertFalse((await self.report("play_game", second["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}, {"CROSS"}])
        self.assertEqual(self.remote.screenshot.await_count, 8)
        self.assertIsNone(self.assist.earlier)

    async def test_source_lighting_survives_both_checks_and_returns_control(self):
        a, b = lit_row(), lit_row(light=48)
        c, d = lit_row(True), lit_row(True, 48)
        self.remote.screenshot = AsyncMock(side_effect=[b, a, b, c, d, c, RUNNING, RUNNING])
        await self.start()
        first = await self.report()
        self.assertEqual(self.actions(), [])
        second = await self.report("games_right", first["frame"])
        self.assertTrue(second["ok"], second.get("message"))
        self.assertEqual(self.actions(), [{"RIGHT"}])
        third = await self.report("play_game", second["frame"])
        self.assertTrue(third["ok"], third.get("message"))
        self.assertTrue((await self.report("running", third["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}, {"CROSS"}])
        self.assertIsNone(self.assist.source)
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_brightening_with_new_banner_aborts_before_right(self):
        a = lit_row()
        banner = lit_row(light=48, overlay=(620, 62, 945, 108))
        self.remote.screenshot = AsyncMock(side_effect=[a, a, banner])
        await self.start()
        first = await self.report()
        stopped = await self.report("games_right", first["frame"])
        self.assertIn("notifications", stopped["message"])
        self.assertFalse((await self.report("games_right", first["frame"]))["ok"])
        self.assertEqual(self.actions(), [])
        self.assertIsNone(self.assist.source)

    async def test_new_keyboard_during_recheck_prevents_right(self):
        await self.start()
        first = await self.report()

        async def prompt(*args, **kwargs):
            self.pad.keyboard_open = True
            return GAMES

        self.remote.screenshot = prompt
        self.assertFalse((await self.report("games_right", first["frame"]))["ok"])
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_consumed_frame_timer_cannot_cancel_the_next_picture(self):
        await self.start()
        first = await self.report()
        deadline = self.assist.deadline
        # The original frame expires during the post-Right settling interval.
        self.assist.expires = time.monotonic() + .45
        self.assist.schedule(.45)
        second = await self.report("games_right", first["frame"])
        self.assertTrue(second["ok"], second.get("message"))
        self.assertEqual(self.assist.deadline, deadline)
        self.assertLessEqual(self.assist.expires, deadline)
        self.assertFalse((await self.report("play_game", first["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])

    async def test_recheck_must_match_the_target_shown_to_the_player(self):
        altered = games_screen(icons=("gray", "blue", (21, 128, 0)))
        self.assertTrue(matches_preview(None, thumbnail(GAMES), thumbnail(altered)))
        self.remote.screenshot = AsyncMock(side_effect=[GAMES, GAMES, altered])
        await self.start()
        result = await self.report("games_right", (await self.report())["frame"])
        self.assertIn("No Right", result["message"])
        self.assertEqual(self.actions(), [])

    async def test_focus_motion_without_tile_displacement_never_gets_cross(self):
        # More than the old eight changed pixels, but still the same game.
        flash = games_screen(overlay=(90, 70, 150, 130))
        self.remote.screenshot = AsyncMock(side_effect=[GAMES] * 3 + [flash] * 2)
        await self.start()
        result = await self.report("games_right", (await self.report())["frame"])
        self.assertIn("No Cross", result["message"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertIsNone(self.assist.expected_tiles)
        self.assertFalse((await self.report("play_game", "late"))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])

    async def test_cross_rechecks_the_icon_even_below_screen_change_threshold(self):
        # This shift is below the general picture threshold but enough to
        # invalidate a match against the original right-hand icon.
        altered = games_screen(icons=("blue", (21, 128, 0), "purple"))
        self.assertTrue(matches_preview(None, thumbnail(SELECTED), thumbnail(altered)))
        self.remote.screenshot = AsyncMock(side_effect=[GAMES] * 3 + [SELECTED] * 2 + [altered])
        await self.start()
        second = await self.report("games_right", (await self.report())["frame"])
        result = await self.report("play_game", second["frame"])
        self.assertIn("No Cross", result["message"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertIsNone(self.assist.expected_tiles)

    async def test_action_focus_move_below_thumbnail_threshold_blocks_cross(self):
        def action_picture(other, x=None):
            with Image.open(io.BytesIO(SELECTED)) as screen:
                if x is not None:
                    screen.paste((180, 195, 210), (x, 90, x + 8, 98))
                screen.paste("gray", (280, 420, 360, 465))
                box = (280, 420, 359, 464) if other else (80, 420, 259, 464)
                ImageDraw.Draw(screen).rectangle(box, outline="white", width=2)
                buf = io.BytesIO()
                screen.save(buf, "JPEG", quality=80)
                return buf.getvalue()

        play, other = action_picture(False), action_picture(True)
        self.assertTrue(matches_preview(None, thumbnail(play), thumbnail(other)))
        moving = [action_picture(False, 800), action_picture(False, 820), action_picture(True, 840)]
        for label, frames in (("confirmation", [play, play, other]), ("preview", [play, other]),
                              ("moving square during confirmation", moving)):
            with self.subTest(during=label):
                self.pad.writes.clear()
                self.remote.screenshot = AsyncMock(side_effect=[GAMES] * 3 + frames)
                await self.start_new()
                result = await self.report("games_right", (await self.report())["frame"])
                if len(frames) == 3:
                    result = await self.report("play_game", result["frame"])
                self.assertFalse(result["ok"])
                self.assertEqual(self.actions(), [{"RIGHT"}])
                self.assertEqual(self.pad.state, NEUTRAL)
                self.assertIsNone(self.remote.inputs)
                self.assertEqual(self.assist.phase, "ended")
                self.assertIsNone(self.assist.controls)

    async def test_duplicate_tiles_stop_before_right(self):
        self.remote.screenshot = AsyncMock(return_value=games_screen(icons=("gray", "blue", "blue")))
        await self.start()
        result = await self.report()
        self.assertNotIn("frame", result)
        self.assertIn("No Right", result["message"])
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_welcome_flecks_require_clear_screen_and_never_prove_movement(self):
        a, b, c = [welcome_flecks(i) for i in range(3)]
        for answer in ("games_right", "unknown", "games_right_clear"):
            with self.subTest(answer=answer):
                await self.start_new()
                self.remote.screenshot = AsyncMock(side_effect=[a, b, c, c, c])
                first = await self.report()
                self.assertTrue(first.get("review_upper"), first["message"])
                self.assertEqual(self.actions(), [])
                result = await self.report(answer, first["frame"])
                self.assertFalse(result["ok"])
                self.assertEqual(self.actions(), [{"RIGHT"}] if answer == "games_right_clear" else [])
                self.assertEqual(self.pad.state, NEUTRAL)

    async def test_welcome_flecks_do_not_hide_new_content(self):
        for overlay in ("label", "dark label", ((168, 172, 181), (705, 169, 717, 181)),
                        ((28, 32, 41), (705, 169, 717, 181)),
                        ("black", (728, 100, 944, 170)), ("white", (721, 175, 730, 184)),
                        ("red", (720, 190, 725, 196)), ("gray", (405, 231, 655, 336)),
                        ("white", (100, 430, 250, 433)), ("white", (180, 78, 222, 90)),
                        ((168, 172, 181), (689, 180, 761, 183))):
            with self.subTest(overlay=overlay):
                await self.start_new()
                self.remote.screenshot = AsyncMock(side_effect=[
                    welcome_flecks(0), welcome_flecks(1), welcome_flecks(2, overlay)])
                first = await self.report()
                self.assertTrue(first.get("review_upper"))
                self.assertFalse((await self.report("games_right_clear", first["frame"]))["ok"])
                self.assertEqual(self.actions(), [])
                self.assertEqual(self.pad.state, NEUTRAL)

    async def test_unexplained_far_row_change_discards_fleck_evidence(self):
        first = welcome_flecks(0, ("black", (835, 65, 913, 121)))
        self.remote.screenshot = AsyncMock(side_effect=[first, welcome_flecks(1), welcome_flecks(2)])
        await self.start()
        preview = await self.report()
        self.assertTrue(preview["review_upper"])
        self.assertIsNone(self.assist.source.flecks)
        self.assertFalse((await self.report("games_right_clear", preview["frame"]))["ok"])
        self.assertEqual(self.actions(), [])

    async def test_half_size_focus_change_still_stops_cross(self):
        def half(shifted):
            with Image.open(io.BytesIO(SELECTED)) as original:
                image = original.resize((480, 270))
            if shifted:
                image.paste((54, 60, 74), (60, 170, 155, 171))
            buf = io.BytesIO()
            image.save(buf, "JPEG", quality=90)
            return buf.getvalue()

        selected = half(False)
        self.remote.screenshot = AsyncMock(side_effect=[GAMES] * 3 + [selected, selected, half(True)])
        await self.start()
        second = await self.report("games_right", (await self.report())["frame"])
        self.assertTrue(second["ok"], second["message"])
        result = await self.report("play_game", second["frame"])
        self.assertIn("Controls changed", result["message"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_no_welcome_motion_exception_for_cross_or_unseen_motion(self):
        await self.start()
        a, b, c = [welcome_flecks(i) for i in range(3)]
        self.remote.screenshot = AsyncMock(side_effect=[a, a, b])
        first = await self.report()
        self.assertFalse((await self.report("games_right", first["frame"]))["ok"])
        self.assertEqual(self.actions(), [])
        await self.start_new()
        selected = welcome_flecks(0, base=SELECTED)
        self.remote.screenshot = AsyncMock(side_effect=[
            a, b, c, selected, selected, welcome_flecks(1, base=SELECTED)])
        first = await self.report()
        second = await self.report("games_right_clear", first["frame"])
        self.assertTrue(second["ok"], second["message"])
        self.assertFalse(second["review_upper"])
        self.assertFalse((await self.report("play_game", second["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])

    async def test_far_row_change_needs_a_clear_latest_picture_before_right(self):
        # Simulate the region reported by 09, without presuming what moved.
        old = games_screen(overlay=(680, 90, 830, 108))
        self.remote.screenshot = AsyncMock(side_effect=[old, GAMES, GAMES, SELECTED, SELECTED])
        await self.start()
        first = await self.report()
        self.assertTrue(first.get("review_upper"), first.get("message"))
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.remote.screenshot.await_count, 2)
        second = await self.report("games_right_clear", first["frame"])
        self.assertTrue(second["ok"], second.get("message"))
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertFalse(second.get("review_upper"))
        self.assertFalse((await self.report("games_right_clear", second["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])

    async def test_uncertainty_or_more_motion_never_releases_right(self):
        alert = games_screen(overlay=(680, 90, 830, 108))
        for answer, check in (("unknown", GAMES), ("games_right", GAMES),
                              ("games_right_clear", alert), ("games_right_clear", None)):
            with self.subTest(answer=answer, missing=check is None):
                self.remote.screenshot = AsyncMock(side_effect=[alert, GAMES, check])
                await self.start_new()
                first = await self.report()
                self.assertTrue(first.get("review_upper"))
                result = await self.report(answer, first["frame"])
                self.assertFalse(result["ok"])
                self.assertEqual(self.assist.phase, "ended")
                self.assertEqual(self.actions(), [])
                self.assertEqual(self.pad.state, NEUTRAL)

    async def test_thin_control_change_after_preview_blocks_right(self):
        # This line disappears in the 96x54 comparison but changes focus below the row.
        shifted = games_screen(overlay=(100, 430, 250, 433))
        self.assertTrue(matches_preview(None, thumbnail(GAMES), thumbnail(shifted)))
        alert = games_screen(overlay=(680, 90, 830, 108))
        for prior, answer in ((GAMES, "games_right"), (alert, "games_right_clear")):
            with self.subTest(answer=answer):
                await self.start_new()
                self.remote.screenshot = AsyncMock(side_effect=[prior, GAMES, shifted, SELECTED, SELECTED])
                first = await self.report()
                result = await self.report(answer, first["frame"])
                self.assertEqual(self.actions(), [])
                self.assertFalse(result["ok"])
                self.assertIn("Controls changed", result["message"])
                self.assertEqual(self.assist.phase, "ended")
                self.assertIsNone(self.assist.controls)
                self.assertEqual(self.pad.state, NEUTRAL)

    async def test_no_review_exception_for_dialog_title_focus_or_cross(self):
        for box in ((395, 240, 605, 315), (92, 168, 305, 185), (100, 70, 145, 120),
                    (98, 431, 138, 454), (800, 12, 860, 30), (500, 60, 940, 140),
                    (670, 166, 855, 180)):
            self.remote.screenshot = AsyncMock(side_effect=[GAMES, games_screen(overlay=box)])
            await self.start_new()
            self.assertNotIn("frame", await self.report())
            self.assertEqual(self.assist.phase, "ended")
            self.assertEqual(self.actions(), [])
        alert = games_screen(True, overlay=(680, 90, 830, 108))
        self.remote.screenshot = AsyncMock(side_effect=[GAMES] * 3 + [SELECTED, alert])
        await self.start_new()
        result = await self.report("games_right", (await self.report())["frame"])
        self.assertNotIn("frame", result)
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.assist.phase, "ended")

    async def test_motion_diagnostic_distinguishes_preview_and_confirmation(self):
        banner = games_screen(overlay=(700, 60, 800, 120))
        self.remote.screenshot = AsyncMock(side_effect=[GAMES, banner])
        await self.start()
        first = await self.report()
        self.assertIn("Upper screen changed before preview", first["message"])
        self.assertTrue(first["review_upper"])
        self.assertFalse((await self.report("games_right", first["frame"]))["ok"])
        self.assertEqual(self.actions(), [])
        self.remote.screenshot = AsyncMock(side_effect=[GAMES, GAMES, banner])
        await self.start_new()
        result = await self.report("games_right", (await self.report())["frame"])
        self.assertIn("Upper screen changed during confirmation", result["message"])
        self.assertEqual(self.assist.view()["message"], result["message"])
        self.assertEqual(self.actions(), [])

    async def test_moving_squares_require_confirmed_icons_and_play_game(self):
        # A tiny square displaced 20px triggered the same stop as live check 08.
        frames = [with_squares(base, (x, 90), (x - 80, 114))
                  for base in (GAMES, SELECTED) for x in (800, 820, 840)]
        self.remote.screenshot = AsyncMock(side_effect=frames + [RUNNING, RUNNING])
        await self.start()
        first = await self.report()
        self.assertTrue(first["ok"], first.get("message"))
        self.assertEqual(self.actions(), [])
        second = await self.report("games_right", first["frame"])
        self.assertTrue(second["ok"], second.get("message"))
        self.assertEqual(self.actions(), [{"RIGHT"}])
        third = await self.report("play_game", second["frame"])
        self.assertTrue(third["ok"], third.get("message"))
        self.assertTrue((await self.report("running", third["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}, {"CROSS"}])
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertIsNone(self.assist.source)

    async def test_square_motion_never_proves_a_move_or_hides_a_banner(self):
        first, shown, check = [with_squares(GAMES, (x, 90)) for x in (800, 820, 840)]
        self.remote.screenshot = AsyncMock(side_effect=[first, shown, check, first, shown])
        await self.start()
        second = await self.report("games_right", (await self.report())["frame"])
        self.assertFalse(second["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.pad.state, NEUTRAL)

        banner = with_squares(games_screen(overlay=(620, 60, 935, 82)), (840, 90))
        self.remote.screenshot = AsyncMock(side_effect=[first, shown, banner])
        await self.start_new()
        result = await self.report("games_right", (await self.report())["frame"])
        self.assertFalse(result["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])

    async def test_repeating_artwork_is_not_a_new_selection(self):
        still, moving = games_screen(), games_screen(animation=True)
        self.remote.screenshot = AsyncMock(side_effect=[still, moving, still, moving, still])
        await self.start()
        result = await self.report("games_right", (await self.report())["frame"])
        self.assertFalse(result["ok"])
        self.assertIn("Games row", result["message"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_repeating_artwork_allows_confirmed_selection_and_launch(self):
        a, b = games_screen(), games_screen(animation=True)
        c, d = games_screen(True), games_screen(True, True)
        self.remote.screenshot = AsyncMock(side_effect=[a, b, a, c, d, c, RUNNING, RUNNING])
        await self.start()
        first = await self.report()
        second = await self.report("games_right", first["frame"])
        third = await self.report("play_game", second["frame"])
        self.assertTrue((await self.report("running", third["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}, {"CROSS"}])
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_new_dialog_over_animation_blocks_cross(self):
        a, b = games_screen(True), games_screen(True, True)
        dialog = games_screen(True, True, (430, 245, 505, 271))
        self.remote.screenshot = AsyncMock(side_effect=[GAMES] * 3 + [a, b, dialog])
        await self.start()
        selected = await self.report("games_right", (await self.report())["frame"])
        result = await self.report("play_game", selected["frame"])
        self.assertFalse(result["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_missing_second_sample_stops_before_step(self):
        self.remote.screenshot = AsyncMock(side_effect=[GAMES, None])
        await self.start()
        self.assertFalse((await self.report())["ok"])
        self.assertEqual(self.assist.phase, "ended")
        self.assertEqual(self.actions(), [])

    async def test_stop_discards_previous_motion_samples(self):
        await self.start()
        frame = (await self.report())["frame"]
        self.assertIsNotNone(self.assist.earlier)
        server.manual_input(self.owner, dict(type="assist_stop", request_id=self.assist.request_id))
        self.assertIsNone(self.assist.earlier)
        self.assertIsNone(self.assist.preview)
        self.assertIsNone(self.assist.source)
        self.assertIsNone(self.assist.expected_tiles)
        self.assertFalse((await self.report("games_right", frame))["ok"])
        self.assertEqual(self.actions(), [])

    async def test_selection_change_before_preview_never_authorizes_input(self):
        self.remote.screenshot = AsyncMock(side_effect=[games_screen(), games_screen(True)])
        await self.start()
        self.assertFalse((await self.report())["ok"])
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.assist.phase, "ended")

    async def test_stop_while_second_sample_is_pending(self):
        await self.start()
        entered = asyncio.Event()

        async def blocked(*args, **kwargs):
            if self.remote.screenshot.await_count == 1:
                return GAMES
            entered.set()
            await asyncio.Event().wait()

        self.remote.screenshot = AsyncMock(side_effect=blocked)
        pending = asyncio.create_task(self.report())
        await asyncio.wait_for(entered.wait(), 2)
        server.manual_input(self.owner, dict(type="assist_stop", request_id=self.assist.request_id))
        self.assertFalse((await asyncio.wait_for(pending, 1))["ok"])
        self.assertEqual(self.actions(), [])
        self.assertIsNone(self.assist.preview)
        self.assertIsNone(self.assist.earlier)
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_unknown_missing_ambiguous_uninstalled_and_dialogs(self):
        for observation in ("unknown", "missing", "ambiguous", "owned", "install", "download",
                            "store", "purchase", "account", "terms", "play_game", "running"):
            with self.subTest(observation=observation):
                self.remote.screenshot = AsyncMock(return_value=GAMES)
                await self.start_new()
                self.assertFalse((await self.report(observation, (await self.report())["frame"]))["ok"])
                self.assertEqual(self.assist.phase, "ended")
                self.assertEqual(self.actions(), [])

    async def start_new(self):
        self.pad.frame_time = time.time()
        self.token = (await server.assist_step(Request(title=GAME)))["session"]
        self.assist.start(self.owner, self.assist.request_id)
        self.assertEqual(self.assist.phase, "active")

    async def test_wrong_title_and_stale_protected_or_changed_frame(self):
        for reason in ("wrong", "expired", "protected", "changed", "wrong_id", "unavailable"):
            with self.subTest(reason=reason):
                self.pad.cant_display = False
                self.remote.screenshot = AsyncMock(side_effect=[GAMES, GAMES, SELECTED if reason == "changed" else None])
                await self.start_new()
                frame = (await self.report())["frame"]
                if reason == "expired":
                    self.assist.expires = 0
                if reason == "protected":
                    self.pad.cant_display = True
                result = await self.report("games_right", "old" if reason == "wrong_id" else frame,
                                           "Other" if reason == "wrong" else GAME)
                self.assertFalse(result["ok"])
                self.assertEqual(self.assist.phase, "ended")
                self.assertEqual(self.actions(), [])

    async def test_dialog_instead_of_play_never_gets_cross(self):
        await self.start()
        second = await self.report("games_right", (await self.report())["frame"])
        self.assertFalse((await self.report("purchase", second["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])

    async def test_timeout_and_session_replacement_reject_delayed_commands(self):
        await self.start()
        first = await self.report()
        old = self.token
        self.assist.schedule(0)
        await asyncio.sleep(.01)
        self.assertEqual(self.assist.phase, "ended")
        await self.start_new()
        self.assertFalse((await server.assist_step(Request(session=old, frame=first["frame"],
                                                           observation="games_right", observed_title=GAME)))["ok"])
        self.assertEqual(self.assist.phase, "active")
        self.assertEqual(self.actions(), [])

    async def test_stop_during_navigation_and_delayed_generic_calls(self):
        await self.start()
        frame = (await self.report())["frame"]
        running = asyncio.create_task(self.report("games_right", frame))
        await self.pad.wait_for({"RIGHT"})
        server.manual_input(self.owner, dict(type="assist_stop", request_id=self.assist.request_id))
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertFalse((await running)["ok"])
        self.assertFalse((await self.report("play_game", frame))["ok"])
        self.assertFalse((await server.press(Request(buttons=["CROSS"])))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])

    async def test_manual_takeover_during_navigation(self):
        await self.start()
        frame = (await self.report())["frame"]
        running = asyncio.create_task(self.report("games_right", frame))
        await self.pad.wait_for({"RIGHT"})
        server.manual_input(self.owner, dict(type="button", action="press", button="L1"))
        await self.pad.wait_for({"L1"})
        self.assertFalse((await running)["ok"])
        self.assertEqual(self.pad.state[0], {"L1"})
        self.assertEqual(self.assist.phase, "ended")

    async def test_manual_takeover_while_awaiting_a_picture(self):
        await self.start()
        entered = asyncio.Event()

        async def delayed(*args, **kwargs):
            entered.set()
            await asyncio.Event().wait()

        self.remote.screenshot = delayed
        waiting = asyncio.create_task(self.report())
        await asyncio.wait_for(entered.wait(), 1)
        server.manual_input(self.owner, dict(type="stick", phase="start", stick="left", x=-1, y=0))
        await self.pad.wait_for(left=(-1, 0))
        self.assertFalse((await waiting)["ok"])
        self.assertFalse((await self.report())["ok"])
        self.assertEqual(self.pad.state[1], (-1, 0))

    async def test_generic_calls_cannot_bypass_assist_or_disconnect(self):
        await self.start()
        for headers in ({}, {"X-Client": "ui"}, {"X-Assist-Id": self.remote.inputs.assist_id}):
            self.assertFalse((await server.press(Request(headers=headers, buttons=["CROSS"])))["ok"])
            self.assertFalse((await server.play(Request(headers=headers, steps=[{"hold": ["CROSS"]}])))["ok"])
            self.assertFalse((await server.text(Request(headers=headers, text="x")))["ok"])
            for name in ("home", "wake", "rest", "disconnect", "connect"):
                self.assertFalse((await server.action(Request(name, headers=headers)))["ok"])
        self.assertEqual(self.actions(), [])
        self.remote.disconnect()
        self.assertEqual(self.assist.phase, "ended")
        self.assertFalse((await self.report())["ok"])

    async def test_no_launch_claim_without_running_title(self):
        for code, name, title_id in ((200, "Grand Theft Auto V", "other"), (200, GAME, ""),
                                     (620, GAME, "fake"), (None, GAME, "fake")):
            with self.subTest(name=name, code=code):
                await self.start_new()
                self.assist.step = 2
                self.remote.screenshot = AsyncMock(return_value=RUNNING)
                self.remote.running_status = lambda: {"status_code": code, "running-app-name": name,
                                                      "running-app-titleid": title_id}
                result = await self.report("running", (await self.report())["frame"])
                self.assertFalse(result["ok"])
                self.assertIn("could not be verified", result["message"])
                self.assertEqual(self.actions(), [])

    async def test_request_cancels_running_sequence_and_blocks_input_before_start(self):
        running = asyncio.create_task(server.press(Request(buttons=["RIGHT", "CROSS"], hold_ms=3000)))
        await self.pad.wait_for({"RIGHT"})
        result = await server.assist_step(Request(title=GAME))
        self.assertTrue(result["ok"])
        self.assertFalse((await asyncio.wait_for(running, 1))["ok"])
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertFalse((await server.press(Request(buttons=["CROSS"])))["ok"])
        server.manual_input(self.owner, dict(type="assist_stop", request_id=self.assist.request_id))
        self.assertFalse((await server.press(Request(buttons=["CROSS"])))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])

    async def test_manual_text_cannot_submit_after_browser_disappears_or_takes_over(self):
        for reason in ("closed", "takeover"):
            with self.subTest(reason=reason):
                await self.start_new()
                self.remote.manual_keys[self.owner] = "manual"
                typed, accepted = asyncio.Event(), asyncio.Event()
                self.pad.keyboard_set_text = lambda text: typed.set()
                self.pad.keyboard_accept = accepted.set
                req = Request(headers={"X-Manual-Key": "manual"}, text="example", submit=True)
                running = asyncio.create_task(server.text(req))
                await asyncio.wait_for(typed.wait(), 1)
                if reason == "closed":
                    self.remote.manual_keys.pop(self.owner)
                    self.remote.release_all(self.owner)
                    self.assertFalse((await server.text(req))["ok"])
                else:
                    server.manual_input(self.owner, dict(type="button", action="press", button="R1"))
                    await self.pad.wait_for({"R1"})
                self.assertFalse((await asyncio.wait_for(running, 1))["ok"])
                self.assertFalse(accepted.is_set())

    async def test_replaced_picture_before_launch_blocks_cross(self):
        await self.start()
        self.remote.screenshot = AsyncMock(side_effect=[GAMES] * 3 + [SELECTED, SELECTED, RUNNING])
        selected = await self.report("games_right", (await self.report())["frame"])
        self.assertFalse((await self.report("play_game", selected["frame"]))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_frame_replay_cannot_confirm_next_action(self):
        await self.start()
        frame = (await self.report())["frame"]
        self.assertTrue((await self.report("games_right", frame))["ok"])
        self.assertFalse((await self.report("play_game", frame))["ok"])
        self.assertEqual(self.actions(), [{"RIGHT"}])
        self.assertEqual(self.assist.phase, "ended")


class PictureGuardTests(unittest.TestCase):
    def test_only_light_behind_the_source_symbol_can_change(self):
        image = lit_row()
        preview, source = games_picture(image, 0)
        expected = tiles(image, (FOCUSED_TILE, RIGHT_TILE))
        bright = lit_row(light=48)
        self.assertFalse(matches_preview(None, preview, thumbnail(bright)))
        self.assertTrue(matches_preview(None, preview, games_picture(bright, 0, source)[0]))
        self.assertTrue(same_pair(expected, tiles(bright, (FOCUSED_TILE, RIGHT_TILE))))
        self.assertFalse(moved_right(expected, bright))
        self.assertTrue(moved_right(expected, lit_row(True, 48)))
        self.assertFalse(moved_right(expected, lit_row(True, 48, overlay=(35, 72, 64, 98))))
        for name, overlay in {
            "symbol": (105, 80, 140, 116),
            "focus border": (86, 149, 171, 154),
            "next tile": (186, 68, 218, 98),
            "banner": (705, 68, 922, 128),
            "title": (180, 139, 290, 158),
            "dialog": (430, 200, 500, 256),
            "play action": (95, 430, 155, 450),
        }.items():
            with self.subTest(name=name):
                current, _ = games_picture(lit_row(light=48, overlay=overlay), 0, source)
                self.assertFalse(matches_preview(None, preview, current))

    def test_both_icons_must_move_one_position(self):
        expected = tiles(GAMES, (FOCUSED_TILE, RIGHT_TILE))
        self.assertTrue(moved_right(expected, SELECTED))
        for icons in (("gray", "green", "purple"), ("blue", "purple", "gray"),
                      ("green", "purple", "red"), ("purple", "gray", "blue"),
                      ("gray", "blue", "green")):
            with self.subTest(icons=icons):
                self.assertFalse(moved_right(expected, games_screen(icons=icons)))

    def test_flat_or_unsupported_picture_cannot_prove_motion(self):
        for size in ((960, 540), (120, 80)):
            buf = io.BytesIO()
            im = Image.new("RGB", size, "blue")
            im.paste("green", (179, 63, 232, 116))
            im.save(buf, "JPEG")
            self.assertIsNone(tiles(buf.getvalue(), (FOCUSED_TILE, RIGHT_TILE)))

    def test_new_changes_remain_blocking_even_with_background_motion(self):
        earlier = thumbnail(games_screen())
        shown = thumbnail(games_screen(animation=True))
        self.assertTrue(matches_preview(earlier, shown, earlier))
        self.assertFalse(matches_preview(None, shown, earlier))
        for name, box in {
            "focus": (90, 144, 160, 150),
            "title": (160, 170, 200, 187),
            "Play Game": (105, 430, 145, 450),
            "small dialog": (490, 260, 516, 277),
            "new detail inside artwork": (810, 260, 850, 280),
            "new detail beside motion": (900, 250, 915, 279),
        }.items():
            with self.subTest(name=name):
                current = thumbnail(games_screen(overlay=box))
                self.assertFalse(matches_preview(earlier, shown, current))

    def test_decoration_requires_matching_prior_motion(self):
        for size in (6, 8, 12, 16, 24):
            with self.subTest(size=size):
                first, shown, check = [with_squares(GAMES, (x, 90), size=size)
                                       for x in (785, 820, 860)]
                preview, ref = games_picture(shown, 0)
                self.assertFalse(matches_preview(None, preview, thumbnail(check)))
                earlier, _ = games_picture(first, 0, ref, sample=True)
                self.assertTrue(matches_preview(None, preview, earlier))
                now, _ = games_picture(check, 0, ref)
                self.assertTrue(matches_preview(earlier, preview, now))
                # A new session with the same picture has no motion history.
                fresh, other = games_picture(shown, 0)
                self.assertFalse(matches_preview(None, fresh, games_picture(check, 0, other)[0]))

    def test_square_exceptions_do_not_cover_controls_or_new_content(self):
        start = with_squares(GAMES, (800, 90))
        preview, ref = games_picture(with_squares(GAMES, (820, 90)), 0)
        earlier, _ = games_picture(start, 0, ref, sample=True)
        for label, picture in {
            "appeared": with_squares(GAMES, (820, 90), (860, 90)),
            "disappeared": GAMES,
            "different color": with_squares(GAMES, (860, 90), color="white"),
            "different size": with_squares(GAMES, (860, 90), size=14),
            "banner": with_squares(games_screen(overlay=(620, 60, 940, 84)), (860, 90)),
            "dialog": with_squares(games_screen(overlay=(390, 240, 664, 360)), (860, 90)),
            "action": with_squares(games_screen(overlay=(110, 425, 200, 450)), (860, 90)),
            "selection": with_squares(SELECTED, (860, 90)),
        }.items():
            with self.subTest(label=label):
                self.assertFalse(matches_preview(earlier, preview, games_picture(picture, 0, ref)[0]))

    def test_never_learn_motion_on_controls_or_the_selected_tiles(self):
        for x, y, side in ((85, 90, 8), (185, 90, 8), (620, 20, 8), (620, 170, 8),
                           (425, 265, 8), (100, 430, 8), (800, 90, 32)):
            with self.subTest(x=x, y=y, side=side):
                preview, ref = games_picture(with_squares(GAMES, (x, y), size=side), 0)
                sample = with_squares(GAMES, (x + 42, y), size=side)
                earlier, _ = games_picture(sample, 0, ref, sample=True)
                self.assertFalse(matches_preview(None, preview, earlier))
                self.assertFalse(ref.moving)

    def test_one_pixel_is_never_a_blanket_exception(self):
        base = Image.new("RGB", (96, 54))
        for point, allowed in [((78, 27), True), ((17, 9), False), ((46, 31), False)]:
            with self.subTest(point=point):
                other = base.copy()
                other.putpixel(point, (37, 0, 0))
                self.assertFalse(matches_preview(base, base, other))
                self.assertEqual(matches_preview(base, other, base), allowed)

    def test_large_motion_and_repeating_control_changes_are_blocked(self):
        original = thumbnail(games_screen())
        for box in ((720, 190, 960, 390), (90, 420, 150, 455)):
            other = thumbnail(games_screen(overlay=box))
            self.assertFalse(matches_preview(original, other, original))
