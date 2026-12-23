"""Check request admission without connecting to the network."""
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

from aiohttp import web
from multidict import CIMultiDict

import server


class BrowserOriginTests(IsolatedAsyncioTestCase):
    async def test_local_browser_and_mcp(self):
        for host in ("localhost:8765", "127.0.0.1:8765"):
            for origin in (None, "http://" + host):
                headers = CIMultiDict(Host=host)
                if origin:
                    headers.add("Origin", origin)
                req = SimpleNamespace(headers=headers)
                handler = AsyncMock()
                with patch.object(server, "PORT", 8765):
                    await server.local_browser_only(req, handler)
                handler.assert_awaited_once_with(req)

    async def test_mismatched_requests_never_reach_assist_or_socket(self):
        local = "127.0.0.1:8765"
        for path in ("/api/assist", "/ws"):
            for host, origins in (("other.invalid:8765", []), (local, ["null"]),
                                  (local, ["https://other.invalid"]),
                                  (local, ["http://127.0.0.1:8766"]),
                                  (local, ["http://" + local] * 2)):
                headers = CIMultiDict(Host=host)
                for origin in origins:
                    headers.add("Origin", origin)
                handler = AsyncMock()
                with patch.object(server, "PORT", 8765), self.assertRaises(web.HTTPForbidden):
                    await server.local_browser_only(SimpleNamespace(headers=headers, path=path), handler)
                handler.assert_not_awaited()

    async def test_setups_script_is_served_fresh(self):
        response = await server.setups_script(None)
        self.assertEqual(response.headers["Content-Type"], "text/javascript; charset=utf-8")
        self.assertEqual(response.headers["Cache-Control"], "no-cache")
        self.assertTrue(response._path.is_file())
