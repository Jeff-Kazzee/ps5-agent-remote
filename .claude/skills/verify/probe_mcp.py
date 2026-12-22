"""Cold stdio probe of mcp_server.py, with no remote server running.

Run: python probe_mcp.py <checkout> [python]
<checkout> holds mcp_server.py. [python] is the interpreter with the
requirements installed (default: this interpreter). Prints one line per check
and exits 1 if any check fails. Uses only the standard library.
"""
from __future__ import annotations

import json
import os
import queue
import re
import subprocess
import sys
import threading
from pathlib import Path

TOOLS = {"ps5_assist", "ps5_look", "ps5_play", "ps5_press", "ps5_type", "ps5_home", "ps5_power",
         "ps5_shortcuts", "ps5_save_shortcut",
         "psn_now_playing", "psn_library", "psn_store_search"}
HINTS = ("readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint")
TIMEOUT_S = 30
failures = 0


def check(ok: bool, label: str, detail: str = "") -> None:
    global failures
    failures += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'} {label}" + (f": {detail}" if detail else ""), flush=True)


def check_routes(checkout: Path) -> None:
    """Every path mcp_server.py calls must exist in server.py's routes.

    The unit tests fake the remote server with their own routes, so a path renamed in
    both mcp_server.py and the tests would pass them. This reads the real route table.
    """
    server = (checkout / "server.py").read_text(encoding="utf-8")
    client = (checkout / "mcp_server.py").read_text(encoding="utf-8")
    routes = [(m.upper(), re.compile("^" + re.sub(r"\\{[^/]+\\}", "[^/]+", re.escape(path)) + "$"))
              for m, path in re.findall(r"""web\.(get|post)\(["']([^"']+)["']""", server)]
    calls = [(m, a or b) for m, a, b in re.findall(
        r"""_(?:req|json)\(["'](GET|POST)["'], f?(?:"([^"]+)"|'([^']+)')""", client)]
    # Every call site except the definitions and _json's own pass-through must parse,
    # so a path held in a variable or a new quoting style fails instead of being skipped.
    # _json passes its own arguments on as `_req(method, path`. A keyword call such as
    # `_req(method="GET"` is a real call site and still counts.
    sites = re.findall(r"(?<!def )\b_(?:req|json)\((?!method\s*,)", client)
    check(bool(routes) and bool(calls) and len(calls) == len(sites), "route table read",
          f"{len(routes)} routes, {len(calls)} of {len(sites)} call sites parsed")
    for method, path in calls:
        concrete = re.sub(r"\{[^}]*\}", "x", path)
        ok = any(m == method and rx.match(concrete) for m, rx in routes)
        check(ok, f"route {method} {path}")
    # /api/action/{name} matches any name, so check each name against the handler's branches.
    handler = re.search(r"async def action\(.*?(?=\n(?:async )?def |\Z)", server, re.S)
    handled = set(re.findall(r"""name == ["'](\w+)["']""", handler.group(0) if handler else ""))
    for _, path in calls:
        if path.startswith("/api/action/"):
            tail = path[len("/api/action/"):]
            # Literals compared with == are conditions, not action names.
            for name in re.findall(r"""(?<!== )["'](\w+)["']""", tail) or [tail]:
                check(name in handled, f"action {name}", f"handled: {sorted(handled)}")


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    checkout = Path(sys.argv[1]).resolve()
    check_routes(checkout)
    python = sys.argv[2] if len(sys.argv) > 2 else sys.executable
    # Port 1 is closed on any normal host, so every remote call fails to connect.
    env = dict(os.environ, PS5_REMOTE_URL="http://127.0.0.1:1")
    proc = subprocess.Popen([python, "mcp_server.py"], cwd=checkout, env=env, text=True,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    lines: queue.Queue[str] = queue.Queue()
    errors: list[str] = []

    def pump() -> None:
        for line in proc.stdout:
            lines.put(line)

    def pump_errors() -> None:
        for line in proc.stderr:
            errors.append(line.rstrip())

    threading.Thread(target=pump, daemon=True).start()
    threading.Thread(target=pump_errors, daemon=True).start()

    def send(msg: dict) -> None:
        proc.stdin.write(json.dumps(msg) + "\n")
        proc.stdin.flush()

    def reply(msg_id: int) -> dict:
        while True:
            msg = json.loads(lines.get(timeout=TIMEOUT_S))
            if msg.get("id") == msg_id:
                return msg

    try:
        send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "verify-probe", "version": "1"}}})
        init = reply(1).get("result", {})
        check(init.get("serverInfo", {}).get("name") == "ps5", "initialize",
              f"server {init.get('serverInfo')}, protocol {init.get('protocolVersion')}")
        send({"jsonrpc": "2.0", "method": "notifications/initialized"})

        send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        tools = {t["name"]: t for t in reply(2).get("result", {}).get("tools", [])}
        check(set(tools) == TOOLS, "tools/list names", f"{len(tools)} tools")
        assist = tools.get("ps5_assist", {}).get("inputSchema", {}).get("properties", {})
        check(set(assist) == {"title", "session", "frame", "observation", "observed_title"},
              "ps5_assist accepts observations without arbitrary input")
        press = tools.get("ps5_press", {}).get("inputSchema", {})
        check("assist_id" in press.get("properties", {}) and "assist_id" not in press.get("required", []),
              "ps5_press accepts an optional assist ID")
        for name in sorted(tools):
            ann = tools[name].get("annotations") or {}
            vals = [ann.get(k) for k in HINTS]
            check(all(isinstance(v, bool) for v in vals), f"hints {name}", str(vals))

        send({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
              "params": {"name": "ps5_look", "arguments": {}}})
        res = reply(3).get("result", {})
        text = " ".join(c.get("text", "") for c in res.get("content", []))
        check(res.get("isError") is True and "start.cmd" in text, "ps5_look without server", text[:160])
    except (queue.Empty, OSError, ValueError, KeyError) as err:
        check(False, "server answered", f"{type(err).__name__} {err}, exit code {proc.poll()}")
        for line in errors[-10:]:
            print(f"  server stderr: {line}")
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=10)
    print(f"RESULT {'PASS' if failures == 0 else 'FAIL'} ({failures} failed)")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
