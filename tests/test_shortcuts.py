"""Save, run and stop one-click moves with a recording controller, no network or PS5.

    python -m unittest discover -s tests -p test_shortcuts.py -v
"""
import asyncio
import json
import unittest
from unittest.mock import patch

from test_input_release import Controller, NEUTRAL, Request, ZERO, server

FILE = server.Shortcuts.__init__.__globals__["FILE"]
WHEEL = [{"hold": ["L1"], "ms": 40}, {"hold": ["L1"], "right": [1, 0], "ms": 40}, {"ms": 10}]
LONG = [{"hold": ["L1"], "ms": 5000}]


class ShortcutTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        FILE.unlink(missing_ok=True)
        self.start()

    def start(self):
        server.remote = self.remote = server.Remote("fake")
        self.remote.native = self.pad = Controller()
        self.play("GAME1", "Terraria")

    def play(self, title_id, name):
        self.remote.status = {"running-app-titleid": title_id, "running-app-name": name}

    async def save(self, name="Rifle", steps=WHEEL):
        req = Request(name=None)
        req.body, req.method = {"name": name, "steps": steps}, "POST"
        return await server.shortcuts(req)

    async def socket(self):
        req = Request()
        req.ready = asyncio.get_running_loop().create_future()
        task = asyncio.create_task(server.ws(req))
        self.addCleanup(task.cancel)
        sock = await asyncio.wait_for(req.ready, 2)
        self.addAsyncCleanup(sock.close)
        return sock

    async def told(self, sock):
        """The page's next shortcut report."""
        async with asyncio.timeout(2):
            while True:
                for message in sock.sent:
                    if message["type"] == "shortcut":
                        sock.sent.remove(message)
                        return message
                await asyncio.sleep(0.005)

    async def test_one_click_plays_the_whole_move_and_lets_go(self):
        await self.save()
        sock = await self.socket()
        sock.inbox.put_nowait({"type": "shortcut", "name": "Rifle", "seq": 1})
        self.assertEqual(await self.told(sock), {"type": "shortcut", "name": "Rifle", "ok": True, "error": ""})
        states = [s for i, s in enumerate(self.pad.writes) if s != self.pad.writes[i - 1] or not i]
        self.assertEqual(states, [(frozenset({"L1"}), ZERO, ZERO), (frozenset({"L1"}), ZERO, (1.0, 0.0)), NEUTRAL])
        self.assertIsNone(self.remote.inputs)

    async def test_home_from_the_page_cuts_a_running_move_short(self):
        await self.save(steps=LONG)
        sock = await self.socket()
        sock.inbox.put_nowait({"type": "shortcut", "name": "Rifle", "seq": 1})
        await self.pad.wait_for({"L1"})
        key = {"X-Manual-Key": self.remote.manual_keys[sock]}
        self.pad.go_home = lambda: None
        self.assertTrue((await server.action(Request("home", headers=key)))["ok"])
        self.assertFalse((await self.told(sock))["ok"])

    async def test_a_ps5_that_never_names_the_game_keeps_one_list(self):
        self.remote.status = {"status_code": 200}
        await self.save()
        self.assertEqual(self.remote.snapshot()["shortcuts"], ["Rifle"])
        self.remote.status = {"status_code": 620}  # Rest mode.
        self.assertEqual(self.remote.snapshot()["shortcuts"], [])
        self.play("GAME1", "Terraria")
        self.assertEqual(self.remote.snapshot()["shortcuts"], [])
        self.remote.status = {"status_code": 200}  # This one does name games, so it is at Home.
        self.assertEqual(self.remote.snapshot()["title_id"], "")

    async def test_a_few_lost_status_replies_keep_the_shortcuts(self):
        await self.save()
        with patch.object(server.ddp, "status", create=True, side_effect=[dict(self.remote.status)] + [None] * 4):
            for expected in (["Rifle"],) * 4 + ([],):
                await self.remote.refresh_status()
                self.assertEqual(self.remote.snapshot()["shortcuts"], expected)

    async def test_any_press_stop_or_lost_page_ends_a_running_move(self):
        await self.save(steps=LONG)
        for stop in ("press", "release_all", "global", "close"):
            with self.subTest(stop):
                sock = await self.socket()
                sock.inbox.put_nowait({"type": "shortcut", "name": "Rifle", "seq": 1})
                await self.pad.wait_for({"L1"})
                if stop == "press":
                    sock.inbox.put_nowait({"type": "button", "button": "CROSS", "action": "press", "seq": 2})
                    await self.pad.wait_for({"CROSS"})
                    sock.inbox.put_nowait({"type": "button", "button": "CROSS", "action": "release", "seq": 3})
                elif stop == "release_all":
                    sock.inbox.put_nowait({"type": "release_all", "seq": 2})
                elif stop == "global":
                    await server.action(Request("release"))
                else:
                    await sock.close()
                await self.pad.wait_for()
                if stop != "close":
                    self.assertEqual((await self.told(sock))["error"], "Stopped.")

    async def test_a_click_replaces_the_agent_and_blocks_it_while_running(self):
        await self.save(steps=LONG)
        agent = asyncio.create_task(server.play(Request(steps=[{"hold": ["R2"], "ms": 5000}])))
        await self.pad.wait_for({"R2"})
        sock = await self.socket()
        sock.inbox.put_nowait({"type": "shortcut", "name": "Rifle", "seq": 1})
        await self.pad.wait_for({"L1"})
        self.assertFalse((await agent)["ok"])
        self.assertEqual((await server.press(Request(buttons=["CROSS"])))["error"], "Controller busy.")

    async def test_shortcuts_belong_to_one_game_and_survive_a_restart(self):
        await self.save()
        self.start()
        self.assertEqual(self.remote.snapshot()["shortcuts"], ["Rifle"])
        self.play("GAME2", "Other")
        self.assertEqual(self.remote.snapshot()["shortcuts"], [])
        sock = await self.socket()
        sock.inbox.put_nowait({"type": "shortcut", "name": "Rifle", "seq": 1})
        self.assertFalse((await self.told(sock))["ok"])
        self.assertEqual(self.pad.writes, [])
        self.play("", "")
        self.assertIn("Open the game first", (await self.save())["error"])

    async def test_bad_moves_are_refused_and_empty_steps_remove(self):
        for steps in (None, "x", [1], [{"hold": "L1"}], [{"hold": ["BUY"]}], [{"left": [1]}],
                      [{"right": [float("nan"), 0]}], [{"ms": "soon"}], [{"ms": 9000}] * 4, [{"ms": 15000}]):
            with self.subTest(steps=steps):
                self.assertFalse((await self.save(steps=steps))["ok"])
        for name in ("", "  ", "x" * 25):
            self.assertFalse((await self.save(name))["ok"])
        self.assertFalse(FILE.exists())
        self.assertFalse((await self.save(steps=[]))["ok"])
        await self.save()
        late = Request()
        late.body, late.method = {"name": "Rifle", "steps": [], "title_id": "GAME2"}, "POST"
        self.assertFalse((await server.shortcuts(late))["ok"])  # Meant for the game before.
        self.assertEqual((await self.save(steps=[]))["shortcuts"], {})
        self.assertEqual(json.loads(FILE.read_text())["GAME1"]["shortcuts"], {})

    async def test_an_unreadable_file_is_never_written_over(self):
        for text in ("{broken", "[]", '{"GAME1": []}', '{"GAME1": {"shortcuts": {"Rifle": [1]}}}'):
            FILE.write_text(text)
            self.start()
            self.assertEqual(self.remote.snapshot()["shortcuts"], [])
            self.assertFalse((await self.save())["ok"])
            self.assertEqual(FILE.read_text(), text)


if __name__ == "__main__":
    unittest.main()
