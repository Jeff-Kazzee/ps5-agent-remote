"""Guided setup and the desktop shortcut, with no network, PS5 or Windows."""
import asyncio
import hashlib
import io
import json
import os
import tempfile
import time
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import Mock, patch

from aiohttp import web

import autostart
import launch
import ps5native
import psn
import server

MINE = {"ip": "10.0.0.9", "host-id": "AABBCCDDEEFF", "host-name": "Mine", "status_code": 200}
OTHER = {"ip": "10.0.0.5", "host-id": "112233445566", "host-name": "Other", "status_code": 200}
SAVED = {"account": None, "consoles": {"AABBCCDDEEFF": {}}}
EMPTY = {"account": None, "consoles": {}}


class FindTests(IsolatedAsyncioTestCase):
    async def find(self, answers, saved, linking=False):
        remote = server.Remote("10.0.0.2")
        with patch.object(server.ddp, "search", **answers), patch.object(server.store, "load", return_value=saved):
            return remote, await remote.find(linking)

    async def test_linked_ps5_is_found_at_its_new_address(self):
        remote, result = await self.find({"return_value": [OTHER, MINE]}, SAVED)
        self.assertTrue(result["ok"])
        self.assertEqual(remote.host, "10.0.0.9")

    async def test_another_ps5_never_replaces_the_linked_one_unasked(self):
        remote, result = await self.find({"return_value": [OTHER]}, SAVED)
        self.assertEqual((result["ok"], result["other"], remote.host), (False, "Other", "10.0.0.2"))
        remote, result = await self.find({"return_value": [OTHER]}, SAVED, linking=True)
        self.assertEqual((result["ok"], remote.host), (True, "10.0.0.5"))

    async def test_with_several_the_player_chooses_which_to_link(self):
        remote, result = await self.find({"return_value": [MINE, OTHER]}, SAVED, linking=True)
        self.assertEqual([(c["name"], c["linked"]) for c in result["choices"]], [("Mine", True), ("Other", False)])
        self.assertEqual(remote.host, "10.0.0.2")
        self.assertFalse(remote.choose("10.0.0.77")["ok"])
        self.assertTrue(remote.choose("10.0.0.5")["ok"])
        self.assertEqual(remote.host, "10.0.0.5")

    async def test_a_late_answer_about_the_old_address_changes_nothing(self):
        remote = server.Remote("10.0.0.2")
        remote.found = {"10.0.0.9": MINE}

        def late(host):
            remote.choose("10.0.0.9")
        with patch.object(server.ddp, "status", side_effect=late):
            await remote.refresh_status()
        self.assertEqual((remote.host, remote.status), ("10.0.0.9", MINE))

    async def test_first_setup_takes_the_ps5_that_answers(self):
        remote, _ = await self.find({"return_value": [OTHER]}, EMPTY)
        self.assertEqual(remote.host, "10.0.0.5")

    async def test_nothing_found_and_no_network_are_explained(self):
        for answers in ({"return_value": []}, {"side_effect": OSError("unreachable")}):
            remote, result = await self.find(answers, SAVED)
            self.assertFalse(result["ok"])
            self.assertTrue(result["error"])
            self.assertEqual(remote.host, "10.0.0.2")


class LinkTests(IsolatedAsyncioTestCase):
    async def test_a_lost_network_is_explained_at_every_step(self):
        for step in ("status", "register"):
            remote = server.Remote("10.0.0.2")
            with patch.object(server.store, "load", return_value=SAVED), \
                    patch.object(server.store, "account_id_bytes", return_value=b"12345678"), \
                    patch.object(server.ddp, "status", return_value=MINE) as status, \
                    patch.object(server, "register") as register:
                (status if step == "status" else register).side_effect = ConnectionResetError("reset")
                result = await remote.link("12345678")
            self.assertFalse(result["ok"])
            self.assertIn("could not reach the PS5", result["error"])

    async def link(self, during, mac, host=""):
        """Link MINE while another setup page does something before the PS5 answers."""
        remote = server.Remote(MINE["ip"])
        remote.status, remote.found = MINE, {c["ip"]: c for c in (MINE, OTHER)}
        loop = asyncio.get_running_loop()

        def register(ip, _account, _pin):
            asyncio.run_coroutine_threadsafe(during(remote), loop).result(5)
            return {"mac": mac, "nickname": ip, "regist_key": b"new", "rp_key": b"new"}
        saved = {"account": {"online_id": "me", "account_id_b64": "AAAAAAAAAAA="},
                 "consoles": {OTHER["host-id"]: {"nickname": "Other", "host": OTHER["ip"], "regist_key": "01", "rp_key": "02"}}}
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(server.store, "HOME", Path(folder)), patch.object(server.store, "FILE", Path(folder) / "consoles.json"), \
                patch.object(server.ddp, "status", side_effect=lambda ip: remote.found.get(ip)), \
                patch.object(server, "register", side_effect=register) as registered:
            server.store.save(saved)
            result = await remote.link("12345678", host)
            return remote, result, server.store.load()["consoles"], registered, saved["consoles"][OTHER["host-id"]]

    async def test_a_second_page_cannot_move_a_link_to_another_ps5(self):
        async def choose_other(remote):
            self.assertTrue(remote.choose(OTHER["ip"])["ok"])
            remote._connecting = asyncio.create_task(asyncio.sleep(0))  # And started to connect to it.
        for mac in (MINE["host-id"], "000000000000"):  # Some PS5s answer without their own address.
            with self.subTest(mac=mac):
                remote, result, consoles, _, other = await self.link(choose_other, mac)
                self.assertTrue(result["ok"])
                self.assertEqual(consoles[MINE["host-id"]]["host"], MINE["ip"])
                self.assertEqual(consoles[MINE["host-id"]]["regist_key"], b"new".hex())
                self.assertEqual(consoles[OTHER["host-id"]], other)
                self.assertEqual(remote.host, MINE["ip"])  # The page now opens the PS5 it linked.
                self.assertIsNone(remote._connecting)  # Or the controls would still go to the other one.

    async def test_the_number_goes_to_the_ps5_the_page_showed(self):
        async def nothing(_remote):
            pass
        _, result, consoles, registered, _ = await self.link(nothing, OTHER["host-id"], OTHER["ip"])
        self.assertTrue(result["ok"])
        self.assertEqual(registered.call_args.args[0], OTHER["ip"])
        self.assertNotIn(MINE["host-id"], consoles)
        _, result, _, registered, _ = await self.link(nothing, OTHER["host-id"], "10.0.0.77")
        self.assertFalse(result["ok"])
        registered.assert_not_called()


class SignInTests(IsolatedAsyncioTestCase):
    async def test_two_at_once_never_mix_two_accounts(self):
        """Each name must be saved with its own number, and the last one must stay in use."""
        remote = server.Remote("")
        accounts = {"first": 1, "second": 2}
        used = []

        def set_npsso(name):
            if name == "first":
                time.sleep(0.05)
            used.append(name)
            time.sleep(0.1)
            return {"ok": True, "online_id": name}
        client = SimpleNamespace(me=lambda: SimpleNamespace(account_id=accounts[used[-1]]))
        with patch.object(server.psn, "set_npsso", side_effect=set_npsso), \
                patch.object(server.psn, "client", return_value=client), \
                patch.object(server.store, "set_account") as saved:
            await asyncio.gather(remote.sign_in("first"), remote.sign_in("second"))
        self.assertEqual([call.args for call in saved.call_args_list], [("first", 1), ("second", 2)])


class LibraryTests(TestCase):
    """Only the ps5bridge.dll that this version was tried with may load, or one built here."""

    def load(self, content, fingerprint):
        with tempfile.TemporaryDirectory() as folder, patch.object(ps5native, "_dll", None), \
                patch.object(ps5native, "DLL_PATH", Path(folder) / "ps5bridge.dll"), \
                patch.object(ps5native.C, "CDLL") as load:
            load.return_value.ps5_lib_init.return_value = 0
            if content is not None:
                ps5native.DLL_PATH.write_bytes(content)
            if fingerprint is not None:
                (Path(folder) / "ps5bridge.dll.sha256").write_text(f"{fingerprint}  ps5bridge.dll\n")
            try:
                ps5native.dll()
            finally:
                self.loaded = load.called

    def test_the_right_file_loads(self):
        self.load(b"library", hashlib.sha256(b"library").hexdigest().upper())
        self.assertTrue(self.loaded)

    def test_a_damaged_or_swapped_file_never_loads(self):
        good = hashlib.sha256(b"library").hexdigest()
        for content, fingerprint in ((b"librar", good), (b"", good), (b"other", good), (b"library", "")):
            with self.subTest(content=content), self.assertRaisesRegex(RuntimeError, "Set up PS5 Remote"):
                self.load(content, fingerprint)
            self.assertFalse(self.loaded)

    def test_a_missing_file_is_not_loaded_from_elsewhere(self):
        for content, fingerprint in ((None, "0" * 64), (b"library", None)):
            with self.assertRaises(OSError):
                self.load(content, fingerprint)
            self.assertFalse(self.loaded)


class PageTests(IsolatedAsyncioTestCase):
    async def test_remote_page_leads_to_setup_until_a_ps5_is_linked(self):
        with patch.object(server.store, "load", return_value=EMPTY), self.assertRaises(web.HTTPFound) as moved:
            await server.index(None)
        self.assertEqual(moved.exception.location, "/setup")
        with patch.object(server.store, "load", return_value=SAVED):
            self.assertEqual((await server.index(None)).status, 200)

    async def test_no_website_can_embed_the_pages(self):
        with patch.object(server.store, "load", return_value=SAVED):
            for page in (await server.index(None), await server.setup_page(None)):
                self.assertEqual(page.headers["Content-Security-Policy"], "frame-ancestors 'none'")


class CodeTests(TestCase):
    CODE = "aB3" * 21 + "z"

    def test_code_is_taken_from_whatever_was_copied(self):
        me = SimpleNamespace(me=lambda: SimpleNamespace(online_id="player"))
        for text in (self.CODE, f' {{"npsso":"{self.CODE}"}}\n', f'Pretty-print\n{{"npsso": "{self.CODE}"}}'):
            with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ), \
                    patch.object(psn, "ENV_LOCAL", Path(folder) / ".env.local"), \
                    patch.object(psn.PSN, "client", return_value=me):
                self.assertTrue(psn.PSN().set_npsso(text)["ok"])
                self.assertEqual(psn.ENV_LOCAL.read_text(), f"PSN_NPSSO={self.CODE}\n")

    def test_a_failed_sign_in_keeps_the_one_from_before(self):
        for cause, words in ((psn.requests.ConnectionError("no route"), "could not reach Sony"), (ValueError("bad"), "Sony rejected")):
            for wrapped in (True, False):  # Making the client wraps the error, and using it does not.
                account, working = psn.PSN(), object()
                account._client = working
                made = {"side_effect": cause} if wrapped else {
                    "return_value": SimpleNamespace(me=Mock(side_effect=cause))}
                with patch.dict(os.environ, PSN_NPSSO="old"), patch.object(psn, "PSNAWP", **made):
                    result = account.set_npsso(self.CODE)
                    self.assertEqual((result["ok"], os.environ["PSN_NPSSO"]), (False, "old"))
                self.assertIn(words, result["error"])
                self.assertIs(account._client, working)

    def test_anything_else_is_refused_before_it_reaches_sony(self):
        with patch.object(psn.PSN, "client") as client:
            for text in ("", "{", '{"error":"login_required"}', self.CODE + "x"):
                self.assertFalse(psn.PSN().set_npsso(text)["ok"])
        client.assert_not_called()


class AutostartTests(TestCase):
    def test_turning_it_on_and_off(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, APPDATA=folder):
            self.assertIsNone(autostart.enabled())
            programs = autostart._programs()
            programs.mkdir(parents=True)
            (programs / autostart.NAME).write_bytes(b"shortcut")
            self.assertFalse(autostart.enabled())
            autostart.turn(True)
            self.assertTrue(autostart.enabled())
            autostart.turn(False)
            autostart.turn(False)
            self.assertFalse(autostart.enabled())
            self.assertTrue((programs / autostart.NAME).exists())


class LaunchTests(TestCase):
    def run_main(self, pages, stopped=None):
        """pages: what each check for a running server finds."""
        child = SimpleNamespace(poll=lambda: stopped, terminate=lambda: None)
        with patch.object(launch, "running_page", side_effect=pages), \
                patch.object(launch, "_get", return_value={}), patch.object(launch.time, "sleep"), \
                patch.object(launch, "start_server", return_value=child) as start, \
                patch.object(launch, "tell") as tell, patch.object(launch.webbrowser, "open") as opened:
            code = launch.main()
        return code, start.call_count, tell.call_count, [c.args[0] for c in opened.call_args_list]

    def test_running_server_is_reused(self):
        self.assertEqual(self.run_main(["/setup"]), (0, 0, 0, [launch.URL + "/setup"]))

    def test_stopped_server_is_started_once(self):
        self.assertEqual(self.run_main([None, None, "/setup"]), (0, 1, 0, [launch.URL + "/setup"]))

    def test_second_quick_click_uses_the_first_server(self):
        self.assertEqual(self.run_main([None, "/setup"], stopped=1), (0, 1, 0, [launch.URL + "/setup"]))

    def test_a_server_that_another_click_just_started_is_reused(self):
        info = {"app": "ps5-agent-remote", "folder": str(launch.ROOT)}
        with patch.object(launch, "running_page", return_value=None), patch.object(launch, "_get", return_value=info), \
                patch.object(launch.time, "sleep", side_effect=AssertionError("waited")), \
                patch.object(launch, "start_server") as start:
            self.assertEqual(launch.ensure_running(), "/setup")
        start.assert_not_called()

    def test_failure_is_told_and_opens_nothing(self):
        self.assertEqual(self.run_main([None, None], stopped=1), (1, 1, 1, []))

    def test_a_copy_in_another_folder_is_replaced(self):
        calls = []

        def reply(path, post=False):
            calls.append((path, post))
            return {"app": "ps5-agent-remote", "folder": "/old"}
        with patch.object(launch, "_get", side_effect=reply):
            self.assertIsNone(launch.running_page())
        self.assertEqual(calls[-1], ("/api/setup/quit", True))

    def test_a_version_from_before_guided_setup_is_named_not_opened(self):
        with patch.object(launch, "_get", side_effect=lambda path, post=False: {"reachable": True} if path == "/api/state" else {}), \
                patch.object(launch._local, "open", side_effect=urllib.error.HTTPError("", 404, "", None, None)), \
                patch.object(launch, "tell") as tell, patch.object(launch, "start_server") as start, \
                patch.object(launch.webbrowser, "open") as opened:
            self.assertEqual(launch.main(), 1)
        self.assertIn("older PS5 Remote", tell.call_args[0][0])
        start.assert_not_called()
        opened.assert_not_called()

    def test_our_own_server_that_is_still_starting_is_not_called_old(self):
        info = {"app": "ps5-agent-remote", "folder": str(launch.ROOT)}
        asked = []

        def reply(request, data=None, timeout=None):
            path = request.removeprefix(launch.URL)
            asked.append(path)
            if asked == ["/api/setup"]:
                raise urllib.error.URLError("refused")  # It starts right after this question.
            return io.BytesIO(json.dumps(info if path == "/api/setup" else {"reachable": True}).encode())
        with patch.object(launch._local, "open", side_effect=reply), patch.object(launch, "start_server") as start, \
                patch.object(launch, "tell") as tell, patch.object(launch.webbrowser, "open") as opened:
            self.assertEqual(launch.main(), 0)
        tell.assert_not_called()
        start.assert_not_called()
        opened.assert_called_once_with(launch.URL + "/setup")

    def test_another_program_on_the_port_is_not_the_remote(self):
        with patch.object(launch._local, "open", side_effect=launch.http.client.BadStatusLine("SSH-2.0")):
            self.assertIsNone(launch.running_page())

    def test_a_blocked_log_still_shows_the_message(self):
        with patch.object(launch, "ensure_running", side_effect=PermissionError), \
                patch("builtins.open", side_effect=PermissionError), patch.object(launch, "tell") as tell:
            self.assertEqual(launch.main(), 1)
        tell.assert_called_once()
