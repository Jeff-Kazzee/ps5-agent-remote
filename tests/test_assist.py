"""Player-started launch against a fake controller and labelled synthetic pictures."""
import asyncio
import io
import time
import unittest
from unittest.mock import AsyncMock, patch

from PIL import Image

from test_input_release import Controller, NEUTRAL, Request, server


def picture(color):
    buf = io.BytesIO()
    Image.new("RGB", (120, 80), color).save(buf, "JPEG")
    return buf.getvalue()


GAMES, SELECTED, RUNNING = map(picture, ("blue", "green", "orange"))
GAME = "Grand Theft Auto VI"


class AssistTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        server.remote = self.remote = server.Remote("fake")
        self.remote.native = self.pad = Controller()
        self.remote.screenshot = AsyncMock(side_effect=[GAMES, GAMES, SELECTED, SELECTED, RUNNING, RUNNING])
        self.remote.running_status = lambda: {"running-app-name": GAME, "running-app-titleid": "fake"}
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
        self.assertEqual(self.remote.screenshot.await_count, 6)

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
                self.remote.screenshot = AsyncMock(side_effect=[GAMES, SELECTED if reason == "changed" else None])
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
        for name, title_id in (("Grand Theft Auto V", "other"), (GAME, "")):
            with self.subTest(name=name):
                await self.start_new()
                self.assist.step = 2
                self.remote.screenshot = AsyncMock(return_value=RUNNING)
                self.remote.running_status = lambda: {"running-app-name": name, "running-app-titleid": title_id}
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
        self.remote.screenshot = AsyncMock(side_effect=[GAMES, GAMES, SELECTED, RUNNING])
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
