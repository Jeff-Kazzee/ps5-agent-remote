"""Pip against a stand-in for Claude Code, with a recording controller. No network, account or PS5.

    python -m unittest discover -s tests -p test_helper.py -v
"""
import asyncio
import os
import sys
import unittest
from unittest.mock import patch

from test_input_release import Controller, HOME, NEUTRAL, Request, server

# Answers like Claude Code's stream-json mode: one tool call, then a reply. "slow" waits to be interrupted.
FAKE = r'''
import json, sys
def out(**message): print(json.dumps(message), flush=True)
def said(**block): out(type="assistant", message={"content": [block]})
print("not json", flush=True)
for line in sys.stdin:
    message = json.loads(line)
    if message["type"] == "control_request":
        out(type="result", subtype="error_during_execution", is_error=True)
        continue
    text = message["message"]["content"][0]["text"]
    said(type="text", text="On it!")
    said(type="tool_use", name="mcp__ps5__ps5_play", input={})
    if text == "slow": continue
    if text == "stuck": sys.stdin.readline(); sys.stdin.read()
    if text == "crash": sys.exit(1)
    if text == "signed out": out(type="result", subtype="success", is_error=True, result="Not logged in")
    else:
        said(type="text", text="Rifle is out.")
        out(type="result", subtype="success", is_error=False, result="Rifle is out.")
'''
MOVE = [{"hold": ["L1"], "ms": 5000}]


class HelperTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        os.makedirs(os.path.join(HOME.name, "helper"), exist_ok=True)
        server.remote = self.remote = server.Remote("fake")
        self.remote.native = self.pad = Controller()
        self.pip = self.remote.helper
        self.real_command = self.pip.command
        self.pip.command = lambda: [sys.executable, "-c", FAKE]
        self.addAsyncCleanup(self.close)

    async def close(self):
        process = self.pip.process
        self.pip.kill()
        if process:
            await process.wait()

    async def until(self, ready):
        async with asyncio.timeout(10):
            while not ready():
                await asyncio.sleep(0.01)

    def say(self, kind, **data):
        server.manual_input(None, {"type": kind, **data})

    def as_pip(self):
        return {"X-Client": "helper", "X-Helper-Key": self.pip.key}

    async def page(self):
        req = Request()
        req.ready = asyncio.get_running_loop().create_future()
        task = asyncio.create_task(server.ws(req))
        self.addCleanup(task.cancel)
        sock = await asyncio.wait_for(req.ready, 2)
        self.addAsyncCleanup(sock.close)
        return sock

    def texts(self):
        return [message["text"] for message in self.pip.messages]

    async def start(self, text):
        self.say("helper_on")
        self.say("helper_ask", text=text)
        await self.until(lambda: self.pip.doing == "Making a move" or self.pip.phase == "idle")

    async def test_off_until_the_player_turns_it_on(self):
        self.say("helper_ask", text="rifle")
        self.assertEqual((self.pip.phase, self.texts()), ("off", []))
        self.assertFalse((await server.press(Request(headers=self.as_pip(), buttons=["CROSS"])))["ok"])
        self.assertEqual(self.pad.writes, [])

    async def test_talks_and_keeps_one_process_for_the_next_ask(self):
        await self.start("rifle")
        await self.until(lambda: self.pip.phase == "idle")
        self.assertEqual(self.texts()[1:], ["rifle", "On it!", "Rifle is out."])
        process = self.pip.process
        self.say("helper_ask", text="again")
        await self.until(lambda: self.texts().count("Rifle is out.") == 2)
        self.assertIs(self.pip.process, process)
        self.assertEqual(self.remote.snapshot()["helper"]["total"], 7)

    async def test_stop_lets_go_at_once_and_refuses_what_is_still_coming(self):
        await self.start("slow")
        move = asyncio.create_task(server.play(Request(headers=self.as_pip(), steps=MOVE)))
        await self.pad.wait_for({"L1"})
        self.say("helper_stop")
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertFalse((await move)["ok"])
        writes = len(self.pad.writes)
        for late in (server.press(Request(headers=self.as_pip(), buttons=["CROSS"])),
                     server.action(Request("home", headers=self.as_pip())),
                     server.action(Request("wake", headers=self.as_pip()))):
            self.assertFalse((await late)["ok"])
        self.assertEqual(len(self.pad.writes), writes)
        await self.until(lambda: self.pip.phase == "idle")
        self.assertEqual(self.texts()[-1], "Okay, I stopped.")

    async def test_presses_nothing_while_the_picture_is_hidden(self):
        await self.start("slow")
        move = asyncio.create_task(server.play(Request(headers=self.as_pip(), steps=[
            {"hold": ["L1"], "ms": 100}, {"hold": ["CROSS"], "ms": 100}])))
        await self.pad.wait_for({"L1"})
        self.pad.cant_display = True  # A video app opened in the middle of the move.
        self.assertIn("hiding this picture", (await move)["error"])
        self.assertEqual(self.pad.state, NEUTRAL)
        writes = len(self.pad.writes)
        for send in (server.press(Request(headers=self.as_pip(), buttons=["CROSS"])),
                     server.text(Request(headers=self.as_pip(), text="cats"))):
            self.assertIn("hiding this picture", (await send)["error"])
        self.assertEqual(len(self.pad.writes), writes)
        homes = []
        self.pad.go_home = lambda: homes.append(1)
        self.assertTrue((await server.action(Request("home", headers=self.as_pip())))["ok"])
        self.assertEqual(homes, [1])
        self.assertTrue((await server.press(Request(buttons=["CROSS"])))["ok"])  # The player still can.
        other = Request(headers={"X-Client": "agent"}, buttons=["CROSS"])
        self.assertTrue((await server.press(other))["ok"])  # So can an outside agent.

    async def test_any_press_by_the_player_stops_it(self):
        await self.start("slow")
        move = asyncio.create_task(server.play(Request(headers=self.as_pip(), steps=MOVE)))
        await self.pad.wait_for({"L1"})
        self.say("button", button="CROSS", action="press")
        await self.pad.wait_for({"CROSS"})
        self.assertFalse((await move)["ok"])
        self.assertIn("You took over, so I stopped.", self.texts())

    async def test_acting_on_the_page_stops_it_while_it_only_thinks(self):
        sock = await self.page()
        key = {"X-Manual-Key": self.remote.manual_keys[sock]}
        self.pad.go_home = lambda: None
        for act in ("press", "stick", "home", "shortcut"):
            with self.subTest(act):
                await self.start("slow")
                self.assertIsNone(self.remote.inputs)
                if act == "press":
                    server.manual_input(sock, {"type": "button", "button": "CIRCLE", "action": "tap"})
                elif act == "stick":
                    server.manual_input(sock, {"type": "stick", "stick": "left", "x": 1, "y": 0, "phase": "start"})
                elif act == "home":
                    self.assertTrue((await server.action(Request("home", headers=key)))["ok"])
                else:
                    with patch.object(self.remote.shortcuts, "of", return_value={"Rifle": [{"hold": ["L1"], "ms": 10}]}):
                        server.manual_input(sock, {"type": "shortcut", "name": "Rifle"})
                self.assertNotEqual(self.pip.phase, "working")
                self.assertEqual(self.texts()[-1], "You took over, so I stopped.")
                self.assertFalse((await server.screen(Request(headers=self.as_pip())))["ok"])
                await self.until(lambda: self.pip.phase == "idle")
                self.remote.release_all()

    async def test_closing_the_last_page_stops_it(self):
        first, last = await self.page(), await self.page()
        await self.start("slow")
        await first.close()
        await self.until(lambda: len(self.remote.browser_seqs) == 1)
        self.assertEqual(self.pip.phase, "working")
        await last.close()
        await self.until(lambda: self.pip.phase != "working")

    async def test_nothing_left_from_an_ended_process_can_act_in_the_next_job(self):
        self.pip.command = self.real_command
        with patch("shutil.which", return_value="claude"):
            self.pip.command()
            old = self.as_pip()
            self.pip.kill()
            self.pip.command()
        self.pip.phase = "working"
        self.assertFalse((await server.press(Request(headers=old, buttons=["CROSS"])))["ok"])
        self.assertTrue((await server.press(Request(headers=self.as_pip(), buttons=["CROSS"])))["ok"])

    async def test_an_unresponsive_or_crashed_brain_never_blocks_the_next_ask(self):
        with patch.dict(self.pip.stop.__func__.__globals__, STOP_S=0.1):
            await self.start("stuck")
            self.say("helper_stop")
            await self.until(lambda: self.pip.phase == "idle")
        self.assertIsNone(self.pip.process)
        self.say("helper_ask", text="crash")
        await self.until(lambda: "Claude Code stopped by itself. Ask me again." in self.texts())
        self.say("helper_ask", text="rifle")
        await self.until(lambda: self.texts()[-1] == "Rifle is out.")

    async def test_problems_are_explained(self):
        await self.start("signed out")
        await self.until(lambda: self.pip.phase == "idle")
        self.assertEqual(self.texts()[-1], "Claude Code says: Not logged in")
        self.pip.kill()
        self.pip.command = self.real_command
        with patch("shutil.which", return_value=None):
            self.say("helper_ask", text="rifle")
            await self.until(lambda: self.pip.phase == "idle")
            self.assertIn("need Claude Code", self.texts()[-1])
            self.say("helper_off")
            self.say("helper_on")
            await self.until(lambda: len(self.texts()) == 2)
        self.assertIn("need Claude Code", self.texts()[-1])

    async def test_assist_stops_it_and_the_player_can_ask_again_afterwards(self):
        await self.start("slow")
        self.remote.assist.request("Terraria")
        self.assertNotEqual(self.pip.phase, "working")
        await self.until(lambda: self.pip.phase == "idle")
        self.say("helper_ask", text="slow")
        self.assertIn("Assist Mode is on", self.texts()[-1])
        self.remote.assist.stop("Canceled by player.")
        await self.start("slow")
        self.assertTrue((await server.press(Request(headers=self.as_pip(), buttons=["CROSS"])))["ok"])
        self.assertFalse((await server.press(Request(headers={"X-Client": "agent"}, buttons=["CROSS"])))["ok"])

    async def test_stopping_or_turning_off_while_it_starts(self):
        self.say("helper_on")
        self.say("helper_ask", text="rifle")
        self.say("helper_stop")
        await self.until(lambda: self.pip.phase == "idle")
        self.assertNotIn("On it!", self.texts())
        self.pip.kill()
        self.say("helper_off")
        self.say("helper_on")
        self.say("helper_off")
        await asyncio.sleep(0.3)
        self.assertIsNone(self.pip.process)

    async def test_turning_off_and_on_while_it_starts_leaves_a_working_key(self):
        def command():
            self.pip.key = server.secrets.token_urlsafe(8)
            return [sys.executable, "-c", FAKE]
        self.pip.command = command
        self.say("helper_on")
        await asyncio.sleep(0)  # Claude Code is starting.
        self.say("helper_off")
        self.say("helper_on")
        await self.until(lambda: self.pip.process)
        self.assertTrue(self.pip.key)
        self.say("helper_ask", text="rifle")
        await self.until(lambda: self.texts()[-1] == "Rifle is out.")

    async def test_turning_off_ends_the_process_and_clears_the_chat(self):
        await self.start("slow")
        process = self.pip.process
        self.say("helper_off")
        self.assertEqual((self.pip.phase, self.texts()), ("off", []))
        await asyncio.wait_for(process.wait(), 5)

    def test_command_switches_off_every_tool_but_the_ps5(self):
        with patch("shutil.which", return_value="claude"), patch.dict(os.environ, PS5_HELPER_MODEL=""):
            command = self.real_command()
        def after(flag):
            return command[command.index(flag) + 1]
        self.assertEqual((after("--tools"), after("--setting-sources")), ("", ""))
        self.assertEqual((after("--allowedTools"), after("--permission-mode")), ("mcp__ps5__*", "dontAsk"))
        self.assertIn("--strict-mcp-config", command)
        self.assertEqual(after("--model"), "opus")  # Empty means the default.
        self.assertIn("ps5_assist", after("--disallowedTools"))


if __name__ == "__main__":
    unittest.main()
