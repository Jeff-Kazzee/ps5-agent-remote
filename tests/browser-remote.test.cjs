// Optional browser checks with Playwright and Chrome: node --test tests/browser-remote.test.cjs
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
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('http://remote.test/', route => route.fulfill({
    path: path.join(__dirname, '../web/index.html'), contentType: 'text/html',
  }));
  await page.addInitScript(() => {
    window.commands = [];
    window.WebSocket = class {
      readyState = 1;
      send(data) { window.commands.push(JSON.parse(data)); }
    };
    window.fetch = async (url, options = {}) => {
      if (options.method === 'POST') window.commands.push(url);
      return Response.json(url === '/api/activity' ? [] : {
        ok: true, reachable: true, linked: true, connected: true, power: 'on',
      });
    };
  });
  await page.goto('http://remote.test/');
  return page;
}

const button = (root, name) => root.getByRole('button', { name, exact: true });
const layout = (page, name) => button(page.getByRole('group', { name: 'Controller layout' }), name);
const compact = (page, key) => page.locator(`#compact [data-b="${key}"]`);
const commands = page => page.evaluate(() => window.commands.splice(0));
const pressRelease = button => ['press', 'release'].map(action => ({ type: 'button', button, action }));

test('both presets send the selected buttons once and keep direction meanings', async t => {
  const page = await remote(t);
  const positions = [];
  for (const side of ['Left', 'Right']) {
    await layout(page, side).click();
    const left = await compact(page, 'LEFT').boundingBox();
    const right = await compact(page, 'RIGHT').boundingBox();
    const cross = await compact(page, 'CROSS').boundingBox();
    assert.ok(left.x < right.x);
    assert.ok(side === 'Left' ? right.x < cross.x : cross.x < left.x);
    positions.push(left.x);
    const keys = ['RIGHT', 'CROSS', 'CIRCLE', 'OPTIONS'];
    for (const key of keys) await compact(page, key).click();
    await page.locator('#compact [data-act="home"]').click();
    assert.deepEqual(await commands(page), [...keys.flatMap(pressRelease), '/api/action/home']);
  }
  assert.ok(positions[0] < positions[1], 'navigation moves to the chosen side');
  await layout(page, 'Standard').click();
  await page.locator('.remote [data-b="CROSS"]').click();
  assert.deepEqual(await commands(page), pressRelease('CROSS'));
});

test('shortcuts release across a focus change and focused buttons send one tap', async t => {
  const page = await remote(t);
  await page.keyboard.down('ArrowLeft');
  await page.locator('#typetext').focus();
  await page.keyboard.up('ArrowLeft');
  assert.deepEqual(await commands(page), pressRelease('LEFT'));
  await layout(page, 'Right').press('Enter');
  for (const key of ['Enter', 'Space']) {
    await compact(page, 'CIRCLE').press(key);
    assert.deepEqual(await commands(page), [{ type: 'button', button: 'CIRCLE', action: 'tap' }]);
  }
});

test('keyboard configuration never sends game input, including Enter on a button', async t => {
  const page = await remote(t);
  await layout(page, 'Left').press('Enter');
  await button(page, 'Edit favorites').press('Space');
  const slot = page.getByRole('combobox', { name: 'Favorite 1', exact: true });
  await slot.press('Home');
  await slot.press('ArrowDown');
  const key = await slot.inputValue();
  assert.ok(key);
  await button(page, 'Done').press('Enter');
  assert.deepEqual(await commands(page), []);
  await page.reload();
  await compact(page, key).click();
  assert.deepEqual(await commands(page), pressRelease(key));
  await button(page, 'Reset layout').press('Enter');
  assert.equal(await layout(page, 'Left').getAttribute('aria-pressed'), 'true');
  assert.ok(await compact(page, key).isHidden());
  assert.deepEqual(await commands(page), []);
  await button(page.locator('#compact'), 'Home').press('Enter');
  assert.deepEqual(await commands(page), ['/api/action/home']);
});

test('favorites can be pinned and removed, and the controls fit narrow screens', async t => {
  const page = await remote(t);
  await layout(page, 'Right').click();
  await button(page, 'Edit favorites').click();
  const slot = page.getByRole('combobox', { name: 'Favorite 4', exact: true });
  await slot.selectOption('R1');
  await button(page, 'Done').click();
  await compact(page, 'R1').click();
  assert.deepEqual(await commands(page), pressRelease('R1'));
  for (const width of [360, 640, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const key of ['UP', 'DOWN', 'LEFT', 'RIGHT', 'CROSS', 'CIRCLE', 'OPTIONS', 'R1']) {
      const box = await compact(page, key).boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44, `${key} at ${width}px`);
    }
  }
  await button(page, 'Edit favorites').click();
  await slot.selectOption('');
  await button(page, 'Done').click();
  assert.ok(await compact(page, 'R1').isHidden());
  assert.deepEqual(await commands(page), []);
});

test('reset releases a pressed favorite before removing its button', async t => {
  const page = await remote(t);
  await layout(page, 'Left').click();
  await button(page, 'Edit favorites').click();
  await page.getByRole('combobox', { name: 'Favorite 1', exact: true }).selectOption('L1');
  await button(page, 'Done').click();
  await button(page, 'Reset layout').focus();
  await compact(page, 'L1').hover();
  await page.mouse.down();
  await page.keyboard.press('Enter');
  await page.mouse.up();
  assert.ok(await compact(page, 'L1').isHidden());
  assert.deepEqual(await commands(page), pressRelease('L1'));
});

test('corrupt preferences fall back to usable Standard controls', async t => {
  const page = await remote(t);
  await page.evaluate(() => localStorage.setItem('ps5-remote-layout', '{invalid'));
  await page.reload();
  await page.locator('.remote [data-b="CIRCLE"]').click();
  assert.deepEqual(await commands(page), pressRelease('CIRCLE'));
});
