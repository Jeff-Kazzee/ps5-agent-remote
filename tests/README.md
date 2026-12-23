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
or `node --test tests/browser-remote.test.cjs`. The control setups have their own,
`node --test tests/browser-setups.test.cjs`.

The tests serve the local HTML with fake HTTP and WebSocket responses.
Leave the remote server stopped. No PS5, account or saved browser profile
is needed. The release tests check simulated disconnects, held inputs
and delayed pictures. The Assist checks exercise the actual Stop button with click, Enter and Space.

The zoom test sets Chrome's default page zoom in a temporary
profile and checks its effect on both viewport width and pixel ratio.
