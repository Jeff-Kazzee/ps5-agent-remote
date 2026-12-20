// Optional. With Playwright and Chrome installed, run node --test tests/browser-release.test.cjs
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

async function remote(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => route.request().url() === 'http://remote.test/'
    ? route.fulfill({ path: path.join(__dirname, '../web/index.html'), contentType: 'text/html' })
    : route.abort());
  await page.addInitScript(() => {
    window.commands = [];
    window.sockets = [];
    window.WebSocket = class {
      readyState = 1;
      constructor() { sockets.push(this); }
      send(data) { commands.push(JSON.parse(data)); }
      close() { this.readyState = 3; this.onclose(); }
      reset(seq) { this.onmessage({ data: JSON.stringify({ type: 'input_reset', seq }) }); }
    };
    window.fetch = async (url, options) => {
      if (options?.method === 'POST') commands.push(url);
      return Response.json(url === '/api/activity' ? [] : {
        ok: true, connected: true, linked: true, power: 'on',
      });
    };
  });
  await page.goto('http://remote.test/');
  return page;
}

const sent = page => page.evaluate(() => commands.splice(0));
const release = seq => ({ type: 'release_all', seq });
const button = (button, action, seq) => ({ type: 'button', button, action, seq });
const isNeutral = async page => {
  assert.equal(await page.locator('[data-b].down').count(), 0);
  assert.ok(await page.locator('.stick .knob').evaluateAll(knobs => knobs.every(k => !k.style.transform)));
};

test('blur releases a trigger and stick together, without late movement or keyup', async t => {
  const page = await remote(t);
  const stick = page.locator('[data-stick="left"]');
  await stick.hover({ position: { x: 95, y: 60 } });
  await page.keyboard.down('1');
  await page.mouse.down();
  const [down, move] = await sent(page);
  assert.deepEqual(down, button('L2', 'press', 1));
  assert.ok(move.type === 'stick' && move.x > 0 && move.seq === 2);
  assert.equal(move.phase, 'start');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await isNeutral(page);
  await page.mouse.move(30, 30);
  await page.mouse.up();
  await page.keyboard.up('1');
  assert.deepEqual(await sent(page), [release(3)]);
});

test('stick drags distinguish fresh input from in-flight motion', async t => {
  const page = await remote(t);
  await page.locator('[data-stick="left"]').hover();
  await page.mouse.down();
  // The remote limits drag frames to one per 40 ms.
  await page.waitForTimeout(60);
  await page.mouse.move(30, 30);
  await page.mouse.up();
  const frames = await sent(page);
  assert.deepEqual(frames.map(f => f.phase), ['start', 'move', 'end']);
  assert.deepEqual([frames[2].x, frames[2].y], [0, 0]);
});

test('hiding the page and leaving it clear pointer holds once', async t => {
  const page = await remote(t);
  await page.locator('[data-b="R2"]').hover();
  await page.mouse.down();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await isNeutral(page);
  await page.mouse.up();
  await page.keyboard.press('ArrowLeft');
  assert.deepEqual(await sent(page), [button('R2', 'press', 1), release(2)]);
  await page.evaluate(() => { delete document.hidden; });
  await page.keyboard.down('ArrowRight');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.keyboard.up('ArrowRight');
  assert.deepEqual(await sent(page), [button('RIGHT', 'press', 3), release(4)]);
});

test('disconnect releases before the HTTP request', async t => {
  const page = await remote(t);
  await page.keyboard.down('q');
  await page.locator('[data-act="disconnect"]').click();
  await page.keyboard.up('q');
  await isNeutral(page);
  assert.deepEqual(await sent(page), [button('L1', 'press', 1), release(2), '/api/action/disconnect']);
});

test('Enter and Space on a focused Stop action never send Cross', async t => {
  const page = await remote(t);
  // Exercise the real action binding with a fixture until #18 adds the Stop UI.
  await page.locator('[data-act="home"]:visible').evaluate(el => {
    el.dataset.act = 'release';
    el.textContent = 'Stop and take over';
  });
  const stop = page.getByRole('button', { name: 'Stop and take over' });
  await stop.focus();
  assert.ok(await stop.evaluate(el => document.activeElement === el));
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  assert.deepEqual(await sent(page), ['/api/action/release', '/api/action/release']);
});

test('page lifecycle events cancel pending taps even after keyup', async t => {
  const page = await remote(t);
  await page.locator('.remote [data-b="CIRCLE"]').press('Enter');
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'));
    Object.defineProperty(document, 'hidden', { value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pagehide'));
  });
  assert.deepEqual(await sent(page), [
    button('CIRCLE', 'tap', 1), release(2), release(3), release(4),
  ]);
});

test('layout hook releases before removal and ignores old presses after focus changes', async t => {
  const page = await remote(t);
  await page.locator('[data-b="L1"]').hover();
  await page.mouse.down();
  await page.evaluate(() => {
    releaseLocalInputs();
    document.querySelector('[data-b="L1"]').remove();
    releaseLocalInputs();
  });
  await page.mouse.up();
  await page.locator('.remote [data-b="CIRCLE"]').press('Enter');
  await page.evaluate(() => releaseLocalInputs());
  assert.deepEqual(await sent(page), [
    button('L1', 'press', 1), release(2), button('CIRCLE', 'tap', 3), release(4),
  ]);
});

test('server reset clears only current input, with no echo or swallowed fresh keyup', async t => {
  const page = await remote(t);
  await page.keyboard.down('ArrowLeft');
  await page.evaluate(() => sockets[0].reset(1));
  await isNeutral(page);
  await page.keyboard.up('ArrowLeft');
  await page.keyboard.down('ArrowRight');
  await page.evaluate(() => sockets[0].reset(1));
  await page.keyboard.up('ArrowRight');
  assert.deepEqual(await sent(page), [
    button('LEFT', 'press', 1), button('RIGHT', 'press', 2), button('RIGHT', 'release', 3),
  ]);
});

test('socket loss drops old holds and offline gestures, then accepts new input', async t => {
  const page = await remote(t);
  await page.keyboard.down('q');
  await page.evaluate(() => sockets[0].close());
  await isNeutral(page);
  await page.keyboard.down('e');
  await isNeutral(page);
  await page.waitForFunction(() => sockets.length === 2, null, { timeout: 5000 });
  await page.keyboard.up('q');
  await page.keyboard.up('e');
  await page.keyboard.down('3');
  await page.evaluate(() => sockets[0].reset(1));
  await page.keyboard.up('3');
  assert.deepEqual(await sent(page), [
    button('L1', 'press', 1), button('R2', 'press', 1), button('R2', 'release', 2),
  ]);
});
