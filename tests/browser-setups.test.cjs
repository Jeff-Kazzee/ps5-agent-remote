// Making, saving and sharing a control setup. See tests/README.md for the Playwright setup.
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

async function remote(t) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 1000 } });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  const files = { '/': ['index.html', 'text/html'], '/setups.js': ['setups.js', 'text/javascript'] };
  await page.route('**/*', route => {
    const [file, contentType] = files[new URL(route.request().url()).pathname] || [];
    return file ? route.fulfill({ path: path.join(__dirname, '../web', file), contentType }) : route.abort();
  });
  await page.addInitScript(() => {
    window.commands = [];
    window.sockets = [];
    window.WebSocket = class {
      readyState = 1;
      constructor(url) { if (!url.endsWith('/ws/video')) sockets.push(this); }
      send(data) { commands.push(JSON.parse(data)); }
      close() { this.readyState = 3; this.onclose?.(); }
    };
    window.fetch = async url => Response.json(url === '/api/activity' ? [] : { ok: true, connected: true, linked: true, power: 'on' });
  });
  await page.goto('http://remote.test/');
  return page;
}
const wait = ms => new Promise(done => setTimeout(done, ms));
// What went to the PS5, in short: "L1 press", "left start 0,-1", "release_all".
const sent = async page => (await page.evaluate(() => commands.splice(0))).map(m =>
  m.type === 'button' ? `${m.button} ${m.action}` : m.type === 'stick' ? `${m.stick} ${m.phase}${m.phase === 'end' ? '' : ` ${m.x},${m.y}`}` : m.type);
const held = page => page.locator('#held').textContent();
const note = page => page.locator('#editNote').textContent();
const mine = (page, name) => page.locator('#mine').getByRole('button', { name });

async function ownSetup(page, from = 'any') {
  await page.locator('#gameSetup').selectOption(from);
  await page.locator('#customize').click();
  await page.getByRole('button', { name: 'Make my own copy' }).click();
}
async function addButton(page, name, how, parts, key = '') {
  await page.locator('#tab-buttons').click();
  await page.locator('#addAction').click();
  const id = '#' + (await page.locator('#editBody fieldset').last().locator('input').first().getAttribute('id')).replace('-name', '');
  await page.locator(id + '-name').fill(name);
  await page.locator(id + '-how').selectOption(how);
  for (const [i, part] of parts.entries()) await page.locator(id + '-part' + i).selectOption(part);
  if (key) await page.locator(id + '-key').selectOption(key);
}
async function playing(page) {
  await page.locator('#editDone').click();
  await page.evaluate(() => { $('video').classList.remove('hidden'); $('screenmsg').classList.add('hidden'); });
  await page.locator('#mousePlay').check();
  await page.locator('#screenbox').click({ position: { x: 60, y: 60 } });
  await page.waitForFunction(() => $('screenbox').classList.contains('captured'));
  await turn(page, 500, 500);  // The jump to the picture is left out.
  await sent(page);
}
// While the browser holds the pointer, a mouse only reports how far it moved.
async function turn(page, x, y) {
  await page.evaluate(([x, y]) => $('screenbox').dispatchEvent(new MouseEvent('mousemove', { movementX: x, movementY: y })), [x, y]);
  await wait(60);
}
const mode = page => page.locator('#playMode').textContent();
const press = async (page, button = 'left') => { await page.mouse.down({ button }); await page.mouse.up({ button }); await wait(60); };
const labels = page => page.locator('#ring g').evaluateAll(all => all.map(g => [...g.querySelectorAll('text')].map(el => el.textContent).join(' ')));
// Open the wheel menu and click each name in turn.
async function choose(page, ...names) {
  await press(page, 'right');
  for (const name of names) {
    const all = await labels(page), angle = all.indexOf(name) / all.length * 2 * Math.PI;
    assert.ok(all.includes(name), name + ' in ' + all);
    await turn(page, Math.sin(angle) * 40, -Math.cos(angle) * 40);
    assert.equal(await mode(page), name);
    await press(page);
  }
}

test('one click holds a button, tilts a stick and presses another, in order', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Pick a gun', 'time 0.5', ['L1', 'RIGHT_UP', 'CROSS']);
  assert.match(await page.locator('#editBody').textContent(), /One click holds L1 \+ Right stick up \+ ✕ Cross for 0.5 seconds/);
  await page.locator('#editDone').click();
  await sent(page);
  await mine(page, 'Pick a gun').click();
  await wait(250);
  assert.equal(await held(page), 'Held: Right stick up, L1, CROSS');
  await wait(900);
  assert.deepEqual(await sent(page), ['L1 press', 'right start 0,-1', 'CROSS press', 'L1 release', 'right end', 'CROSS release']);
  assert.equal(await held(page), 'Held: none');
});

test('on and off, a short series, and buttons that share a control', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Run', 'switch', ['L1', 'LEFT_UP']);
  await addButton(page, 'Also L1', 'switch', ['L1', 'LEFT_RIGHT']);
  await addButton(page, 'Series', 'steps', ['UP', 'CROSS']);
  await page.locator('#do-a6-show').uncheck();
  assert.equal(await mine(page, 'Series').count(), 0);
  await page.locator('#do-a6-show').check();
  await page.locator('#editDone').click();
  await sent(page);
  await mine(page, 'Run').click();
  await wait(150);
  assert.deepEqual(await sent(page), ['L1 press', 'left start 0,-1']);
  assert.equal(await mine(page, 'Run').getAttribute('aria-pressed'), 'true');
  await mine(page, 'Also L1').click();
  await wait(150);
  const [diagonal] = await sent(page);
  assert.match(diagonal, /^left move 0\.707\d*,-0\.707/);
  await mine(page, 'Run').click();
  await wait(250);
  assert.deepEqual(await sent(page), ['left move 1,0'], 'the other button still holds L1');
  await mine(page, 'Series').click();
  await wait(600);
  assert.deepEqual(await sent(page), ['UP press', 'UP release', 'CROSS press', 'CROSS release']);
  // Dragging the stick takes it over, and letting go of the button does not move it again.
  await page.locator('[data-stick="left"]').click();
  await sent(page);
  await mine(page, 'Also L1').click();
  await wait(250);
  assert.deepEqual(await sent(page), ['L1 release']);
});

test('Esc, Release all, leaving and changing setups let go of everything', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Hold on', 'switch', ['R2', 'LEFT_UP']);
  await addButton(page, 'Slow', 'steps', ['UP', 'DOWN', 'UP']);
  const id = await page.locator('#gameSetup').inputValue();
  await page.locator('#editDone').click();
  const stops = {
    esc: () => page.keyboard.press('Escape'),
    release: () => page.locator('#releaseHolds').click(),
    leave: () => page.evaluate(() => window.dispatchEvent(new Event('blur'))),
    setup: () => page.locator('#gameSetup').selectOption('any'),
  };
  for (const [name, stop] of Object.entries(stops)) {
    await page.locator('#gameSetup').selectOption(id);
    await sent(page);
    await mine(page, 'Hold on').click();
    await mine(page, 'Slow').click();
    await wait(100);
    await stop();
    assert.equal((await sent(page)).at(-1), 'release_all', name);
    assert.equal(await held(page), 'Held: none', name);
    await wait(500);
    assert.deepEqual(await sent(page), [], name + ': nothing late');
  }
  // Click to hold and an action can want the same stick. The last one has it.
  await page.locator('#gameSetup').selectOption(id);
  await page.locator('#holdMode').check();
  await mine(page, 'Hold on').click();
  await wait(100);
  await sent(page);
  await page.locator('[data-hold="Left"]').click();
  assert.deepEqual(await sent(page), ['left start -1,0']);
  assert.equal(await held(page), 'Held: Move Left, R2');
});

test('keys press buttons, sticks and actions, and Esc cannot be taken', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Combo', 'hold', ['L1', 'SQUARE'], 'f13');
  await page.locator('#tab-keys').click();
  assert.equal(await page.locator('#editBody option', { hasText: /esc/i }).count(), 0);
  assert.ok(await page.locator('#key-R1 option[value="q"]').evaluate(el => el.disabled), 'a used key cannot be taken by accident');
  await page.locator('#key-L1').selectOption('');
  await page.locator('#key-R1').selectOption('q');
  await page.locator('#key-LEFT_UP').selectOption('w');
  await page.locator('#key-LEFT_RIGHT').selectOption('d');
  await sent(page);
  await page.keyboard.press('w');
  assert.deepEqual(await sent(page), [], 'nothing is sent while editing');
  await page.locator('#editDone').click();
  assert.match(await page.locator('#keyGuide').textContent(), /W Left stick up .*F13 Combo .*Esc Release all/);
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.down('w');
  await page.keyboard.down('d');
  await wait(120);
  await page.keyboard.up('d');
  await page.keyboard.up('w');
  await wait(150);
  const moves = await sent(page);
  assert.equal(moves[0], 'left start 0,-1');
  assert.match(moves[1], /^left move 0\.7/);
  assert.equal(moves.at(-1), 'left end');
  await page.keyboard.press('q');
  assert.deepEqual(await sent(page), ['R1 press', 'R1 release']);
  await page.evaluate(() => {  // Playwright has no F13, which many foot pedals send.
    for (const type of ['keydown', 'keyup']) document.body.dispatchEvent(new KeyboardEvent(type, { key: 'F13', code: 'F13', bubbles: true }));
  });
  await wait(400);
  assert.deepEqual(await sent(page), ['L1 press', 'SQUARE press', 'L1 release', 'SQUARE release'], 'a quick press still plays it all');
});

test('clicks and rolls on the picture do what the player chose', async t => {
  const page = await remote(t);
  await ownSetup(page, 'gta6');
  await addButton(page, 'Roll away', 'tap', ['LEFT_LEFT', 'CIRCLE']);
  await addButton(page, 'Crouch', 'switch', ['R3']);
  await page.locator('#tab-mouse').click();
  await page.locator('#on-foot-left').selectOption('SQUARE');
  await page.locator('#on-foot-middle').selectOption('a12');
  await page.locator('#on-foot-up').selectOption('a11');
  await page.locator('#on-foot-down').selectOption('w2');
  await playing(page);
  assert.equal(await page.locator('#playHint').textContent(),
    'Click: □ Square. Wheel up: Roll away, down: Radio, click: Crouch. Right-click: menu.');
  await page.mouse.down();
  await wait(200);
  assert.deepEqual(await sent(page), ['SQUARE press']);
  await page.mouse.up();
  await wait(50);
  assert.deepEqual(await sent(page), ['SQUARE release']);
  await page.mouse.wheel(0, -100);
  await wait(500);
  assert.deepEqual(await sent(page), ['left start -1,0', 'CIRCLE press', 'left end', 'CIRCLE release']);
  await press(page, 'middle');
  await page.mouse.wheel(0, 100);
  await wait(100);
  assert.equal(await mode(page), 'RADIO');
  assert.deepEqual(await sent(page), ['R3 press', 'LEFT press']);
  assert.match(await held(page), /R3/, 'what is switched on stays on');
});

test('a hold on a click ends when the mouse is let go or right-clicked', async t => {
  const page = await remote(t);
  await ownSetup(page, 'gta6');
  await playing(page);
  await choose(page, 'Aim gun');
  await page.mouse.down();
  await wait(600);
  assert.deepEqual(await sent(page), ['L2 press', 'R2 press'], 'holding keeps firing');
  await page.mouse.down({ button: 'right' });
  await wait(100);
  assert.deepEqual(await sent(page), ['R2 release'], 'the wheel menu opens and the aim stays');
  await page.keyboard.press('Escape');
  assert.equal((await sent(page)).at(-1), 'release_all');
  assert.equal(await held(page), 'Held: none');
});

test('Mouse play and Click to hold can share the left stick', async t => {
  const page = await remote(t);
  await page.locator('#holdMode').check();
  await page.locator('#customize').click();
  await playing(page);
  await choose(page, 'Free mouse');
  await page.waitForFunction(() => !$('screenbox').classList.contains('captured'));
  await page.locator('[data-hold="Up"]').click();
  await page.locator('#screenbox').click({ position: { x: 60, y: 60 } });
  await page.waitForFunction(() => $('screenbox').classList.contains('captured'));
  await sent(page);
  await press(page);
  assert.deepEqual(await sent(page), ['left end']);
});

test('changes are kept, can be undone, and never touch the built-in setups', async t => {
  const page = await remote(t);
  await page.locator('#gameSetup').selectOption('gta6');
  const original = await page.evaluate(() => JSON.stringify(raw.gta6));
  await ownSetup(page, 'gta6');
  assert.equal(await page.locator('#editTitle').textContent(), 'My GTA 6');
  await page.locator('#tab-mouse').click();
  await page.locator('#on-foot-down').selectOption('SQUARE');
  await page.locator('#page-gas').selectOption('CROSS');
  await page.locator('#editUndo').click();
  assert.equal(await page.locator('#page-gas').inputValue(), 'R2');
  await page.locator('#editDone').click();
  await page.locator('#mousePlay').check();
  await page.locator('#lookSpeed').fill('9');
  await page.reload();
  assert.equal(await page.locator('#gameSetup option:checked').textContent(), 'My GTA 6');
  assert.equal(await page.locator('#lookSpeed').inputValue(), '9');
  assert.equal(await page.evaluate(() => setup.mouse.foot.down), 'SQUARE');
  assert.equal(await page.evaluate(() => JSON.stringify(raw.gta6)), original);
  // Deleting is one step to undo, with the slider where it was.
  await page.locator('#customize').click();
  await page.locator('#tab-share').click();
  await page.locator('#deleteSetup').click();
  assert.equal(await page.locator('#gameSetup').inputValue(), 'any');
  await page.locator('#editUndo').click();
  assert.equal(await page.locator('#gameSetup option:checked').textContent(), 'My GTA 6');
  assert.equal(await page.locator('#lookSpeed').inputValue(), '9');
  // Removing a button also takes it off the mouse.
  await page.locator('#tab-buttons').click();
  await page.getByRole('button', { name: 'Delete jump' }).click();
  assert.equal(await page.evaluate(() => setup.mouse.foot.up), '');
  await page.getByRole('button', { name: 'Delete fire' }).click();
  await page.locator('#editUndo').click();
  assert.deepEqual(await page.evaluate(() => [setup.mouse.foot.up, setup.mouse.aim.left]), ['', 'a2'], 'each delete is its own step');
});

test('a saved file opens on another PC and plays the same', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Pick a gun', 'time 0.5', ['L1', 'RIGHT_UP'], 'g');
  await page.locator('#tab-share').click();
  await page.locator('#about-name').fill('Rally <b>1</b>');
  await page.locator('#about-uses').fill('One mouse');
  await page.locator('#about-tried').check();
  assert.match(await page.locator('#editBody').textContent(), /check the game's rules/);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#saveFile').click()]);
  assert.equal(download.suggestedFilename(), 'rally-b-1-b.json');
  const file = await download.path();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.tried, true);
  assert.equal(await page.locator('#editBody pre').textContent(), JSON.stringify(saved, null, 2), 'the page shows all of the file');

  const other = await remote(t);
  await other.locator('#customize').click();
  await other.locator('#setupFile').setInputFiles({ name: 'gun.json', mimeType: 'application/json', buffer: fs.readFileSync(file) });
  await other.waitForFunction(() => $('editNote').textContent.startsWith('Opened Rally <b>1</b>'));
  assert.equal(await other.locator('#editor b').count(), 0, 'names are only text');
  assert.deepEqual(await other.evaluate(() => raw[$('gameSetup').value]), saved);
  await other.locator('#editUndo').click();
  assert.equal(await other.locator('#gameSetup').inputValue(), 'any', 'one click goes back');
  assert.equal(await other.locator('#gameSetup option').count(), 2);
});

test('files that do not fit are refused with a reason, and nothing changes', async t => {
  const page = await remote(t);
  await page.locator('#customize').click();
  const good = { ps5RemoteSetup: 1, name: 'Fine' };
  const action = { id: 'a1', name: 'x', parts: ['CROSS'] };
  const cases = [
    ['not json', /isn't a setup file/], ['null', /isn't a setup file/], ['[]', /isn't a setup file/], ['{"name":"x"}', /isn't a setup file/],
    [{ ...good, ps5RemoteSetup: 2 }, /newer version/],
    [{ ...good, name: 5 }, /isn't text/], [{ ...good, name: 'x'.repeat(41) }, /longer than 40/],
    [{ ...good, sliders: { lookSpeed: 99 } }, /lookSpeed must be a number from 1 to 10/],
    [{ ...good, feel: { walkFull: '70' } }, /must be a number/],
    [{ ...good, feel: { sprintPresses: 1.5 } }, /whole number/], [{ ...good, feel: { dead: 100, walkFull: 30 } }, /dead must be/],
    [{ ...good, camera: [[5, 1], [1, 1]] }, /camera/], [{ ...good, camera: [[1, 'x']] }, /camera/],
    [{ ...good, aim: 'constructor' }, /doesn't know/], [{ ...good, aim: ['L2'] }, /doesn't know/],
    [{ ...good, actions: [{ ...action, parts: ['POWER_OFF'] }] }, /presses something/],
    [{ ...good, actions: [{ ...action, seconds: 600 }] }, /from 0.1 to 5/],
    [{ ...good, actions: [{ ...action, parts: Array(7).fill('UP') }] }, /more than 6 things/],
    [{ ...good, actions: [action, action] }, /can't be read/],
    [{ ...good, actions: Array(25).fill(action) }, /more than 24/],
    [{ ...good, actions: [{ ...action, how: 'toString' }] }, /doesn't know/],
    [{ ...good, mouse: { foot: { left: 'a7' } } }, /doesn't know/], [{ ...good, mouse: { aim: { left: 'sprint' } } }, /doesn't know/],
    [{ ...good, keys: { CROSS: 'escape' } }, /doesn't know/], [{ ...good, keys: { CROSS: 'x', CIRCLE: 'x' } }, /X key twice/],
    [{ ...good, keys: { RELEASE: 'x' } }, /doesn't know/], [{ ...good, wheels: [{ id: 'w1', name: 'x' }] }, /no button/],
    [{ ...good, ring: { foot: ['a7'] } }, /doesn't know/], [{ ...good, ring: { foot: 'free' } }, /wheel menu/],
    [{ ...good, ring: { foot: Array(9).fill('') } }, /wheel menu/], [{ ...good, wheels: [{ hold: 'L1' }] }, /can't be read/],
    ['"' + 'x'.repeat(70000) + '"', /too big/],
  ];
  for (const [content, reason] of cases) {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    await page.evaluate(() => { $('editNote').textContent = ''; });
    await page.locator('#setupFile').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from(text) });
    await page.waitForFunction(() => $('editNote').textContent);
    assert.match(await note(page), reason, text.slice(0, 80));
    assert.match(await note(page), /Nothing changed/);
  }
  assert.equal(await page.locator('#gameSetup option').count(), 2);
  // Anything the app doesn't know stays out, and a short file gets the usual settings.
  const extra = { ...good, name: 'A\u202Eb\n c', script: 'alert(1)', __proto__x: 1, mouse: { foot: { left: 'stop', onclick: 'x' } }, ring: { foot: ['CROSS'], onclick: ['x'] } };
  await page.locator('#setupFile').setInputFiles({ name: 'ok.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(extra)) });
  await page.waitForFunction(() => $('editNote').textContent.startsWith('Opened A b c'));
  const kept = await page.evaluate(() => raw[$('gameSetup').value]);
  assert.ok(!('script' in kept) && !('onclick' in kept.mouse.foot) && !('onclick' in kept.ring));
  assert.deepEqual(kept.ring.foot.filter(Boolean), ['CROSS', 'free'], 'a wheel menu always gives the mouse back');
  assert.equal(kept.keys.CROSS, 'enter');
});

test('a setup this version cannot read is left alone', async t => {
  const page = await remote(t);
  await page.evaluate(() => localStorage.setItem('ps5-remote-setups', JSON.stringify({ mynew: { ps5RemoteSetup: 2, name: 'Later' } })));
  await page.reload();
  assert.equal(await page.locator('#gameSetup option').count(), 2);
  await ownSetup(page);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('ps5-remote-setups')).mynew.name), 'Later');
});

test('a keyboard alone makes a button, uses it and saves', async t => {
  const page = await remote(t);
  const focus = () => page.evaluate(() => document.activeElement.id);
  const tabTo = async id => {
    for (let i = 0; i < 80 && await focus() !== id; i++) await page.keyboard.press('Tab');
    assert.equal(await focus(), id);
  };
  await tabTo('customize');
  await page.keyboard.press('Enter');
  await tabTo('copySetup');
  await page.keyboard.press('Enter');
  await tabTo('addAction');
  await page.keyboard.press('Enter');
  await tabTo('do-a4-name');
  await page.keyboard.press('Control+A');
  await page.keyboard.type('Jump');
  await tabTo('do-a4-how');
  await page.keyboard.type('Click on');
  assert.equal(await focus(), 'do-a4-how', 'the list keeps focus after a change');
  await tabTo('do-a4-part0');
  await page.keyboard.type('L1');
  await tabTo('do-a4-part1');
  await page.keyboard.type('Left stick up');
  assert.equal(await page.locator('#do-a4-part1').inputValue(), 'LEFT_UP');
  assert.equal(await page.locator('#do-a4-part2').count(), 1, 'there is room for more at once');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#editor').isVisible(), false);
  await sent(page);
  await page.locator('[data-mine="a4"]').focus();
  await page.keyboard.press('Enter');
  await wait(150);
  assert.deepEqual(await sent(page), ['L1 press', 'left start 0,-1']);
  await page.keyboard.press('Space');
  await wait(250);
  assert.deepEqual(await sent(page), ['L1 release', 'left end']);
});

test('the editor fits small screens, and Assist closes it', async t => {
  const page = await remote(t);
  await ownSetup(page, 'gta6');
  for (const width of [360, 1366]) {
    await page.setViewportSize({ width, height: 640 });
    for (const tab of ['buttons', 'mouse', 'ring', 'keys', 'share']) {
      await page.locator('#tab-' + tab).click();
      assert.ok(await page.locator('#editBody').evaluate(el => el.scrollWidth <= el.clientWidth), tab + ' ' + width);
      const done = await page.locator('#editDone').boundingBox();
      assert.ok(done.y >= 0 && done.x + done.width <= width);
      const small = await page.locator('#editor :is(button, select, input:not([type="checkbox"])):visible').evaluateAll(els =>
        els.filter(el => el.getBoundingClientRect().height < 44).map(el => el.outerHTML));
      assert.deepEqual(small, []);
    }
  }
  await page.evaluate(() => renderAssist({ phase: 'active', version: 9, title: 'Game', message: '' }));
  assert.equal(await page.locator('#editor').isVisible(), false);
  await page.locator('#customize').click();
  assert.equal(await page.locator('#editor').isVisible(), false);
});

test('typing a name never swallows the next click or Tab', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'One', 'tap', ['CROSS']);
  const type = async (id, words) => {
    await page.locator(id).click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type(words);
  };
  await type('#do-a4-name', 'Jump');
  await page.locator('#addAction').click();
  assert.equal(await page.locator('#editBody fieldset').count(), 5);
  await type('#do-a4-name', '  Leap ');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'do-a4-how');
  assert.equal(await page.locator('#do-a4-name').inputValue(), 'Leap');
  assert.equal(await page.locator('#do-a4-delete').textContent(), 'Delete Leap');
  await page.locator('#editDone').click();
  await page.locator('#mousePlay').check();
  await page.locator('#lookSpeed').fill('9');
  await page.locator('#customize').click();
  await page.locator('#tab-share').click();
  await type('#about-name', 'Mine');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#saveFile').click()]);
  const saved = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
  assert.deepEqual([saved.name, saved.sliders.lookSpeed], ['Mine', 9], 'the file has the newest name and slider');
});

test('quick clicks and two mouse buttons each keep what they hold', async t => {
  const page = await remote(t);
  await ownSetup(page, 'gta6');
  await page.locator('#tab-mouse').click();
  await page.locator('#on-foot-left').selectOption('SQUARE');
  await page.locator('#on-foot-middle').selectOption('CIRCLE');
  await playing(page);
  await page.mouse.down();
  await page.mouse.down({ button: 'middle' });
  await wait(150);
  assert.deepEqual(await sent(page), ['SQUARE press', 'CIRCLE press']);
  await page.mouse.up();
  await page.mouse.up({ button: 'middle' });
  await wait(150);
  assert.deepEqual(await sent(page), ['SQUARE release', 'CIRCLE release']);
  await choose(page, 'Aim gun');
  await sent(page);
  await page.mouse.down(); await page.mouse.up();
  await wait(250);
  await page.mouse.down(); await page.mouse.up();
  await wait(300);
  assert.deepEqual(await sent(page), ['R2 press'], 'the second click fires for its own full time');
  await wait(200);
  assert.deepEqual(await sent(page), ['R2 release']);
});

test('a hold started again too soon, and a hidden one, still show and work', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Combo', 'hold', ['L1', 'SQUARE'], 'g');
  await addButton(page, 'Hidden', 'switch', ['R2'], 'h');
  await page.locator('#do-a4-show').uncheck();
  await page.locator('#do-a5-show').uncheck();
  await page.locator('#editDone').click();
  await page.evaluate(() => document.activeElement.blur());
  await sent(page);
  await page.keyboard.down('g');
  await wait(250);
  await page.keyboard.up('g');
  await wait(30);
  await page.keyboard.down('g');
  await wait(300);
  assert.deepEqual(await sent(page), ['L1 press', 'SQUARE press', 'L1 release', 'SQUARE release', 'L1 press', 'SQUARE press']);
  await page.keyboard.up('g');
  await wait(250);
  assert.equal(await page.locator('#holdBar').isVisible(), false);
  await page.keyboard.press('h');
  assert.equal(await page.locator('#releaseHolds').isVisible(), true);
  await page.locator('#releaseHolds').click();
  assert.equal(await held(page), 'Held: none');
});

test('a dragged stick and the menu cursor do not fight with an action', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Dodge', 'time 0.5', ['LEFT_LEFT', 'CIRCLE'], 'g');
  await addButton(page, 'Run', 'switch', ['LEFT_UP']);
  await page.locator('#editDone').click();
  await page.evaluate(() => document.activeElement.blur());
  await page.locator('[data-stick="left"]').hover({ position: { x: 60, y: 10 } });
  await page.mouse.down();
  await sent(page);
  await page.keyboard.press('g');
  await wait(900);
  assert.deepEqual(await sent(page), ['CIRCLE press', 'CIRCLE release'], 'the hand keeps the stick');
  await page.mouse.up();
  await page.evaluate(() => { $('video').classList.remove('hidden'); $('screenmsg').classList.add('hidden'); });
  await page.locator('#mousePlay').check();
  await page.locator('#menus').click();
  await page.locator('#cursor').click();
  await mine(page, 'Run').click();
  await sent(page);
  const box = await page.locator('#screenbox').boundingBox();
  await page.mouse.move(box.x + 30, box.y + 40);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  assert.deepEqual(await sent(page), []);
  assert.match(await held(page), /Left stick up/);
});

test('several ways to hold one button all have to let go', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Both', 'time 0.5', ['L2', 'R2']);
  await addButton(page, 'Shoulder', 'switch', ['L1', 'RIGHT_UP']);
  await page.locator('#tab-keys').click();
  await page.locator('#key-RIGHT_UP').selectOption('g');
  await page.locator('#editDone').click();
  await page.locator('#holdMode').check();
  await page.evaluate(() => document.activeElement.blur());
  await sent(page);
  await page.keyboard.down('1');  // A pedal on L2.
  await mine(page, 'Both').click();
  await wait(900);
  assert.deepEqual(await sent(page), ['L2 press', 'L2 press', 'R2 press', 'R2 release']);
  await page.keyboard.up('1');
  assert.deepEqual(await sent(page), ['L2 release']);
  await page.locator('[data-hold="L1"]').click();
  await mine(page, 'Shoulder').click();
  await wait(100);
  await page.locator('[data-hold="L1"]').click();
  assert.deepEqual(await sent(page), ['L1 press', 'right start 0,-1']);
  // A drag takes the stick, and the first button must not let go of what a key then holds.
  await page.locator('[data-stick="right"]').click();
  await page.evaluate(() => document.activeElement.blur());
  await sent(page);
  await page.keyboard.down('g');
  await mine(page, 'Shoulder').click();
  await wait(300);
  assert.deepEqual(await sent(page), ['right start 0,-1', 'L1 release']);
  await page.keyboard.up('g');
  assert.deepEqual(await sent(page), ['right end']);
});

test('an Assist request stops actions, and nothing late cancels it', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Series', 'steps', ['UP', 'DOWN', 'UP']);
  await addButton(page, 'On', 'switch', ['L1', 'LEFT_UP']);
  await page.locator('#editDone').click();
  await mine(page, 'On').click();
  await wait(100);
  await mine(page, 'Series').click();
  await sent(page);
  await page.evaluate(() => renderAssist({ phase: 'waiting', version: 9, title: 'Game', message: '' }));
  assert.deepEqual((await sent(page)).sort(), ['L1 release', 'UP release', 'left end']);
  await wait(700);
  assert.deepEqual(await sent(page), []);
});

test('aiming, fists and the menu cursor keep working around the player\'s own choices', async t => {
  const page = await remote(t);
  await ownSetup(page, 'gta6');
  await page.locator('#tab-mouse').click();
  await page.locator('#on-aim-up').selectOption('L2');
  await page.locator('#on-aim-down').selectOption('a2');
  await page.locator('#on-act-left').selectOption('');
  await page.locator('#on-act-down').selectOption('a5');
  await page.locator('#tab-keys').click();
  await page.locator('#key-LEFT_UP').selectOption('g');
  await playing(page);
  await choose(page, 'Aim gun');
  await sent(page);
  await page.mouse.wheel(0, -100);
  await wait(400);
  assert.equal((await sent(page)).at(-1), 'L2 press', 'aiming goes on after a tap of its button');
  await page.mouse.wheel(0, 100);
  await wait(250);
  assert.deepEqual(await sent(page), ['R2 press'], 'a roll fires for the full time too');
  await wait(300);
  await choose(page, 'Free mouse');
  await page.waitForFunction(() => !$('screenbox').classList.contains('captured'));
  await page.locator('#menus').click();
  await page.locator('#cursor').click();
  await page.evaluate(() => document.activeElement.blur());
  const box = await page.locator('#screenbox').boundingBox();
  await page.mouse.move(box.x + box.width - 20, box.y + box.height / 2);
  await sent(page);
  await page.keyboard.press('g');
  await wait(300);
  assert.match((await sent(page)).at(-1), /^left start (1|0\.99)/, 'the map goes on moving');
});

test('passing over a choice in a list adds nothing', async t => {
  const page = await remote(t);
  await ownSetup(page);
  const before = await page.evaluate(() => JSON.stringify(raw[$('gameSetup').value]));
  await page.locator('#tab-mouse').click();
  for (const what of ['sprint', 'CROSS', 'a1']) await page.locator('#on-foot-up').selectOption(what);
  assert.equal(await page.evaluate(() => JSON.stringify(raw[$('gameSetup').value])), before);
  await page.locator('#setupFile').setInputFiles({ name: 'x.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ps5RemoteSetup: 1, name: 'Last', actions: [{ id: 'a9999', name: 'Z', parts: ['UP'] }] })) });
  await page.waitForFunction(() => $('editNote').textContent.startsWith('Opened Last'));
  await page.locator('#tab-buttons').click();
  await page.locator('#addAction').click();
  assert.equal(await page.locator('#editBody fieldset').count(), 2);
});

test('with nothing to do in a fight, the same click aims at once', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await page.locator('#tab-mouse').click();
  for (const slot of ['left', 'up', 'down']) await page.locator('#on-act-' + slot).selectOption('');
  await playing(page);
  assert.match(await page.locator('#playHint').textContent(), /click: aim\./);
  await press(page, 'middle');
  assert.equal(await mode(page), 'AIM');
  assert.deepEqual(await sent(page), ['L2 press']);
});

test('rolling again blocks for longer, and a click in the car lets go without a handbrake', async t => {
  const page = await remote(t);
  await ownSetup(page, 'gta6');
  await page.locator('#tab-mouse').click();
  await page.locator('#page-handbrake').selectOption('');
  await playing(page);
  assert.match(await page.locator('#playHint').textContent(), /click: fight\./);
  await press(page, 'middle');
  await page.mouse.wheel(0, -100);
  await wait(700);
  await page.mouse.wheel(0, -100);
  await wait(600);
  assert.deepEqual(await sent(page), ['CROSS press']);
  await wait(600);
  assert.deepEqual(await sent(page), ['CROSS release']);
  await choose(page, 'More', 'Driving');
  assert.match(await page.locator('#playHint').textContent(), /Click: let go\./);
  await turn(page, 0, -200);
  assert.deepEqual(await sent(page), ['R2 press']);
  await press(page);
  assert.deepEqual(await sent(page), ['R2 release']);
});

test('players change every spot on the wheel menu', async t => {
  const page = await remote(t);
  await ownSetup(page);
  await addButton(page, 'Heal', 'time 0.5', ['L1', 'DOWN']);
  await page.locator('#tab-ring').click();
  assert.equal(await page.locator('#editBody select').count(), 40);
  await page.locator('#ring-foot-0').selectOption('a4');
  await page.locator('#ring-foot-1').selectOption('free');
  assert.equal(await page.locator('#ring-foot-5').inputValue(), 'R1', 'Free mouse trades places, so it is never lost');
  assert.deepEqual(await page.locator('#ring-foot-1 option').evaluateAll(all => all.map(el => el.value)), ['free']);
  await page.locator('#ring-foot-2').selectOption('');
  await page.locator('#ring-car-0').selectOption('CIRCLE');
  assert.equal(await page.locator('#ring-car-5').inputValue(), 'free', 'the driving wheel needs a way out too');
  await playing(page);
  await press(page, 'right');
  assert.deepEqual(await labels(page), ['Heal', 'Free mouse', '', 'Pause', '✕', 'R1', '□', 'More']);
  await turn(page, 40, 0);
  assert.notEqual(await mode(page), '', 'an empty spot is never picked');
  await press(page, 'right');
  await choose(page, 'Heal');
  await wait(800);
  assert.deepEqual(await sent(page), ['L1 press', 'DOWN press', 'L1 release', 'DOWN release']);
  await choose(page, 'More', 'Driving');
  await press(page, 'right');
  assert.deepEqual(await labels(page), ['○', '', '', '', '', 'Free mouse', '', '']);
  await page.keyboard.press('Escape');
  await page.locator('#customize').click();
  await page.locator('#tab-buttons').click();
  await page.getByRole('button', { name: 'Delete Heal' }).click();
  assert.equal(await page.evaluate(() => setup.ring.foot[0]), '', 'a deleted button leaves the wheel');
});

test('a short check times the camera and keeps it in the player\'s setup', async t => {
  const page = await remote(t);
  await page.clock.install();
  await ownSetup(page);
  await page.locator('#tab-mouse').click();
  await page.locator('#checkCamera').click();
  assert.match(await note(page), /Turn on Live view first/);
  await page.evaluate(() => { $('video').classList.remove('hidden'); $('screenmsg').classList.add('hidden'); });
  const picture = () => page.locator('#screenbox').click({ position: { x: 60, y: 60 } });
  const turnFor = async ms => { await picture(); await page.clock.runFor(500); await picture(); await page.clock.runFor(ms); await picture(); };
  const start = async () => {
    await page.locator('#checkCamera').click();
    assert.equal(await page.locator('#editor').isVisible(), false);
    assert.equal(await mode(page), 'Click to start');
    await sent(page);
    await picture();
    await page.clock.runFor(10000);
    assert.equal(await mode(page), 'Click when it turns');
    await page.locator('#checkNow').click();  // The button does the same as a click on the picture.
    const pushes = await sent(page);
    assert.equal(pushes[0], 'right start 0.05,0');
    assert.equal(pushes.at(-1), 'right end');
  };
  await start();
  await picture();
  await page.clock.runFor(500);
  assert.deepEqual(await sent(page), ['right start 1,0'], 'full speed first');
  await picture();
  await page.clock.runFor(200);
  await picture();
  assert.equal(await mode(page), 'Click when it comes back', 'a double click does not end the turn');
  await page.clock.runFor(1800);
  await picture();
  await turnFor(6000);
  await turnFor(24000);
  assert.equal(await page.locator('#editor').isVisible(), true);
  assert.match(await note(page), /camera now matches/);
  assert.deepEqual((await sent(page)).slice(-2), ['right end', 'release_all']);
  const camera = await page.evaluate(() => setup.camera), from = camera[0][1];
  assert.ok(from > 0.3 && from < 0.4, JSON.stringify(camera));
  for (const [i, speed] of [1, 15, 60, 180].entries()) assert.ok(Math.abs(camera[i][0] - speed) < speed * 0.1, JSON.stringify(camera));
  assert.ok(Math.abs(camera[2][1] - (from + (1 - from) * 2 / 3)) < 0.01 && camera[3][1] === 1);
  // Turns that cannot be right change nothing, and Esc stops the camera.
  await start();
  await turnFor(9000);
  await turnFor(3000);
  await turnFor(20000);
  assert.match(await note(page), /didn't fit together\. Nothing changed/);
  assert.deepEqual(await page.evaluate(() => setup.camera), camera);
  await start();
  await picture();
  await page.keyboard.press('Escape');
  assert.equal((await sent(page)).at(-1), 'release_all');
  await page.clock.runFor(1000);
  assert.deepEqual(await sent(page), []);
  assert.notEqual(await mode(page), 'Click when it passes the middle');
});
