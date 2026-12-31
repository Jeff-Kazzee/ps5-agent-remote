// See tests/README.md for the pinned Playwright setup and Chrome requirement.
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

// The page tucks settings and extras away. Most tests use something in there.
const openAll = page => page.evaluate(() => { showTools(true); $('extras').open = true; });

async function remote(t, context = browser) {
  const page = await context.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => route.request().url() === 'http://remote.test/' ? route.fulfill({
    path: path.join(__dirname, '../web/index.html'), contentType: 'text/html',
  }) : route.abort());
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
  await openAll(page);
  return page;
}

const button = (root, name) => root.getByRole('button', { name, exact: true });
const layout = (page, name) => page.locator(`[data-layout="${name.toLowerCase()}"]`);
const compact = (page, key) => page.locator(`#compact [data-b="${key}"]`);
const favorite = (page, key) => page.locator(`#pins [data-b="${key}"]`);
const commands = async page => {
  const messages = await page.evaluate(() => window.commands.splice(0));
  return messages.map(item => {
    if (typeof item === 'string') return item;
    const {seq, phase, ...command} = item;
    assert.ok(Number.isInteger(seq) && seq > 0);
    if (item.type === 'stick') assert.ok(['start', 'move', 'end'].includes(phase));
    return command;
  });
};
const pressRelease = button => ['press', 'release'].map(action => ({ type: 'button', button, action }));

test('both presets send the selected buttons once and keep direction meanings', async t => {
  const page = await remote(t);
  const positions = [];
  for (const side of ['Left', 'Right']) {
    await layout(page, side).click();
    assert.deepEqual(await commands(page), side === 'Right' ? [{type: 'release_all'}] : []);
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
  assert.deepEqual(await commands(page), [{type: 'release_all'}]);
  await page.locator('#overlay [data-b="CROSS"]').click();
  assert.deepEqual(await commands(page), pressRelease('CROSS'));
});

test('shortcuts release across a focus change and focused buttons send one tap', async t => {
  const page = await remote(t);
  await page.keyboard.down('ArrowLeft');
  await page.locator('#typetext').focus();
  await page.keyboard.up('ArrowLeft');
  assert.deepEqual(await commands(page), pressRelease('LEFT'));
  await layout(page, 'Right').press('Enter');
  assert.deepEqual(await commands(page), [{type: 'release_all'}]);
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
  assert.ok(await slot.evaluate(el => document.activeElement === el));
  await slot.press('Home');
  await slot.press('ArrowDown');
  const key = await slot.inputValue();
  assert.ok(key);
  await button(page, 'Done').press('Enter');
  assert.deepEqual(await commands(page), []);
  await page.reload();
  await openAll(page);
  await favorite(page, key).click();
  assert.deepEqual(await commands(page), pressRelease(key));
  await button(page, 'Edit favorites').press('Enter');
  await slot.press('Home');
  assert.ok(await favorite(page, key).isHidden());
  assert.deepEqual(await commands(page), [{type: 'release_all'}]);
  await slot.press('ArrowDown');
  await button(page, 'Done').press('Space');
  await button(page, 'Reset layout').press('Enter');
  assert.equal(await layout(page, 'Left').getAttribute('aria-pressed'), 'true');
  assert.ok(await favorite(page, key).isHidden());
  assert.deepEqual(await commands(page), []);
  await page.reload();
  await openAll(page);
  assert.ok(await favorite(page, key).isHidden());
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
  await favorite(page, 'R1').click();
  assert.deepEqual(await commands(page), pressRelease('R1'));
  for (const width of [360, 640, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const key of ['UP', 'DOWN', 'LEFT', 'RIGHT', 'CROSS', 'CIRCLE', 'OPTIONS']) {
      const box = await compact(page, key).boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44, `${key} at ${width}px`);
    }
    const pin = await favorite(page, 'R1').boundingBox();
    assert.ok(pin.width >= 44 && pin.height >= 44, `favorite at ${width}px`);
  }
  await button(page, 'Edit favorites').click();
  await slot.selectOption('');
  await button(page, 'Done').click();
  assert.ok(await favorite(page, 'R1').isHidden());
  assert.deepEqual(await commands(page), [{type: 'release_all'}]);
});

test('reset releases a pressed favorite before removing its button', async t => {
  const page = await remote(t);
  await layout(page, 'Left').click();
  await button(page, 'Edit favorites').click();
  await page.getByRole('combobox', { name: 'Favorite 1', exact: true }).selectOption('L1');
  await button(page, 'Done').click();
  await button(page, 'Reset layout').focus();
  await favorite(page, 'L1').hover();
  await page.mouse.down();
  await page.keyboard.press('Enter');
  await page.mouse.up();
  assert.ok(await favorite(page, 'L1').isHidden());
  assert.deepEqual(await commands(page), [pressRelease('L1')[0], {type: 'release_all'}]);
});

test('corrupt preferences fall back to usable Standard controls', async t => {
  const page = await remote(t);
  await page.evaluate(() => localStorage.setItem('ps5-remote-layout', '{invalid'));
  await page.reload();
  await openAll(page);
  await page.locator('#overlay [data-b="CIRCLE"]').click();
  assert.deepEqual(await commands(page), pressRelease('CIRCLE'));
  await page.evaluate(() => localStorage.setItem('ps5-remote-layout',
    JSON.stringify({ side: 'right', favorites: ['L1', 'L1', 'wake', 'constructor', 'R2'] })));
  await page.reload();
  await openAll(page);
  assert.deepEqual(await page.locator('#pins button').allTextContents(), ['L1']);
  assert.deepEqual(await commands(page), []);
});

test('both presets expose all primary actions to one mouse and keyboard at desktop and 360px', async t => {
  const page = await remote(t);
  for (const width of [1440, 360]) {
    await page.setViewportSize({width, height: 900});
    await checkPresets(page, t);
  }
});

test('both presets at actual 200% Chrome page zoom', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-zoom-'));
  fs.mkdirSync(path.join(dir, 'Default'));
  // Chrome stores page zoom in logarithmic increments of 1.2.
  fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), JSON.stringify({
    partition: {default_zoom_level: {x: Math.log(2) / Math.log(1.2)}},
  }));
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chrome', viewport: null, args: ['--window-size=1440,1000'],
  });
  t.after(async () => {
    await context.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const page = await remote(t, context);
  const metrics = await page.evaluate(() => [outerWidth, innerWidth, devicePixelRatio, visualViewport.scale]);
  t.diagnostic('Chrome ' + browser.version() + ' outer/inner width, DPR, pinch ' + metrics);
  assert.ok(Math.abs(metrics[0] / metrics[1] - 2) < .1);
  assert.equal(metrics[2], 2);
  assert.equal(metrics[3], 1);
  await page.evaluate(() => {
    showTools(false);
    setFull(true);
    changeLook({position: {x: .3, y: .7}, size: 70});
  });
  await page.locator('#movePad').press('ArrowRight');
  await page.locator('#resizePad').press('ArrowUp');
  for (const control of await page.locator('#overlay button:visible').all()) {
    assert.ok(await control.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
  }
  await page.evaluate(() => { setFull(false); showTools(true); $('lookReset').click(); });
  await commands(page);
  await checkPresets(page, t);
});

async function checkPresets(page, t) {
  const keys = ['UP', 'RIGHT', 'DOWN', 'LEFT', 'CROSS', 'CIRCLE', 'OPTIONS', 'L3', 'R3', 'L2', 'L1', 'R1', 'R2',
    'SQUARE', 'TRIANGLE', 'SHARE', 'PS', 'TOUCHPAD'];
  for (const side of ['Left', 'Right']) {
    await layout(page, side).click();
    assert.deepEqual(await commands(page), []);
    const home = page.locator('#compact [data-act="home"]');
    const targets = [...keys.map(key => compact(page, key)), home];
    const sizes = [];
    for (const target of targets) {
      const box = await target.boundingBox();
      sizes.push(Math.min(box.width, box.height));
      assert.ok(box.width >= 44 && box.height >= 44);
      assert.ok(await target.evaluate(el => el.getBoundingClientRect().left >= 0 &&
        el.getBoundingClientRect().right <= document.documentElement.clientWidth &&
        el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
      await target.click();
    }
    assert.deepEqual(await commands(page), [...keys.flatMap(pressRelease), '/api/action/home']);
    await layout(page, 'Standard').press('Enter');
    assert.deepEqual(await commands(page), [{type: 'release_all'}]);
    await layout(page, side).press('Space');
    assert.deepEqual(await commands(page), []);
    const visited = new Set();
    for (let n = 0; n < 60 && visited.size < targets.length; n++) {
      await page.keyboard.press('Tab');
      const id = await page.evaluate(() => {
        const el = document.activeElement;
        return el.closest('#compact') && (el.dataset.b || el.dataset.act);
      });
      if (!id) continue;
      const target = id === 'home' ? home : compact(page, id);
      assert.ok(await target.evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none' &&
          r.top >= 0 && r.bottom <= innerHeight &&
          el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), side + ' focus ' + id);
      visited.add(id);
      await page.keyboard.down('Enter');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.deepEqual(await commands(page), [id === 'home' ? '/api/action/home' :
        {type: 'button', button: id, action: 'tap'}]);
    }
    assert.deepEqual(visited, new Set([...keys, 'home']));
    await layout(page, 'Standard').press('Space');
    assert.deepEqual(await commands(page), [{type: 'release_all'}]);
    await layout(page, side).press('Space');
    assert.deepEqual(await commands(page), []);
    const width = await page.evaluate(() => {
      const root = document.documentElement;
      return root.scrollWidth <= root.clientWidth && innerWidth;
    });
    assert.ok(width);
    await page.locator('#holdMode').check();
    await page.locator('[data-hold="Right"]').click();
    await compact(page, 'CROSS').click();
    assert.deepEqual(await commands(page), [
      {type:'stick', stick:'left', x:1, y:0}, ...pressRelease('CROSS'),
    ]);
    const release = page.locator('#releaseHolds');
    for (const edge of ['bottom', 'top']) {
      await page.evaluate(edge => window.scrollTo(0, edge === 'top' ? 0 : document.body.scrollHeight), edge);
      assert.equal(await page.locator('#held').textContent(), 'Held: Move Right');
      assert.ok(await release.evaluate((el, side) => {
        const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2;
        return r.height >= 44 && r.top >= 0 && r.bottom <= innerHeight &&
          (side === 'Left' ? x < innerWidth / 2 : x > innerWidth / 2) &&
          document.elementFromPoint(x, r.y + r.height / 2) === el;
      }, side), side + ' Release all at ' + edge);
    }
    await release.click();
    assert.deepEqual(await commands(page), [{type:'release_all'}]);
    assert.equal(await page.locator('#held').textContent(), 'Held: none');
    await page.locator('#holdMode').uncheck();
    t.diagnostic(side + ' width ' + width + ', ' + targets.length + ' actions, smallest dimension ' + Math.min(...sizes));
  }
}

test('a Standard stick centers once on layout change, blur or lost capture', async t => {
  const page = await remote(t);
  for (const reason of ['layout', 'blur', 'pending', 'capture']) {
    await layout(page, 'Standard').click();
    assert.deepEqual(await commands(page), reason === 'capture' ? [{type: 'release_all'}] : []);
    await layout(page, 'Left').focus();
    const pad = page.locator('[data-stick="left"]');
    const bounds = await pad.boundingBox();
    await pad.hover({position: {x: bounds.width * .83, y: bounds.height / 2}});
    await page.mouse.down();
    const [first] = await commands(page);
    assert.ok(first.type === 'stick' && first.x > .5);
    if (reason === 'layout') await page.keyboard.press('Enter');
    if (reason === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    if (reason === 'capture') {
      const box = await pad.boundingBox();
      await page.mouse.move(box.x + box.width * .85, box.y + box.height / 2);
      await page.waitForTimeout(100);  // The page sends a quick second move up to 40 ms late.
      assert.ok(await pad.evaluate(el => el.hasPointerCapture(1)));
      for (const move of await commands(page)) assert.ok(move.type === 'stick' && move.x > .5);
    }
    if (reason === 'pending' || reason === 'capture') await pad.evaluate(el => el.releasePointerCapture(1));
    await page.mouse.move(5, 5);
    await page.mouse.up();
    assert.equal(await pad.locator('.knob').evaluate(el => el.style.transform), '', reason);
    assert.deepEqual(await commands(page), reason === 'layout' || reason === 'blur'
      ? [{type: 'release_all'}] : [{type: 'stick', stick: 'left', x: 0, y: 0}]);
  }
});
