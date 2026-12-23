// See tests/README.md for the pinned Playwright setup and Chrome requirement.
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

const LINKED = { reachable: true, linked: true, power: 'on', signed_in: 'player', name: 'PS5-1' };

// answers: path -> reply, or a function of the posted body. Tests change it as the PS5 changes.
async function open(t, answers, url = 'http://remote.test/setup') {
  const context = await browser.newContext({ viewport: { width: 1000, height: 780 } });
  const page = await context.newPage();
  t.after(() => context.close());
  page.setDefaultTimeout(5000);
  const errors = [], posts = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  answers['/api/setup'] ??= { saved: true, start_with_windows: false };
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/setup') return route.fulfill({ path: path.join(__dirname, '../web/setup.html'), contentType: 'text/html' });
    if (pathname === '/') return route.fulfill({ body: '<title>The remote</title>', contentType: 'text/html' });
    const body = route.request().postDataJSON();
    if (body) posts.push([pathname, body]);
    const answer = answers[pathname];
    if (answer === 'gone') return route.abort();
    if (answer === undefined) return route.abort();
    return route.fulfill({ json: typeof answer === 'function' ? await answer(body) : answer });
  });
  await page.routeWebSocket('**/ws', socket => socket.send(JSON.stringify({ type: 'manual', key: 'k1' })));
  page.on('request', r => { if (r.url().endsWith('/wake')) posts.push(['key', r.headers()['x-manual-key']]); });
  await page.goto(url);
  return { page, posts, context };
}
const heading = (page, name) => page.getByRole('heading', { level: 1, name }).waitFor();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const status = (page, text) => page.getByRole('status').filter({ hasText: text }).waitFor();
async function tabTo(page, locator) {
  for (let i = 0; i < 40; i++) {
    if (await locator.evaluate(el => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  assert.fail('Tab never reached the control');
}

test('first setup works from start to finish with the keyboard alone', async t => {
  const state = { reachable: true, power: 'on', name: 'PS5-1' };
  const { page, posts } = await open(t, {
    '/api/setup': { saved: false, start_with_windows: false },
    '/api/state': () => state,
    '/api/sign-in': { ok: true, user: 'player' },
    '/api/setup/find': () => ({ ok: true, state }),
    '/api/link': ({ pin }) => pin === '12345678' ? { ok: true, nickname: 'PS5-1' } : { ok: false, error: 'Linking failed' },
    '/api/setup/start-with-windows': ({ on }) => ({ ok: true, start_with_windows: on }),
  });
  const press = async name => { await tabTo(page, button(page, name)); await page.keyboard.press('Enter'); };
  await heading(page, 'Set up PS5 Remote');
  await press('Start');
  await heading(page, 'Sign in to PlayStation');
  // A new step puts focus on its heading, so a screen reader starts reading there.
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Sign in to PlayStation');
  await tabTo(page, page.getByLabel('Or paste the code here yourself'));
  await page.keyboard.type('code');
  await page.keyboard.press('Enter');
  await heading(page, 'Turn on Remote Play on your PS5');
  await status(page, 'Signed in as player');
  await press('Remote Play is on');
  await heading(page, 'Link this PC to your PS5');
  await status(page, 'Found PS5-1');
  await tabTo(page, page.getByLabel('Number from the TV'));
  await page.keyboard.type('1234');
  await page.keyboard.press('Enter');
  await status(page, 'You have 4');
  await page.keyboard.type(' 5679');
  await page.keyboard.press('Enter');
  await status(page, 'Linking failed');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('8');
  await page.keyboard.press('Enter');
  await heading(page, 'Your PS5 is linked');
  const auto = page.getByRole('checkbox', { name: 'Open PS5 Remote when I sign in to Windows' });
  await tabTo(page, auto);
  await page.keyboard.press('Space');
  await status(page, 'will open when you sign in');
  assert.ok(await auto.isChecked());
  await tabTo(page, page.getByRole('link', { name: 'Open PS5 Remote' }));
  await page.keyboard.press('Enter');
  await page.waitForURL('http://remote.test/#live');
  assert.deepEqual(posts.map(([url]) => url), ['/api/sign-in', '/api/setup/find', '/api/link', '/api/link', '/api/setup/start-with-windows']);
});

test('with two PS5s the player picks one, and enters the TV number with single clicks', async t => {
  const state = { reachable: true, power: 'on', signed_in: 'player' };
  const { page, posts } = await open(t, {
    '/api/setup': { saved: false, start_with_windows: null },
    '/api/setup/find': ({ ip }) => ip ? { ok: true, state: { ...state, name: 'Bedroom' } } : { ok: false, state,
      error: 'More than one', choices: [{ ip: '10.0.0.4', name: 'Den', linked: true }, { ip: '10.0.0.5', name: 'Bedroom' }] },
    '/api/state': { reachable: true, power: 'on', signed_in: 'player' },
    '/api/link': { ok: true },
  });
  await button(page, 'Remote Play is on').click();
  await button(page, 'Den, 10.0.0.4 (already linked)').waitFor();
  await button(page, 'Link this PC').click();
  await status(page, 'First choose which PS5');
  await button(page, 'Bedroom, 10.0.0.5').click();
  await status(page, 'Found Bedroom');
  for (const key of ['9', 'Clear', '1', '2', '3', '4', '5', '6', '7', '7', 'Delete', '0', '9']) await button(page, key).click();
  await status(page, '8 of 8 digits');
  await button(page, 'Link this PC').click();
  await heading(page, 'Your PS5 is linked');
  assert.deepEqual(posts, [['/api/setup/find', { linking: true }], ['/api/setup/find', { ip: '10.0.0.5' }], ['/api/link', { pin: '12345670', host: '10.0.0.5' }]]);
  // Without a Windows shortcut there is nothing to start, so nothing is offered.
  assert.equal(await page.getByRole('checkbox').count(), 0);
});

test('paste my code reads the copied text, and explains a refusal', async t => {
  const { page, posts, context } = await open(t, {
    '/api/setup': { saved: false }, '/api/state': {}, '/api/sign-in': { ok: false, error: 'Not a code' },
  });
  await button(page, 'Start').click();
  // The test page is not on a local address, so the browser offers it no clipboard.
  await button(page, 'Paste my code').click();
  await status(page, 'Ctrl+V');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'code');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => 'copied' } }));
  await button(page, 'Paste my code').click();
  await status(page, 'Not a code');
  assert.deepEqual(posts, [['/api/sign-in', { npsso: 'copied' }]]);
});

test('a linked PS5 that is on opens the remote with no click and no controller input', async t => {
  const { page, posts } = await open(t, { '/api/state': LINKED });
  await page.waitForURL('http://remote.test/#live');
  assert.deepEqual(posts, []);
});

test('a resting PS5 is woken with one click, and the remote then opens', async t => {
  let state = { ...LINKED, power: 'standby' };
  const { page, posts } = await open(t, { '/api/state': () => state, '/api/action/wake': { ok: true } }, 'about:blank');
  await page.clock.install();
  await page.goto('http://remote.test/setup');
  await heading(page, 'Your PS5 is in rest mode');
  await button(page, 'Wake PS5').click();
  await status(page, 'about 20 seconds');
  state = { reachable: false };  // It can go quiet while it wakes.
  await page.clock.runFor(5000);
  await heading(page, 'Your PS5 is in rest mode');
  state = { ...LINKED, power: 'standby' };
  await page.clock.fastForward(61000);
  await status(page, 'did not wake');
  await page.clock.runFor(5000);  // It stays there to be read.
  await status(page, 'did not wake');
  state = LINKED;
  await page.waitForURL('http://remote.test/#live');
  assert.deepEqual(posts.sort(), [['/api/action/wake', {}], ['key', 'k1']]);
});

test('a PS5 that moved or is missing never leads to linking again', async t => {
  let found = { ok: false, error: 'No PS5 answered.', state: { reachable: false } };
  const { page } = await open(t, { '/api/state': { reachable: false, signed_in: 'player' }, '/api/setup/find': () => found });
  await heading(page, "Can't find your PS5");
  await status(page, 'No PS5 answered');
  assert.equal(await button(page, 'Link this PC').count(), 0);
  found = { ok: false, other: 'Bedroom', state: { reachable: false } };
  await button(page, 'Find my PS5').click();
  await heading(page, 'This is a different PS5');
  await page.getByText('Bedroom answered').waitFor();
  await page.waitForTimeout(4500);  // The choice stays, however long the player takes.
  await heading(page, 'This is a different PS5');
  found = { ok: true, state: LINKED };
  // The page looks again by itself, and finds the new address without a click.
  await page.waitForURL('http://remote.test/#live', { timeout: 15000 });
});

test('settings turn the remote off, and every control is named and large', async t => {
  const answers = { '/api/state': LINKED, '/api/setup/quit': { ok: true } };
  const { page } = await open(t, answers, 'http://remote.test/setup?settings');
  await heading(page, 'PS5 Remote settings');
  const small = await page.evaluate(() => {
    const bad = [];
    for (const section of document.querySelectorAll('section')) {
      const was = section.hidden;
      section.hidden = false;
      for (const el of section.querySelectorAll('button, a, input:not([type=checkbox]), .check')) {
        const { width, height } = el.getBoundingClientRect();
        if (width < 44 || height < 44 || !(el.textContent.trim() || el.labels?.length)) bad.push(el.outerHTML);
      }
      section.hidden = was;
    }
    return bad;
  });
  assert.deepEqual(small, []);
  await page.setViewportSize({ width: 320, height: 600 });  // The same as 400% zoom.
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button(page, 'Turn off PS5 Remote').click();
  await status(page, 'Turning off');  // Until the server has really stopped.
  answers['/api/setup'] = 'gone';
  await heading(page, 'PS5 Remote is off');
});

test('the remote page turns Live view on when the start page asks for it', async t => {
  for (const [hash, expected] of [['#live', true], ['', false]]) {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.route('**/*', route => route.request().url() === 'http://remote.test/'
      ? route.fulfill({ path: path.join(__dirname, '../web/index.html'), contentType: 'text/html' }) : route.abort());
    await page.addInitScript(() => {
      window.posts = [];
      window.WebSocket = class extends EventTarget {
        readyState = 1;
        constructor(url) {
          super();
          if (url.endsWith('/ws')) setTimeout(() => {
            const e = new MessageEvent('message', { data: '{"type":"manual","key":"k1"}' });
            this.onmessage?.(e);
            this.dispatchEvent(e);
          });
        }
        send() {}
        close() {}
      };
      window.fetch = async (url, options = {}) => {
        if (options.method === 'POST') window.posts.push(`${url} ${options.headers['X-Manual-Key']}`);
        if (url.startsWith('/api/screen')) return new Promise(() => {});
        return Response.json(url === '/api/activity' ? [] : { ok: true, reachable: true, linked: true, power: 'on' });
      };
    });
    await page.goto(`http://remote.test/${hash}`);
    await page.waitForTimeout(500);
    assert.equal(await page.locator('#live').isChecked(), expected);
    assert.deepEqual(await page.evaluate(() => window.posts), expected ? ['/api/action/connect k1'] : []);
  }
});

test('Live view still starts by itself when the first connection drops, and only once', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', route => route.request().url() === 'http://remote.test/'
    ? route.fulfill({ path: path.join(__dirname, '../web/index.html'), contentType: 'text/html' }) : route.abort());
  await page.addInitScript(() => {
    window.sockets = [];
    window.WebSocket = class {
      readyState = 1;
      constructor(url) { if (url.endsWith('/ws')) sockets.push(this); }
      send() {}
      close() {}
    };
    window.fetch = async url => url.startsWith('/api/screen') ? new Promise(() => {})
      : Response.json(url === '/api/activity' ? [] : { ok: true, reachable: true, linked: true, power: 'on' });
  });
  const key = () => page.evaluate(() => sockets.at(-1).onmessage({ data: '{"type":"manual","key":"k1"}' }));
  const drop = async () => {
    const before = await page.evaluate(() => { sockets.at(-1).readyState = 3; sockets.at(-1).onclose(); return sockets.length; });
    await page.waitForFunction(n => sockets.length > n, before);
  };
  await page.goto('http://remote.test/#live');
  await drop();
  assert.equal(await page.locator('#live').isChecked(), false);
  await key();
  assert.equal(await page.locator('#live').isChecked(), true);
  await drop();
  await key();
  assert.equal(await page.locator('#live').isChecked(), false, 'later it is the player who turns it on');
});

test('signing in again on a linked PC does not ask to link it again', async t => {
  const { page } = await open(t, { '/api/state': LINKED, '/api/sign-in': { ok: true, user: 'player2' } }, 'http://remote.test/setup?settings');
  await button(page, 'Sign in to PlayStation again').click();
  await page.getByLabel('Or paste the code here yourself').fill('code');
  await button(page, 'Check my code').click();
  await heading(page, 'PS5 Remote settings');
  await page.getByText('Signed in as player2. This PC is linked').waitFor();
});

test('a number sent while the page is still searching is not lost', async t => {
  let searched;
  const search = new Promise(resolve => { searched = resolve; });
  const state = { reachable: true, power: 'on', signed_in: 'player' };
  const { page, posts } = await open(t, {
    '/api/setup': { saved: false }, '/api/state': state, '/api/link': { ok: true },
    '/api/setup/find': () => search,
  });
  await button(page, 'Remote Play is on').click();
  await page.getByLabel('Number from the TV').fill('12345678');
  await button(page, 'Link this PC').click();
  await status(page, 'Linking');
  assert.deepEqual(posts.map(([url]) => url), ['/api/setup/find']);
  searched({ ok: true, state });
  await heading(page, 'Your PS5 is linked');
});

test('a second setup page cannot change which PS5 this one links', async t => {
  const den = { reachable: true, power: 'on', signed_in: 'player', name: 'Den', host: '10.0.0.4' };
  let current = den;
  const { page, posts } = await open(t, {
    '/api/setup': { saved: false }, '/api/state': () => current, '/api/link': { ok: true },
    '/api/setup/find': { ok: true, state: den },
  });
  await button(page, 'Remote Play is on').click();
  await status(page, 'Found Den');
  current = { ...den, name: 'Bedroom', host: '10.0.0.5' };  // Another page chose this one.
  await page.waitForResponse('**/api/state');
  await page.waitForResponse('**/api/state');
  assert.match(await page.locator('#seen').textContent(), /Found Den/);
  await page.getByLabel('Number from the TV').fill('12345678');
  await button(page, 'Link this PC').click();
  await heading(page, 'Your PS5 is linked');
  assert.deepEqual(posts.at(-1), ['/api/link', { pin: '12345678', host: '10.0.0.4' }]);
});

test('a number sent during a search does not link when the search finds two PS5s', async t => {
  let searched;
  const search = new Promise(resolve => { searched = resolve; });
  const state = { reachable: true, power: 'on', signed_in: 'player' };
  const { page, posts } = await open(t, {
    '/api/setup': { saved: false }, '/api/state': state, '/api/link': { ok: true },
    '/api/setup/find': () => search,
  });
  await button(page, 'Remote Play is on').click();
  await page.getByLabel('Number from the TV').fill('12345678');
  await button(page, 'Link this PC').click();
  await status(page, 'Linking');
  searched({ ok: false, state, error: 'More than one', choices: [{ ip: '10.0.0.4', name: 'Den' }, { ip: '10.0.0.5', name: 'Bedroom' }] });
  await status(page, 'First choose which PS5');
  assert.deepEqual(posts.map(([url]) => url), ['/api/setup/find']);
});

test('a late answer does not take the player off the step they went back to', async t => {
  let asked, answer;
  const polled = new Promise(resolve => { asked = resolve; });
  const late = new Promise(resolve => { answer = resolve; });
  const answers = { '/api/state': LINKED, '/api/setup/find': { ok: true, state: LINKED } };
  const { page } = await open(t, answers, 'http://remote.test/setup?settings');
  await button(page, 'Link a PS5').click();
  await button(page, 'Remote Play is on').click();
  await status(page, 'Found PS5-1');
  answers['/api/state'] = () => { asked(); return late; };
  await polled;
  await button(page, 'Back').click();
  await heading(page, 'Turn on Remote Play on your PS5');
  const answered = page.waitForResponse('**/api/state');
  answer(LINKED);
  await (await answered).finished();
  await page.waitForTimeout(200);
  assert.equal(page.url(), 'http://remote.test/setup?settings');
  await heading(page, 'Turn on Remote Play on your PS5');
});

test('going back during a search cancels the number that was waiting to be sent', async t => {
  let searched;
  const search = new Promise(resolve => { searched = resolve; });
  const state = { reachable: true, power: 'on', signed_in: 'player' };
  const { page, posts } = await open(t, {
    '/api/setup': { saved: false }, '/api/state': state, '/api/link': { ok: true },
    '/api/setup/find': () => search,
  });
  await button(page, 'Remote Play is on').click();
  await page.getByLabel('Number from the TV').fill('12345678');
  await button(page, 'Link this PC').click();
  await status(page, 'Linking');
  await button(page, 'Back').click();
  searched({ ok: true, state });
  await page.waitForTimeout(300);
  await heading(page, 'Turn on Remote Play on your PS5');
  assert.deepEqual(posts.map(([url]) => url), ['/api/setup/find']);
});
