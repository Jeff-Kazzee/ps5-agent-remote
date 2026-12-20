"""Check a finished install: start it with start.cmd and prove each surface answers.

    py tools\\check_install.py "C:\\path to\\ps5-agent-remote"

Run it with any Python 3.11 or newer. It uses only the standard library, so it
does not depend on the packages it is checking. The folder must already hold
.venv and native\\ps5bridge.dll, as docs\\01-install.md leaves it. The checks:

1. ps5bridge.dll imports only DLLs that ship with Windows 10 and 11.
2. The project's .venv Python loads the DLL (libchiaki init, no network).
3. start.cmd, started from another folder, brings the server up on
   127.0.0.1:8765 and prints its address line.
4. The page and /api/state answer, and /api/state reports no PS5 and no link.
5. The browser window start.cmd opened is titled "PS5 Remote", so it shows
   the page and not a connection error. A desktop screenshot is saved.
6. If Microsoft Edge is installed, headless Edge renders the page and its
   script fills in the status pills from /api/state.
7. tools\\connect_agents.py prints a config whose paths exist, and its
   Claude Code command without --apply. Its DeepSeek bundle is written to a
   scratch copy and checked.
8. The MCP server, started exactly as that config says from another folder,
   answers initialize and tools/list over stdio with the nine tools.

It presses nothing, signs in to nothing, calls no tool, applies no agent config
and changes no firewall rule. It stops the server it started. Exits 1 if any
check fails. On a machine with a PS5 on the network, the server's normal status
poll still finds it; nothing here connects to it.
"""
from __future__ import annotations

import argparse
import json
import os
import queue
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

TOOLS = {"ps5_look", "ps5_play", "ps5_press", "ps5_type", "ps5_home", "ps5_power",
         "psn_now_playing", "psn_library", "psn_store_search"}
HINTS = ("readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint")
# DLLs every Windows 10 and 11 install has. api-ms-win-* names are the Universal CRT and
# core API sets, which are part of Windows 10 and later.
SYSTEM_DLLS = {"kernel32.dll", "advapi32.dll", "ws2_32.dll", "user32.dll", "bcrypt.dll",
               "iphlpapi.dll", "ntdll.dll", "shell32.dll", "ole32.dll", "crypt32.dll",
               "secur32.dll", "msvcrt.dll", "ucrtbase.dll"}
WINDOWS = os.name == "nt"
failures = 0
scratch_dirs: list[Path] = []


def check(ok: bool, label: str, detail: str = "") -> bool:
    global failures
    failures += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'} {label}" + (f": {detail}" if detail else ""), flush=True)
    return ok


def pe_imports(path: Path) -> list[str]:
    """Names of the DLLs a PE file imports, read from its import directory."""
    data = path.read_bytes()
    pe = struct.unpack_from("<I", data, 0x3C)[0]
    if data[pe:pe + 4] != b"PE\0\0":
        raise ValueError("not a PE file")
    sections_count = struct.unpack_from("<H", data, pe + 6)[0]
    opt_size = struct.unpack_from("<H", data, pe + 20)[0]
    opt = pe + 24
    magic = struct.unpack_from("<H", data, opt)[0]
    dirs = opt + (112 if magic == 0x20B else 96)
    import_rva = struct.unpack_from("<I", data, dirs + 8)[0]
    sections = []
    for i in range(sections_count):
        s = opt + opt_size + 40 * i
        vsize, va, raw_size, raw_ptr = struct.unpack_from("<IIII", data, s + 8)
        sections.append((va, max(vsize, raw_size), raw_ptr))

    def offset(rva: int) -> int:
        for va, size, raw in sections:
            if va <= rva < va + size:
                return rva - va + raw
        raise ValueError(f"RVA {rva:#x} is in no section")

    names, pos = [], offset(import_rva)
    while True:
        name_rva = struct.unpack_from("<I", data, pos + 12)[0]
        if name_rva == 0:
            return names
        start = offset(name_rva)
        names.append(data[start:data.index(b"\0", start)].decode("ascii"))
        pos += 20


def run(cmd: list[str], cwd: Path, timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=cwd, capture_output=True, timeout=timeout,
                          stdin=subprocess.DEVNULL)


def text(raw: bytes) -> str:
    return raw.decode("utf-8", errors="replace").strip()


def scratch(prefix: str) -> Path:
    path = Path(tempfile.mkdtemp(prefix=prefix)).resolve()  # long names, not 8.3 ones from %TEMP%
    scratch_dirs.append(path)
    return path


def get(url: str, timeout: float = 5.0) -> tuple[int, str, bytes]:
    with urllib.request.urlopen(url, timeout=timeout) as res:
        return res.status, res.headers.get("Content-Type", ""), res.read()


def screenshot(path: Path) -> bool:
    """Save the desktop as PNG, to show what the browser start.cmd opened is showing."""
    ps = ("Add-Type -AssemblyName System.Windows.Forms,System.Drawing; "
          "$b = [System.Windows.Forms.SystemInformation]::VirtualScreen; "
          "$i = New-Object System.Drawing.Bitmap $b.Width, $b.Height; "
          "[System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size); "
          f"$i.Save('{path}')")
    try:
        subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                       capture_output=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return path.exists()


def browser_titles() -> list[str]:
    """Titles of the open browser windows."""
    ps = ("Get-Process msedge, chrome, firefox -ErrorAction SilentlyContinue | "
          "Where-Object MainWindowTitle | ForEach-Object MainWindowTitle")
    try:
        res = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                             capture_output=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return []
    return [line.strip() for line in text(res.stdout).splitlines() if line.strip()]


def find_edge() -> str | None:
    for base in (os.environ.get("ProgramFiles(x86)"), os.environ.get("ProgramFiles")):
        if base:
            exe = Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe"
            if exe.exists():
                return str(exe)
    return shutil.which("msedge")


def stop(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    if WINDOWS:
        # start.cmd runs Python as a child of cmd.exe, so stop the whole tree.
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                       capture_output=True, timeout=30)
    else:
        proc.terminate()
    try:
        proc.wait(timeout=20)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=20)


def mcp_tools_list(command: str, args: list[str], cwd: Path, log: Path) -> None:
    """Start the MCP server as an agent app would and ask for its tools over stdio."""
    proc = subprocess.Popen([command, *args], cwd=cwd, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, encoding="utf-8", errors="replace")
    lines: queue.Queue[str] = queue.Queue()
    errors: list[str] = []
    threading.Thread(target=lambda: [lines.put(x) for x in proc.stdout], daemon=True).start()
    threading.Thread(target=lambda: [errors.append(x.rstrip()) for x in proc.stderr],
                     daemon=True).start()

    def send(msg: dict) -> None:
        proc.stdin.write(json.dumps(msg) + "\n")
        proc.stdin.flush()

    def reply(msg_id: int) -> dict:
        while True:
            msg = json.loads(lines.get(timeout=60))
            if msg.get("id") == msg_id:
                return msg

    try:
        send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "check-install", "version": "1"}}})
        init = reply(1).get("result", {})
        check(init.get("serverInfo", {}).get("name") == "ps5", "MCP initialize over stdio",
              f"server {init.get('serverInfo')}, protocol {init.get('protocolVersion')}")
        send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        tools = {t["name"]: t for t in reply(2).get("result", {}).get("tools", [])}
        check(set(tools) == TOOLS, "MCP tools/list", ", ".join(sorted(tools)))
        bad = [n for n, t in tools.items()
               if not all(isinstance((t.get("annotations") or {}).get(k), bool) for k in HINTS)]
        check(not bad, "MCP tool hints are all booleans", ", ".join(bad))
    except (queue.Empty, OSError, ValueError, KeyError) as err:
        check(False, "MCP server answered", f"{type(err).__name__} {err}, exit code {proc.poll()}")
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
        log.write_text("\n".join(errors) + "\n", encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("install", type=Path, help="the project folder, as docs/01-install.md leaves it")
    ap.add_argument("--logs", type=Path, help="folder for the server console and MCP stderr logs")
    ap.add_argument("--ready-timeout", type=float, default=120.0)
    a = ap.parse_args()
    # Window titles and logs can hold characters the console code page lacks.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    root = a.install.resolve()
    logs = (a.logs or Path(tempfile.mkdtemp(prefix="ps5-check-logs-"))).resolve()
    logs.mkdir(parents=True, exist_ok=True)
    elsewhere = scratch("ps5-cwd-")  # proves nothing relies on the cwd
    venv_py = root / ".venv" / ("Scripts/python.exe" if WINDOWS else "bin/python")
    dll = root / "native" / "ps5bridge.dll"
    port = int(os.environ.get("REMOTE_PORT", "8765"))
    base = f"http://127.0.0.1:{port}"
    print(f"install: {root}\npython running this check: {sys.version.split()[0]}", flush=True)

    if not (check(venv_py.exists(), "venv Python present", str(venv_py))
            and check(dll.exists(), "ps5bridge.dll present", str(dll))):
        return 1

    # 1. Only system DLLs, so a PC without Visual C++ runtimes or build tools can load it.
    try:
        imports = pe_imports(dll)
        extra = [n for n in imports
                 if n.lower() not in SYSTEM_DLLS and not n.lower().startswith(("api-ms-win-crt-", "api-ms-win-core-"))]
        check(bool(imports) and not extra, "ps5bridge.dll imports only Windows system DLLs",
              ", ".join(imports) + (f"; not part of Windows: {', '.join(extra)}" if extra else ""))
    except (ValueError, struct.error, IndexError) as err:
        check(False, "ps5bridge.dll import table read", str(err))

    # 2. The venv loads it.
    res = run([str(venv_py), "-c", "import sys, ps5native; ps5native.dll(); print('dll loaded by', sys.version.split()[0])"], root)
    check(res.returncode == 0, "venv Python loads ps5bridge.dll", text(res.stdout) or text(res.stderr)[-400:])

    # 3. start.cmd from another folder, as a double-click or a shortcut would run it.
    console = logs / "server-console.log"
    if WINDOWS:
        launch, launcher = ["cmd.exe", "/d", "/c", str(root / "start.cmd")], "start.cmd"
    else:  # Lets the check itself be tried off Windows. start.cmd is what Windows runs.
        launch, launcher = [str(venv_py), str(root / "server.py")], "server.py (not Windows)"
    try:
        get(base + "/api/state", timeout=1)
        check(False, f"port {port} free before start", "something already answers there")
        return 1
    except OSError:
        pass
    started = time.monotonic()
    with console.open("wb") as out:
        server = subprocess.Popen(launch, cwd=elsewhere, stdin=subprocess.DEVNULL,
                                  stdout=out, stderr=subprocess.STDOUT)
    try:
        state = None
        while time.monotonic() - started < a.ready_timeout and server.poll() is None:
            try:
                status, _, body = get(base + "/api/state", timeout=2)
                if status == 200:
                    state = json.loads(body)
                    break
            except (OSError, ValueError):
                pass
            time.sleep(0.25)
        ready_s = time.monotonic() - started
        head = console.read_bytes().decode("utf-8", errors="replace")
        if not check(state is not None, f"{launcher} brings the server up",
                     f"answered after {ready_s:.1f}s" if state is not None
                     else f"exit code {server.poll()} after {ready_s:.1f}s; console:\n{head[-1500:]}"):
            return 1
        check(f"PS5 Agent Remote: http://127.0.0.1:{port}" in head, "console prints the address line",
              head.strip().splitlines()[0] if head.strip() else "(no output)")

        # 4. Page and state.
        status, ctype, body = get(base + "/")
        page = body.decode("utf-8", errors="replace")
        check(status == 200 and ctype.startswith("text/html") and "<title>PS5 Remote</title>" in page,
              "page / answers", f"{status} {ctype}, {len(body)} bytes")
        want = {"reachable", "power", "linked", "connected", "signed_in", "message"}
        check(want <= set(state) and state["connected"] is False and state["linked"] is False
              and state["signed_in"] is None, "/api/state answers with no PS5, link or sign-in",
              json.dumps({k: state.get(k) for k in sorted(want)}))
        time.sleep(3)  # one discovery round, so the page has a status message to show

        # 5. The browser start.cmd opened shows the page, not a connection error.
        if WINDOWS:
            titles: list[str] = []
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                titles = browser_titles()
                if any(t.startswith("PS5 Remote") for t in titles):
                    break
                time.sleep(1)
            if titles:
                check(any(t.startswith("PS5 Remote") for t in titles),
                      "the browser start.cmd opened shows the page", "; ".join(titles))
            else:
                print("SKIP browser opened by start.cmd: no browser window found", flush=True)
            if screenshot(logs / "desktop-after-start.png"):
                print(f"desktop screenshot: {logs / 'desktop-after-start.png'}", flush=True)
        status, _, body = get(base + "/api/psn/status")
        check(status == 200 and json.loads(body).get("configured") is False,
              "/api/psn/status answers, not configured", body.decode()[:200])

        # 6. A browser runs the page's script against the server.
        edge = find_edge() if WINDOWS else None
        if edge:
            profile = scratch("ps5-edge-")
            try:
                res = run([edge, "--headless=new", "--disable-gpu", "--no-first-run",
                           f"--user-data-dir={profile}", "--virtual-time-budget=8000",
                           "--dump-dom", base + "/"], elsewhere, timeout=120)
                dom = text(res.stdout)
                (logs / "edge-dom.html").write_text(dom, encoding="utf-8")
                pills = re.findall(r'id="(power|link|app)"[^>]*>([^<]*)<', dom)
                check(dict(pills) == {"power": "PS5 offline", "link": "Not linked", "app": "Not found"},
                      "headless Edge renders the page from /api/state", str(pills) or text(res.stderr)[-400:])
            except subprocess.TimeoutExpired:
                check(False, "headless Edge renders the page from /api/state", "Edge did not finish in 120s")
        else:
            print("SKIP headless browser: Microsoft Edge not found", flush=True)

        # 7. Agent setup helper, printing only.
        helper = root / "tools" / "connect_agents.py"
        res = run([str(venv_py), str(helper), "json"], elsewhere)
        try:
            entry = json.loads(res.stdout)["mcpServers"]["ps5"]
            command, args = entry["command"], entry["args"]
            check(Path(command) == venv_py and args == [str(root / "mcp_server.py")]
                  and Path(command).exists() and Path(args[0]).exists(),
                  "connect_agents.py json points at this install", f"{command} {args}")
        except (ValueError, KeyError, TypeError) as err:
            check(False, "connect_agents.py json", f"{err}; {text(res.stderr)[-400:]}")
            command, args = str(venv_py), [str(root / "mcp_server.py")]
        res = run([str(venv_py), str(helper), "claude"], elsewhere)
        out = text(res.stdout)
        quoted = all(f'"{p}"' in out for p in (str(venv_py), str(root / "mcp_server.py")) if " " in p)
        check(res.returncode == 0 and out.startswith("claude mcp add -s user ps5 -- ") and quoted,
              "connect_agents.py claude prints the command without running it", out)
        copy = scratch("ps5-dsh-")
        shutil.copytree(root / "tools", copy / "tools")
        shutil.copy2(root / "mcp_server.py", copy / "mcp_server.py")
        res = run([str(venv_py), str(copy / "tools" / "connect_agents.py"), "dsh"], elsewhere)
        patch = copy / "dsh-bundle" / "cordis.patch.yml"
        body = patch.read_text(encoding="utf-8") if patch.exists() else ""
        fields = dict(re.findall(r"^\s+(command|cwd): (.+)$", body, re.M))
        arg = re.search(r"^\s+args:\n\s+- (.+)$", body, re.M)

        def same(value: str | None, want: Path) -> bool:
            return bool(value) and Path(value).exists() and os.path.samefile(value, want)

        check(res.returncode == 0 and same(fields.get("command"), venv_py)
              and same(arg and arg.group(1), copy / "mcp_server.py") and same(fields.get("cwd"), copy),
              "connect_agents.py dsh writes a bundle with this install's paths",
              body.strip() or text(res.stderr)[-400:])

        # 8. MCP over stdio, launched the way the printed config launches it.
        mcp_tools_list(command, args, elsewhere, logs / "mcp-stderr.log")
        check(server.poll() is None, "server still running after the checks")
    finally:
        stop(server)
        time.sleep(1)
        try:
            get(base + "/api/state", timeout=2)
            check(False, "server stopped", "it still answers")
        except OSError:
            print("server stopped", flush=True)
        print(f"logs: {logs}", flush=True)
        for path in scratch_dirs:
            shutil.rmtree(path, ignore_errors=True)

    print(f"RESULT {'PASS' if failures == 0 else 'FAIL'} ({failures} failed)")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
