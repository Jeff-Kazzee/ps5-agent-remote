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
  await page.route('http://remote.test/voice.js', route => route.fulfill({
    path: path.join(__dirname, '../web/voice.js'), contentType: 'text/javascript',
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

const binding = (page, name) => page.getByRole('combobox', {name, exact:true});
async function configure(page, keys, positions = {}) {
  await button(page, 'Remap controls').click();
  for (const [name, key] of Object.entries(keys)) await binding(page, name).selectOption(key);
  if (Object.keys(positions).length) await button(page, 'On-screen buttons').click();
  for (const [name, id] of Object.entries(positions)) await binding(page, name).selectOption(id);
  await button(page, 'Save changes').click();
}

test('remap saves both inputs, swaps conflicting assignments, and resets independently of layout', async t => {
  const page = await remote(t);
  await layout(page, 'Right').click();
  await configure(page, {Cross:'q', Circle:' ', Touchpad:'b', PS:''}, {Cross:'R1'});
  assert.deepEqual(await commands(page), []);
  await page.reload();
  assert.match(await page.locator('#keyGuide').textContent(), /Q Cross/);
  assert.equal(await compact(page,'CROSS').getAttribute('aria-label'), 'R1');
  for (const key of ['q','Enter','Space','b','p','Backspace']) await page.keyboard.press(key);
  await compact(page,'CROSS').click();
  assert.deepEqual(await commands(page), ['CROSS','L1','CIRCLE','TOUCHPAD','R1'].flatMap(pressRelease));
  await layout(page,'Standard').click();
  await page.locator('.remote [data-b="R1"]').press('Enter');
  assert.deepEqual(await commands(page), [{type:'release_all'}, {type:'button',button:'CROSS',action:'tap'}]);
  await layout(page,'Left').click();
  await button(page,'Remap controls').click();
  await button(page,'Reset defaults').click();
  await button(page,'Save changes').click();
  await page.reload();
  assert.equal(await layout(page,'Left').getAttribute('aria-pressed'), 'true');
  assert.equal(await compact(page,'CROSS').getAttribute('aria-label'), 'Cross, select');
  await page.keyboard.press('q');
  await compact(page,'CROSS').click();
  assert.deepEqual(await commands(page), [...pressRelease('L1'), ...pressRelease('CROSS')]);
});

test('remap by keyboard protects typing, reports swaps, preserves skipped keys and supports cancel', async t => {
  const page = await remote(t);
  await button(page,'Remap controls').press('Enter');
  const cross = binding(page,'Cross');
  await cross.press('ArrowDown'); // Backspace
  assert.match(await page.locator('#bindingNote').textContent(), /Circle → Enter/);
  await cross.press('ArrowDown'); // Up
  assert.equal(await binding(page,'Circle').inputValue(), 'Backspace');
  assert.equal(await binding(page,'D-pad up').inputValue(), 'Enter');
  await button(page,'Save changes').press('Enter');
  await button(page,'Remap controls').press('Space');
  await binding(page,'Cross').selectOption('a');
  await page.keyboard.press('Escape');
  await page.locator('#typetext').press('ArrowUp');
  await button(page,'Use hotkeys').press('Enter');
  await page.keyboard.press('Control+ArrowUp');
  await page.keyboard.press('a');
  assert.deepEqual(await commands(page), []);
  await page.keyboard.down('ArrowUp');
  await page.keyboard.down('ArrowUp');
  await page.locator('#typetext').focus();
  await page.keyboard.up('ArrowUp');
  assert.deepEqual(await commands(page), pressRelease('CROSS'));
});

test('remap stick keys combine, center and yield to a drag, with an additional release key', async t => {
  const page = await remote(t);
  await configure(page, {'Left stick up':'w','Left stick right':'d','Right stick left':'j','Release all':'z'});
  await button(page,'Use hotkeys').click();
  for (const key of ['w','d','j']) await page.keyboard.down(key);
  const [up, diagonal, left] = await commands(page);
  assert.deepEqual(up, {type:'stick',stick:'left',x:0,y:-1});
  assert.ok(Math.abs(diagonal.x - Math.SQRT1_2) < .001 && diagonal.y === -diagonal.x);
  assert.deepEqual(left, {type:'stick',stick:'right',x:-1,y:0});
  await page.keyboard.up('w');
  await page.keyboard.up('j');
  assert.deepEqual(await commands(page), [
    {type:'stick',stick:'left',x:1,y:0}, {type:'stick',stick:'right',x:0,y:0}
  ]);
  await page.locator('[data-stick="left"]').hover({position:{x:12,y:60}});
  await page.mouse.down();
  await page.keyboard.up('d');
  await page.mouse.up();
  const drag = await commands(page);
  assert.equal(drag.length, 2);
  assert.ok(drag[0].x < 0 && drag[1].x === 0);
  await page.keyboard.down('j');
  await page.keyboard.press('z');
  await page.keyboard.up('j');
  assert.deepEqual(await commands(page), [left, {type:'release_all'}]);
});

test('remap shared actions keep independent owners and reject stale or unknown voice results', async t => {
  const page = await remote(t);
  await configure(page, {Cross:'f'}, {Circle:'CROSS'});
  await button(page,'Use hotkeys').click();
  await page.keyboard.down('f');
  await page.locator('.remote [data-b="CIRCLE"]').hover();
  await page.mouse.down();
  assert.equal(await page.evaluate(() => {
    window.voice = createControlSource();
    return voice('CROSS','press');
  }), true);
  await page.keyboard.up('f');
  await page.mouse.up();
  assert.deepEqual(await commands(page), [pressRelease('CROSS')[0]]);
  assert.deepEqual(await page.evaluate(() => [
    voice('CROSS','release'), voice('TRIANGLE','tap'), voice('wake','tap'),
    voice('constructor','tap'), voice('CROSS','hold'), voice('RIGHT_UP','press')
  ]), [true,true,false,false,false,true]);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => voice('CROSS','tap')), false);
  assert.deepEqual(await commands(page), [pressRelease('CROSS')[1],
    {type:'button',button:'TRIANGLE',action:'tap'}, {type:'stick',stick:'right',x:0,y:-1}, {type:'release_all'}]);
  await page.evaluate(() => { window.voice = createControlSource(); });
  await button(page,'Remap controls').click();
  await button(page,'Cancel').click();
  assert.equal(await page.evaluate(() => voice('CROSS','tap')), false);
  assert.deepEqual(await commands(page), []);
});

test('remap releases before editing and invalid saved keys cannot send unexpected input', async t => {
  const page = await remote(t);
  await configure(page, {R2:'f'});
  await button(page,'Use hotkeys').click();
  await page.keyboard.down('f');
  await button(page,'Remap controls').click();
  await page.keyboard.up('f');
  await button(page,'Cancel').click();
  assert.deepEqual(await commands(page), [pressRelease('R2')[0], {type:'release_all'}]);
  for (const bad of [{pointer:{CROSS:'rest'}},{keys:{R2:'Enter'}},{keys:{R2:'Escape'}}]) {
    await configure(page, {R2:'f'});
    await page.evaluate(change => {
      const saved = JSON.parse(localStorage.getItem(bindingKey));
      for (const group in change) Object.assign(saved[group], change[group]);
      localStorage.setItem(bindingKey,JSON.stringify(saved));
    }, bad);
    await page.reload();
    assert.match(await page.locator('#bindingStatus').textContent(), /defaults/);
    await page.keyboard.press('f');
    await page.locator('.remote [data-b="CROSS"]').click();
    assert.deepEqual(await commands(page), pressRelease('CROSS'));
  }
});

test('remap editor works with one pointer on a narrow screen and without browser storage', async t => {
  const page = await remote(t);
  await page.setViewportSize({width:360,height:640});
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw Error(); }; });
  await layout(page,'Left').click();
  await button(page,'Remap controls').click();
  for (const tab of ['Hotkeys','Mouse','On-screen buttons']) {
    await button(page,tab).click();
    assert.ok(await page.locator('#bindings').evaluate(el =>
      el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight &&
      [...el.querySelectorAll('button,select')].every(e => e.getBoundingClientRect().height >= 44)));
  }
  await binding(page,'D-pad left').selectOption('TOUCHPAD');
  await button(page,'Save changes').click();
  assert.match(await page.locator('#bindingStatus').textContent(), /page only/);
  await compact(page,'LEFT').click();
  assert.deepEqual(await commands(page), pressRelease('TOUCHPAD'));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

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
  await compact(page, key).click();
  assert.deepEqual(await commands(page), pressRelease(key));
  await button(page, 'Edit favorites').press('Enter');
  await slot.press('Home');
  assert.ok(await compact(page, key).isHidden());
  assert.deepEqual(await commands(page), [{type: 'release_all'}]);
  await slot.press('ArrowDown');
  await button(page, 'Done').press('Space');
  await button(page, 'Reset layout').press('Enter');
  assert.equal(await layout(page, 'Left').getAttribute('aria-pressed'), 'true');
  assert.ok(await compact(page, key).isHidden());
  assert.deepEqual(await commands(page), []);
  await page.reload();
  assert.ok(await compact(page, key).isHidden());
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
  assert.deepEqual(await commands(page), [{type: 'release_all'}]);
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
  assert.deepEqual(await commands(page), [pressRelease('L1')[0], {type: 'release_all'}]);
});

test('corrupt preferences fall back to usable Standard controls', async t => {
  const page = await remote(t);
  await page.evaluate(() => localStorage.setItem('ps5-remote-layout', '{invalid'));
  await page.reload();
  await page.locator('.remote [data-b="CIRCLE"]').click();
  assert.deepEqual(await commands(page), pressRelease('CIRCLE'));
  await page.evaluate(() => localStorage.setItem('ps5-remote-layout',
    JSON.stringify({ side: 'right', favorites: ['L1', 'L1', 'wake', 'constructor', 'R2'] })));
  await page.reload();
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
  await checkPresets(page, t);
  await button(page,'Remap controls').click();
  await binding(page,'Right stick right').selectOption('l');
  for (const target of [binding(page,'Right stick right'), button(page,'Save changes')]) {
    await target.focus();
    assert.ok(await target.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
  }
  await button(page,'Save changes').press('Enter');
  await button(page,'Use hotkeys').press('Enter');
  await page.keyboard.press('l');
  assert.deepEqual(await commands(page), [
    {type:'stick',stick:'right',x:1,y:0}, {type:'stick',stick:'right',x:0,y:0}
  ]);
});

test('voice guidance uses the server title without starting Assist or sending Cross', async t => {
  const page = await remote(t);
  await page.evaluate(() => renderAssist({version:1, phase:'idle', title:'Example Game'}));
  await page.locator('#voiceHelp summary').press('Enter');
  assert.ok(await page.locator('#voiceExample').isVisible());
  assert.match(await page.locator('#voiceExample').textContent(), /Open Example Game with Assist Mode/);
  assert.equal(await page.locator('#assistControl').isVisible(), false);
  assert.deepEqual(await commands(page), []);
});

async function checkPresets(page, t) {
  const keys = ['UP', 'RIGHT', 'DOWN', 'LEFT', 'CROSS', 'CIRCLE', 'OPTIONS'];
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
    for (let n = 0; n < 24 && visited.size < targets.length; n++) {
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
    t.diagnostic(side + ' width ' + width + ', 8 actions, smallest dimension ' + Math.min(...sizes));
  }
}

test('a Standard stick centers once on layout change, blur or lost capture', async t => {
  const page = await remote(t);
  for (const reason of ['layout', 'blur', 'pending', 'capture']) {
    await layout(page, 'Standard').click();
    assert.deepEqual(await commands(page), reason === 'capture' ? [{type: 'release_all'}] : []);
    await layout(page, 'Left').focus();
    const pad = page.locator('[data-stick="left"]');
    await pad.hover({position: {x: 100, y: 60}});
    await page.mouse.down();
    const [first] = await commands(page);
    assert.ok(first.type === 'stick' && first.x > .5);
    if (reason === 'layout') await page.keyboard.press('Enter');
    if (reason === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    if (reason === 'capture') {
      const box = await pad.boundingBox();
      await page.mouse.move(box.x + 101, box.y + 60);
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
