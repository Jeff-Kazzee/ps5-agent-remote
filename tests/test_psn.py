"""PlayStation Network lookups through the real psnawp, against a stand-in for Sony on this PC."""
import functools
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

from psnawp_api.models.title_stats import PlatformCategory
from psnawp_api.utils import BASE_PATH
from pyrate_limiter import Rate

import psn


class Sony(BaseHTTPRequestHandler):
    """Keeps connections open, and after a quiet spell drops the old ones without an answer."""
    protocol_version = "HTTP/1.1"
    quiet_spells = 0

    def setup(self):
        super().setup()
        self.opened = Sony.quiet_spells

    def answer(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.opened != Sony.quiet_spells:
            self.close_connection = True
            return
        if self.command == "POST":
            body = {"access_token": "new", "refresh_token": "new", "expires_in": 3600, "refresh_token_expires_in": 9999}
        else:
            found = {"searchResults": [{"result": {"name": "Astro Bot"}}], "next": ""}
            body = {"data": {"universalContextSearch": {"results": [found]}}}
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = answer

    def log_message(self, *args):
        pass


class QuietSpellTests(TestCase):
    def setUp(self):
        sony = ThreadingHTTPServer(("127.0.0.1", 0), Sony)
        sony.daemon_threads = True
        self.addCleanup(sony.server_close)
        self.addCleanup(sony.shutdown)
        threading.Thread(target=sony.serve_forever, daemon=True).start()
        here = f"http://127.0.0.1:{sony.server_port}"
        for change in (patch.dict(BASE_PATH, dict.fromkeys(BASE_PATH, here)),
                       patch.dict(os.environ, PSN_NPSSO="x", NO_PROXY="127.0.0.1"),
                       patch.object(psn, "PSNAWP", functools.partial(psn.PSNAWP, rate_limit=Rate(1000, 1000)))):
            change.start()
            self.addCleanup(change.stop)

    def test_the_first_search_after_a_quiet_spell_works(self):
        for token_expired in (False, True):
            with self.subTest(token_expired=token_expired):
                account = psn.PSN()
                account._library, account._library_time = [{"name": "Any"}], time.time()
                token = {"access_token": "old", "refresh_token": "old", "access_token_expires_at": time.time() + 3600}
                account.client().authenticator.token_response = token
                self.assertEqual(account.store_search("astro", 1)["results"][0]["name"], "Astro Bot")
                Sony.quiet_spells += 1
                if token_expired:
                    token["access_token_expires_at"] = 0
                self.assertEqual(account.store_search("astro", 1)["results"][0]["name"], "Astro Bot")


class LibraryTests(TestCase):
    def test_a_played_game_shows_its_console_in_plain_words(self):
        played = [SimpleNamespace(title_id=c.name, name=c.name, category=c, last_played_date_time="", play_duration=None)
                  for c in PlatformCategory]
        me = SimpleNamespace(game_entitlements=lambda: [], title_stats=lambda: played)
        with patch.object(psn.PSN, "client", return_value=Mock(me=lambda: me)):
            games = psn.PSN().library()["games"]
        self.assertEqual({g["name"]: g["platforms"] for g in games}, {"UNKNOWN": [], "PS4": ["PS4"], "PS5": ["PS5"]})
