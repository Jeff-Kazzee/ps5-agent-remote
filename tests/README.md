# Offline browser checks

Install Node.js 22 or newer with npm and the stable desktop version of
[Google Chrome](https://www.google.com/chrome/). On Windows, the following
commands install both with winget if needed.

```powershell
winget install --id OpenJS.NodeJS.LTS --exact
winget install --id Google.Chrome --exact
```

From the repository root in a new terminal, run

```sh
npm ci --prefix tests
npm test --prefix tests
```

Use `npm.cmd` if PowerShell blocks the npm script. The lockfile pins Playwright.
The tests use the installed Chrome channel, so you can skip the Playwright
browser download. To run one suite use `node --test tests/browser-release.test.cjs`
or `node --test tests/browser-remote.test.cjs`.

The tests serve the local HTML with fake HTTP and WebSocket responses.
Leave the remote server stopped. No PS5, account or saved browser profile
is needed. The release tests check simulated disconnects, held inputs
and delayed pictures. The Assist checks exercise the actual Stop button with click, Enter and Space.

The zoom test sets Chrome's default page zoom in a temporary
profile and checks its effect on both viewport width and pixel ratio.

## Shared controller actions

Keyboard, pointer, mouse clicks on live video and click-to-hold resolve
to the same action IDs in `web/index.html`. Each input owns its press.
An asynchronous adapter such as the direct voice listener should call
`createControlSource(voiceSession)` with the session ID captured when
listening started. The server checks this ID before taking ownership and
again before applying input. A stale result cannot reconnect the console
or take control from Assist. Use the returned
function for one independent input. For example, a recognized phrase
mapped to Cross calls `source("CROSS", "tap")`. To hold a direction, use
`source("LEFT_UP", "press")` and `source("LEFT_UP", "release")` on the
same source. Stick directions use press and release only. A false return
means the action was rejected. Never replay rejected results.

Resolve phrases to validated actions, never key events, labels or HTTP
requests. `source("RELEASE_ALL", "tap")` releases all manual inputs and
invalidates pending results. Each new recognition gesture needs a new
source. Agent requests still use the separate Assist path.

The shared-action test simulates the adapter directly. The direct voice
cases in `browser-release.test.cjs` also load `web/voice.js` and exercise
its actual callback handlers with a fake browser speech engine, including
partial, duplicate, delayed and ambiguous results. Use
`node --test --test-name-pattern="direct voice" tests/browser-release.test.cjs`.
These tests use no microphone, model, language pack download or console.
Speech accuracy, permissions and real PS5 timing need separate checks.
