"""Run real input handlers with a recording controller, no network or PS5.

    python -m unittest discover -s tests -p test_input_release.py -v
"""
import asyncio
import importlib.util
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


class Request:
    def __init__(self, name="", headers=None, **body):
        self.match_info = {"name": name}
        self.headers = headers or {}
        self.body = body

    async def json(self):
        return self.body


class Socket:
    """Drive the handler's async iterator, including EOF without a final release."""

    def __init__(self, **kwargs):
        self.inbox = asyncio.Queue()
        self.sent = []
        self.closed = False

    async def prepare(self, req):
        self.task = asyncio.current_task()
        req.ready.set_result(self)

    async def send_json(self, data):
        self.sent.append(data)

    async def __aiter__(self):
        while (message := await self.inbox.get()) is not None:
            yield SimpleNamespace(type="TEXT", data=json.dumps(message))

    async def close(self):
        if not self.task.done():
            self.closed = True
            self.inbox.put_nowait(None)
            await asyncio.wait_for(self.task, 2)


HOME = tempfile.TemporaryDirectory()


def load_server():
    # Isolate optional transport/decoder imports. Never read local credentials.
    spec = importlib.util.spec_from_file_location("input_server", Path(__file__).parents[1] / "server.py")
    module = importlib.util.module_from_spec(spec)
    web = SimpleNamespace(WebSocketResponse=Socket, json_response=lambda data, **kw: data)
    deps = {
        spec.name: module,
        "aiohttp": SimpleNamespace(web=web, WSMsgType=SimpleNamespace(TEXT="TEXT")),
        "ps5native": SimpleNamespace(NativeSession=object, register=None),
        "psn": SimpleNamespace(PSN=object, PSNError=RuntimeError),
        "ddp": SimpleNamespace(),
        "store": SimpleNamespace(load=dict, console=lambda data, mac: None, HOME=Path(HOME.name)),
    }
    with patch.dict(sys.modules, deps), patch.object(Path, "exists", return_value=False):
        sys.modules.pop("shortcuts", None)  # Import it again, so it saves in the temporary folder.
        spec.loader.exec_module(module)
    return module


server = load_server()
ZERO = (0, 0)
NEUTRAL = (frozenset(), ZERO, ZERO)


class Controller:
    connected = True
    stopped = keyboard_open = cant_display = False
    keyboard_text = ""

    def __init__(self):
        self.frame_time = time.time()
        self.state = NEUTRAL
        self.writes = []
        self.changed = asyncio.Event()

    def set_state(self, held, left=ZERO, right=ZERO):
        self.state = (frozenset(held), tuple(left), tuple(right))
        self.writes.append(self.state)
        self.changed.set()

    def button(self, name, down, force=1):
        self.force = force
        held, left, right = self.state
        self.set_state(held | {name} if down else held - {name}, left, right)

    def stick(self, which, x, y):
        held, left, right = self.state
        if which == "left":
            left = (x, y)
        else:
            right = (x, y)
        self.set_state(held, left, right)

    def stop(self):
        self.stopped = True

    def jpeg(self, *args):
        return b"frame"

    async def wait_for(self, held=(), left=ZERO, right=ZERO):
        async with asyncio.timeout(2):
            while self.state != (frozenset(held), left, right):
                self.changed.clear()
                await self.changed.wait()


class InputReleaseTests(unittest.IsolatedAsyncioTestCase):
    stop_ms = []

    def setUp(self):
        server.remote = self.remote = server.Remote("fake")
        self.remote.native = self.pad = Controller()

    @classmethod
    def tearDownClass(cls):
        if cls.stop_ms:
            print(f"Max fake-controller release request to neutral response: {max(cls.stop_ms):.3f} ms")

    async def socket(self):
        req = Request()
        req.ready = asyncio.get_running_loop().create_future()
        task = asyncio.create_task(server.ws(req))
        self.addCleanup(task.cancel)
        sock = await asyncio.wait_for(req.ready, 2)
        self.addAsyncCleanup(sock.close)
        return sock

    async def release(self):
        started = time.monotonic()
        # Guard against waiting for a 3 s tap or a 10 s play step to complete.
        async with asyncio.timeout(1):
            result = await server.action(Request("release"))
        elapsed = time.monotonic() - started
        self.assertTrue(result["ok"])
        self.assertEqual(self.pad.state, NEUTRAL)
        self.stop_ms.append(elapsed * 1000)

    async def test_release_during_body_read_is_scoped_to_the_sending_tab(self):
        owner, other = await self.socket(), await self.socket()
        writes = []
        self.pad.keyboard_set_text = writes.append
        self.pad.keyboard_accept = lambda: writes.append("submit")
        headers = {"X-Manual-Key": self.remote.manual_keys[owner]}
        for releasing in (owner, other):
            reading, resume = asyncio.Event(), asyncio.Event()

            class SlowText(Request):
                async def json(self):
                    reading.set()
                    await resume.wait()
                    return self.body

            request = SlowText(headers=headers, text="example", submit=True)
            task = asyncio.create_task(server.text(request))
            await asyncio.wait_for(reading.wait(), 1)
            server.manual_input(releasing, dict(type="release_all"))
            resume.set()
            reply = await asyncio.wait_for(task, 2)
            self.assertEqual(reply["ok"], releasing is other)
            self.assertEqual(writes, [] if releasing is owner else ["example", "submit"])
        await owner.close()
        await other.close()
        self.assertFalse(self.remote.browser_releases)

    async def test_home_and_rest_release_own_holds_before_system_action(self):
        owner, observer = await self.socket(), await self.socket()
        actions = []
        self.pad.go_home = lambda: actions.append(("home", self.pad.state))
        self.pad.goto_bed = lambda: actions.append(("rest", self.pad.state))
        for name in ("home", "rest"):
            server.manual_input(owner, dict(type="button", button="L1", action="press"))
            server.manual_input(owner, dict(type="stick", stick="left", x=1, y=0))
            await self.pad.wait_for({"L1"}, left=(1, 0))
            for headers in ({}, {"X-Manual-Key": self.remote.manual_keys[observer]}):
                self.assertFalse((await server.action(Request(name, headers)))["ok"])
                self.assertEqual(self.pad.state, ({"L1"}, (1, 0), ZERO))
            owner.sent.clear()
            req = Request(name, {"X-Manual-Key": self.remote.manual_keys[owner]})
            self.assertTrue((await server.action(req))["ok"])
            self.assertEqual(actions[-1], (name, NEUTRAL))
            self.assertTrue(any(msg["type"] == "input_reset" for msg in owner.sent))
        self.assertEqual([name for name, _ in actions], ["home", "rest"])

    async def test_release_all_and_repeat_while_idle(self):
        sock = await self.socket()
        for button in ("L2", "R2", "SQUARE"):
            sock.inbox.put_nowait(dict(type="button", action="press", button=button))
        sock.inbox.put_nowait(dict(type="stick", stick="left", x=1, y=0))
        sock.inbox.put_nowait(dict(type="stick", stick="right", x=0, y=-1))
        await self.pad.wait_for({"L2", "R2", "SQUARE"}, (1, 0), (0, -1))
        await self.release()
        await self.release()

    async def test_socket_release_close_and_reconnect(self):
        owner = await self.socket()
        owner.inbox.put_nowait(dict(type="button", action="press", button="L1"))
        await self.pad.wait_for({"L1"})
        observer = await self.socket()
        observer.inbox.put_nowait(dict(type="release_all"))
        await observer.close()
        self.assertEqual(self.pad.state[0], {"L1"})
        owner.inbox.put_nowait(dict(type="release_all"))
        await self.pad.wait_for()
        owner.inbox.put_nowait(dict(type="button", action="press", button="R1"))
        await self.pad.wait_for({"R1"})
        await owner.close()
        self.assertEqual(self.pad.state, NEUTRAL)
        fresh = await self.socket()
        fresh.inbox.put_nowait(dict(type="stick", stick="left", x=-1, y=0))
        await self.pad.wait_for(left=(-1, 0))

    async def test_stop_interrupts_press_and_discards_queue(self):
        req = Request(buttons=["RIGHT", "CROSS"], hold_ms=3000, gap_ms=0)
        running = asyncio.create_task(server.press(req))
        await self.pad.wait_for({"RIGHT"})
        await self.release()
        self.assertFalse((await asyncio.wait_for(running, 1))["ok"])
        self.assertFalse(any("CROSS" in held for held, _, _ in self.pad.writes))

    async def test_disconnect_releases_before_native_stop(self):
        sock = await self.socket()
        sock.inbox.put_nowait(dict(type="button", action="press", button="R2"))
        await self.pad.wait_for({"R2"})
        stop = self.pad.stop

        def checked_stop():
            self.assertEqual(self.pad.state, NEUTRAL)
            stop()

        self.pad.stop = checked_stop
        self.assertTrue((await server.action(Request("disconnect")))["ok"])
        self.assertTrue(self.pad.stopped)
        self.assertIsNone(self.remote.native)

    async def test_first_manual_input_after_native_drop_reaches_fresh_session(self):
        sock = await self.socket()
        sock.inbox.put_nowait(dict(type="button", action="press", button="R1"))
        await self.pad.wait_for({"R1"})
        self.pad.connected, self.pad.stopped = False, True
        fresh = Controller()

        async def reconnect():
            self.remote.native = fresh
            return True

        with patch.object(self.remote, "_connect", reconnect):
            sock.inbox.put_nowait(dict(type="stick", stick="left", x=1, y=0))
            await fresh.wait_for(left=(1, 0))
        self.assertFalse(any(held for held, _, _ in fresh.writes))

    async def test_drag_in_flight_cannot_reclaim_a_replaced_socket(self):
        old, new = await self.socket(), await self.socket()
        stick = dict(type="stick", stick="left", y=0)
        server.manual_input(old, dict(stick, phase="start", x=1, seq=1))
        await self.pad.wait_for(left=(1, 0))
        server.manual_input(new, dict(type="button", action="press", button="R1", seq=1))
        server.manual_input(old, dict(stick, phase="move", x=.99, seq=2))
        server.manual_input(old, dict(stick, phase="end", x=0, seq=3))
        await self.pad.wait_for({"R1"})
        self.assertIn({"type": "input_reset", "seq": 2}, old.sent)
        server.manual_input(old, dict(stick, phase="start", x=-1, seq=4))
        await self.pad.wait_for(left=(-1, 0))

    async def test_tap_cleanup_cannot_release_a_newer_hold_on_the_same_socket(self):
        sock = await self.socket()
        server.manual_input(sock, dict(type="button", action="tap", button="L1"))
        await self.pad.wait_for({"L1"})
        server.manual_input(sock, dict(type="button", action="press", button="L1"))
        await asyncio.gather(*self.remote.inputs.tasks)
        self.assertEqual(self.pad.state[0], {"L1"})

    async def test_key_up_at_connection_boundary_cannot_overtake_key_down(self):
        sock = await self.socket()
        self.remote.native = None
        key_up_queued = asyncio.Event()

        def release_key():
            server.manual_input(sock, dict(type="button", action="release", button="L1"))
            key_up_queued.set()

        async def connect():
            self.remote.native = self.pad
            # The release sees a connected pad while key down is still waiting.
            asyncio.get_running_loop().call_soon(release_key)
            return True

        with patch.object(self.remote, "_connect", connect):
            server.manual_input(sock, dict(type="button", action="press", button="L1"))
            await asyncio.wait_for(key_up_queued.wait(), 2)
            await asyncio.gather(*self.remote.inputs.tasks)
        self.assertTrue(any("L1" in held for held, _, _ in self.pad.writes))
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_manual_takeover_prevents_delayed_text_submit(self):
        sock = await self.socket()
        typed, submitted = asyncio.Event(), asyncio.Event()
        self.pad.keyboard_open = True
        self.pad.keyboard_set_text = lambda text: typed.set()
        self.pad.keyboard_accept = submitted.set
        running = asyncio.create_task(server.text(Request(text="hello", submit=True)))
        await asyncio.wait_for(typed.wait(), 2)
        sock.inbox.put_nowait(dict(type="button", action="press", button="L1"))
        await self.pad.wait_for({"L1"})
        self.assertFalse((await asyncio.wait_for(running, 1))["ok"])
        self.assertFalse(submitted.is_set())
        self.assertEqual(self.pad.state[0], {"L1"})

    async def test_stopped_play_cannot_clear_new_manual_input(self):
        # Force old play's finally block to run *after* a manual stick write.
        # A fast cancellation could otherwise hide an unconditional reset.
        capturing, canceled, resume = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def delayed_frame(fn, *args):
            self.assertEqual(fn, self.pad.jpeg)
            capturing.set()
            try:
                await resume.wait()
            except asyncio.CancelledError:
                canceled.set()
                await resume.wait()
                raise
            return fn(*args)

        sock = await self.socket()
        steps = [dict(left=[1, 0], ms=10000), dict(hold=["CROSS"], ms=100)]
        with patch.object(asyncio, "to_thread", delayed_frame):
            running = asyncio.create_task(server.play(Request(steps=steps, frame_every_ms=150)))
            try:
                await asyncio.wait_for(capturing.wait(), 2)
                self.assertEqual(self.pad.state[1], (1, 0))
                await self.release()
                await asyncio.wait_for(canceled.wait(), 1)
                sock.inbox.put_nowait(dict(type="stick", stick="left", x=-1, y=0))
                await self.pad.wait_for(left=(-1, 0))
                count = len(self.pad.writes)
            finally:
                resume.set()
        self.assertFalse((await asyncio.wait_for(running, 1))["ok"])
        self.assertEqual(self.pad.writes[count:], [])
        self.assertEqual(self.pad.state[1], (-1, 0))

    async def test_stop_during_connection_or_body_read(self):
        for boundary in ("json", "ensure_session"):
            with self.subTest(boundary=boundary):
                req = Request(buttons=["CROSS"])
                entered, resume = asyncio.Event(), asyncio.Event()
                target = req if boundary == "json" else self.remote
                original = getattr(target, boundary)

                async def delayed():
                    entered.set()
                    await resume.wait()
                    return await original()

                with patch.object(target, boundary, delayed):
                    running = asyncio.create_task(server.press(req))
                    await asyncio.wait_for(entered.wait(), 2)
                    await self.release()
                    resume.set()
                    self.assertFalse((await asyncio.wait_for(running, 1))["ok"])
                self.assertFalse(any("CROSS" in held for held, _, _ in self.pad.writes))

    async def test_owner_loss_interrupts_assist_and_rejects_delayed_press(self):
        sock = await self.socket()
        headers = {"X-Assist-Id": self.remote.begin_assist(sock)}
        req = Request(headers=headers, buttons=["UP"], hold_ms=3000)
        running = asyncio.create_task(server.press(req))
        await self.pad.wait_for({"UP"})
        await sock.close()
        self.assertEqual(self.pad.state, NEUTRAL)
        self.assertFalse((await asyncio.wait_for(running, 1))["ok"])
        count = len(self.pad.writes)
        self.assertFalse((await server.press(req))["ok"])
        self.assertEqual(len(self.pad.writes), count)

    async def test_release_cancels_unscheduled_socket_input(self):
        sock = await self.socket()
        server.manual_input(sock, dict(type="button", button="CROSS", action="press"))
        tasks = list(self.remote.inputs.tasks)
        server.manual_input(sock, dict(type="release_all"))
        await asyncio.gather(*tasks, return_exceptions=True)
        self.assertEqual(self.pad.writes, [NEUTRAL])

    async def test_replaced_assist_and_manual_takeover_reject_old_commands(self):
        sock = await self.socket()

        async def press(token):
            headers = {"X-Client": "ui"}
            if token is not None:
                headers["X-Assist-Id"] = token
            response = await server.press(Request(headers=headers, buttons=["RIGHT"], gap_ms=0))
            return response["ok"]

        first = self.remote.begin_assist(sock)
        await self.release()
        self.assertFalse(await press(first))
        second = self.remote.begin_assist(sock)
        self.assertNotEqual(first, second)
        count = len(self.pad.writes)
        self.assertFalse(await press(first))
        self.assertFalse(await press(None))
        self.assertEqual(self.pad.writes[count:], [])
        self.assertTrue(await press(second))
        self.assertTrue(any("RIGHT" in held for held, _, _ in self.pad.writes))
        sock.inbox.put_nowait(dict(type="button", action="press", button="L1"))
        await self.pad.wait_for({"L1"})
        count = len(self.pad.writes)
        self.assertFalse(await press(second))
        self.assertEqual(self.pad.writes[count:], [])

    async def test_neutral_reaches_native_bridge_with_both_triggers_and_all_axes(self):
        import threading
        import ps5native

        native = object.__new__(ps5native.NativeSession)
        native._input_lock = threading.Lock()
        native.handle, native.stopped, native.connected = 1, False, True
        self.remote.native = native
        with patch.object(ps5native, "dll") as dll:
            native.set_state({"CIRCLE", "L2", "R2"}, (1, -1), (-1, 1))
            for _ in range(2):
                self.assertTrue((await server.action(Request("release")))["ok"])
            calls = dll.return_value.ps5_set_controller.call_args_list
        self.assertEqual(calls[0].args, (1, ps5native.BUTTONS["CIRCLE"], 255, 255, 32767, -32767, -32767, 32767))
        self.assertEqual([c.args for c in calls[1:]], [(1,) + (0,) * 7] * 2)

    async def test_trigger_force_reaches_the_native_bridge(self):
        import threading
        import ps5native

        native = object.__new__(ps5native.NativeSession)
        native._input_lock = threading.Lock()
        native.handle, native.stopped, native.connected = 1, False, True
        native._buttons = native._l2 = native._r2 = 0
        native._sticks = [0, 0, 0, 0]
        with patch.object(ps5native, "dll") as dll:
            native.button("R2", True, 0.4)
            native.button("L2", True)
            native.button("R2", False)
            calls = dll.return_value.ps5_set_controller.call_args_list
        self.assertEqual([c.args[2:4] for c in calls], [(0, 102), (255, 102), (255, 0)])

    async def test_easing_a_trigger_keeps_the_stick_and_cannot_retake_control(self):
        old, fresh = await self.socket(), await self.socket()
        server.manual_input(old, dict(type="stick", stick="left", x=.5, y=0, phase="start", seq=1))
        server.manual_input(old, dict(type="button", button="R2", action="press", force=.4, seq=2))
        await self.pad.wait_for({"R2"}, (.5, 0))
        server.manual_input(old, dict(type="button", button="R2", action="adjust", force=.8, seq=3))
        for _ in range(5):
            await asyncio.sleep(0)
        self.assertEqual((self.pad.force, self.pad.state), (.8, (frozenset({"R2"}), (.5, 0), ZERO)))
        server.manual_input(fresh, dict(type="button", button="L1", action="press", seq=1))
        await self.pad.wait_for({"L1"})
        server.manual_input(old, dict(type="button", button="R2", action="adjust", force=1, seq=4))
        await asyncio.sleep(0)
        self.assertIn({"type": "input_reset", "seq": 4}, old.sent)
        self.assertEqual(self.pad.state[0], {"L1"})

    async def test_late_keyup_gets_current_reset_without_clearing_new_owner(self):
        old, fresh = await self.socket(), await self.socket()
        server.manual_input(old, dict(type="button", button="R1", action="press", seq=1))
        await self.pad.wait_for({"R1"})
        server.manual_input(fresh, dict(type="button", button="L1", action="press", seq=1))
        await self.pad.wait_for({"L1"})
        server.manual_input(old, dict(type="button", button="R1", action="release", seq=2))
        await asyncio.sleep(0)
        self.assertIn({"type": "input_reset", "seq": 2}, old.sent)
        self.assertEqual(self.pad.state[0], {"L1"})

    async def test_only_new_unprotected_frame_is_current(self):
        self.pad.frame_time -= 10
        self.assertIsNone(await self.remote.capture(self.pad, 480, 80, False))
        self.assertIsNone(await self.remote.screenshot(480, wait_s=.01, live=True))
        def decoded():
            self.pad.frame_time = time.time()
        asyncio.get_running_loop().call_later(.01, decoded)
        self.assertEqual(await self.remote.screenshot(480, live=True), b"frame")
        self.pad.cant_display = True
        self.assertIsNone(await self.remote.screenshot(480, live=True))

    async def test_live_view_takes_the_newest_picture_once_and_wakes_on_the_next(self):
        shown = self.pad.frame_time = time.time() - .01
        self.assertEqual(await self.remote.picture(480, live=True, after=shown - 1), (shown, b"frame"))
        self.assertIsNone(await self.remote.picture(480, wait_s=.01, live=True, after=shown))
        # Put the recheck out of reach, so only the wake-up can deliver the next one.
        with patch.object(server, "PICTURE_RECHECK_S", 60):
            waiting = asyncio.create_task(self.remote.picture(480, live=True, after=shown))
            await asyncio.sleep(0)
            self.pad.frame_time = shown + .005
            self.remote.frame_decoded()
            self.assertEqual(await asyncio.wait_for(waiting, 5), (shown + .005, b"frame"))
        self.pad.frame_time -= 10
        self.assertIsNone(await self.remote.picture(480, wait_s=.01, live=True, after=0))

    async def test_video_viewer_starts_and_recovers_on_a_key_picture(self):
        viewer = server.Viewer()
        self.remote.viewers.add(viewer)

        def sample(key, data):
            self.remote.video_sample(self.pad, key, data)

        def received():
            return [viewer.queue.get_nowait() for _ in range(viewer.queue.qsize())]
        sample(False, b"late")
        self.assertEqual(received(), [])
        sample(True, b"key")
        sample(False, b"next")
        self.assertEqual(received(), [b"\x01key", b"\x00next"])
        for _ in range(30):  # A burst fits.
            sample(False, b"old")
        self.assertEqual(viewer.queue.qsize(), 30)
        sample(False, b"old")  # The page stopped reading. Drop it all, then restart clean.
        self.assertEqual(received(), [])
        sample(False, b"broken")
        sample(True, b"fresh")
        self.assertEqual(received(), [b"\x01fresh"])
        sample(False, b"just before protected content")
        self.pad.cant_display = True
        sample(True, b"protected")
        self.pad.cant_display = False
        sample(False, b"builds on protected")
        self.remote.video_sample(Controller(), True, b"old session")
        self.assertEqual(received(), [])

    async def test_disconnect_during_final_play_encoding_returns_no_frame(self):
        async def drop(fn, *args):
            self.pad.connected = False
            return fn(*args)
        with patch.object(asyncio, "to_thread", drop):
            result = await server.play(Request(steps=[dict(ms=10)]))
        self.assertFalse(result["ok"])
        self.assertNotIn("frames", result)

    async def test_assist_screenshot_cannot_outlive_stop_or_session_change(self):
        sock = await self.socket()
        for change in ("stop", "disconnect", "replace", "protect"):
            with self.subTest(change=change):
                self.remote.native = self.pad = Controller()
                token = self.remote.begin_assist(sock)

                async def interrupt(fn, *args):
                    if change == "stop":
                        self.remote.release_all()
                    elif change == "disconnect":
                        self.remote.disconnect()
                    elif change == "replace":
                        self.remote.native = Controller()
                    else:
                        self.pad.cant_display = True
                    return fn(*args)

                def decoded():
                    self.pad.frame_time = time.time()
                with patch.object(asyncio, "to_thread", interrupt):
                    asyncio.get_running_loop().call_later(.01, decoded)
                    self.assertIsNone(await self.remote.screenshot(480, assist_id=token))

    async def test_live_poll_and_canceled_assist_never_reconnect(self):
        token = self.remote.begin_assist(await self.socket())
        self.remote.disconnect()
        with patch.object(self.remote, "ensure_session") as connect:
            self.assertIsNone(await self.remote.screenshot(480, live=True))
            self.assertIsNone(await self.remote.screenshot(480, assist_id=token))
            self.assertFalse((await server.state(Request(headers={"X-Assist-Id": token})))["ok"])
            connect.assert_not_called()

    async def test_layout_cancels_click_waiting_for_connection_even_after_mouse_up(self):
        sock = await self.socket()
        self.remote.native = None
        starting, resume = asyncio.Event(), asyncio.Event()

        async def connect():
            starting.set()
            await resume.wait()
            self.remote.native = self.pad
            return True

        with patch.object(self.remote, "_connect", connect):
            for action in ("press", "release"):
                server.manual_input(sock, dict(type="button", button="CROSS", action=action))
            await asyncio.wait_for(starting.wait(), 2)
            pending = list(self.remote.inputs.tasks)
            server.manual_input(sock, dict(type="release_all"))
            resume.set()
            await asyncio.gather(*pending, return_exceptions=True)
            await self.remote._connecting
        self.assertEqual(self.pad.writes, [])

    async def test_global_stop_resets_idle_browsers_without_resetting_fresh_takeover(self):
        idle, first, second = await self.socket(), await self.socket(), await self.socket()
        first.inbox.put_nowait(dict(type="button", button="R1", action="press", seq=1))
        await self.pad.wait_for({"R1"})
        second.inbox.put_nowait(dict(type="button", button="R2", action="press", seq=1))
        await self.pad.wait_for({"R2"})
        self.assertNotIn({"type": "input_reset", "seq": 1}, second.sent)
        idle.sent.clear()
        await self.release()
        await asyncio.sleep(0)
        self.assertIn({"type": "input_reset", "seq": 0}, idle.sent)
        self.assertIn({"type": "input_reset", "seq": 1}, second.sent)
        await idle.close()
        self.assertNotIn(idle, self.remote.browser_seqs)

    async def test_click_to_hold_controller_states(self):
        sock = await self.socket()
        def move(x):
            server.manual_input(sock, dict(type="stick", stick="left", x=x, y=0, phase="start" if x else "end"))

        def button(name, down):
            server.manual_input(sock, dict(type="button", button=name, action="press" if down else "release"))

        move(1)
        await self.pad.wait_for(left=(1, 0))
        button("CROSS", True)
        await self.pad.wait_for({"CROSS"}, (1, 0))
        button("CROSS", False)
        await self.pad.wait_for(left=(1, 0))
        button("R2", True)
        button("CIRCLE", True)
        await self.pad.wait_for({"R2", "CIRCLE"}, (1, 0))
        button("CIRCLE", False)
        await self.pad.wait_for({"R2"}, (1, 0))
        move(-1)
        await self.pad.wait_for({"R2"}, (-1, 0))
        move(0)
        await self.pad.wait_for({"R2"})
        server.manual_input(sock, dict(type="release_all"))
        self.assertEqual(self.pad.state, NEUTRAL)

    async def test_no_launch_rehearsal_stops_during_gap_then_manual_left(self):
        sock = await self.socket()
        running = asyncio.create_task(server.press(
            Request(buttons=["RIGHT", "RIGHT"], hold_ms=100, gap_ms=3000)))
        await self.pad.wait_for({"RIGHT"})
        await self.pad.wait_for()
        self.assertFalse(running.done())
        await self.release()
        server.manual_input(sock, dict(type="button", button="LEFT", action="press"))
        await self.pad.wait_for({"LEFT"})
        self.assertFalse((await asyncio.wait_for(running, 1))["ok"])
        server.manual_input(sock, dict(type="button", button="LEFT", action="release"))
        await self.pad.wait_for()
        self.assertEqual([held for held, _, _ in self.pad.writes if held], [{"RIGHT"}, {"LEFT"}])
