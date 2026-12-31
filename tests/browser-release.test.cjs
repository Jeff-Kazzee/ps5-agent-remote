// See tests/README.md for the pinned Playwright setup and Chrome requirement.
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

// The page tucks settings and extras away. Most tests use something in there.
const openAll = page => page.evaluate(() => { showTools(true); $('extras').open = true; });

async function remote(t, options) {
  const context = await browser.newContext(options);
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => route.request().url() === 'http://remote.test/'
    ? route.fulfill({ path: path.join(__dirname, '../web/index.html'), contentType: 'text/html' })
    : route.abort());
  await page.addInitScript(() => {
    window.commands = [];
    window.sockets = [];
    window.videos = [];
    window.WebSocket = class {
      readyState = 1;
      constructor(url) { (url.endsWith('/ws/video') ? videos : sockets).push(this); }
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
  await openAll(page);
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
  const box = await stick.boundingBox();
  await stick.hover({position: {x: box.width * .8, y: box.height / 2}});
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
  await page.locator('[data-stick="right"]').hover();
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
  await page.locator('#overlay [data-b="R2"]').hover();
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

async function requestAssist(page, phase = 'active', version = 1, message = 'Checking Games') {
  await page.evaluate(({phase,version,message}) => {
    sockets[0].onmessage({data: JSON.stringify({type:'assist', view:{
      phase, version, title:'Terraria', message, request_id:'visible-id',
    }})});
  }, {phase,version,message});
}

test('actual Stop by click, Enter and Space sends only cancellation and never Cross', async t => {
  const page = await remote(t);
  await page.locator('#holdMode').check();
  assert.equal(await page.locator('#holdBar').isVisible(), true);
  const stop = page.getByRole('button', {name:'Stop and take over'});
  for (const [i, action] of ['click','Enter','Space'].entries()) {
    await requestAssist(page, 'active', i + 1);
    assert.equal(await page.locator('#holdBar').isVisible(), false);
    if (action === 'click') await stop.click();
    else await stop.press(action);
    assert.deepEqual(await sent(page), [{type:'assist_stop', request_id:'visible-id', seq:i+1}]);
  }
  await requestAssist(page, 'ended', 4);
  assert.equal(await page.locator('#holdBar').isVisible(), true);
});

test('hiding a focused release or cancel button never turns Enter into Cross', async t => {
  const page = await remote(t);
  await page.locator('#holdMode').check();
  for (const [i, id] of ['releaseHolds', 'cancelRequest'].entries()) {
    await requestAssist(page, 'waiting', 3*i + 1);
    await page.locator('#' + id).focus();
    await page.keyboard.down('Space');
    await requestAssist(page, 'active', 3*i + 2);
    await page.keyboard.up('Space');
    assert.deepEqual(await sent(page), []);
    await page.keyboard.press('Enter');
    assert.deepEqual(await sent(page), [{type:'assist_stop', request_id:'visible-id', seq:i+1}]);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'assistControl');
    await requestAssist(page, 'ended', 3*i + 3);
    await page.keyboard.press('Enter'); // Dismiss
    await page.keyboard.press('Enter');
    assert.deepEqual(await sent(page), []);
  }
});

test('Escape releases all holds immediately from the movement cluster', async t => {
  const page = await remote(t);
  await page.locator('[data-layout="left"]').click();
  await page.locator('#holdMode').check();
  await page.locator('[data-hold="L2"]').press('Enter');
  await page.locator('[data-hold="Up"]').press('Enter');
  assert.deepEqual((await sent(page)).map(c => c.type), ['button', 'stick']);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  assert.deepEqual(await sent(page), [release(3)]);
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  assert.equal(await page.locator('[data-hold="Up"]:focus').count(), 1);
});

test('player starts beside a live picture and progress preserves focus', async t => {
  const page = await livePage(t);
  await requestAssist(page, 'waiting');
  const start = page.getByRole('button', {name:'Start Assist'});
  await start.press('Enter');
  assert.deepEqual(await sent(page), [{type:'assist_start', request_id:'visible-id', seq:1}]);
  await requestAssist(page, 'active', 2);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'assistControl');
  assert.equal(await page.locator('#assistStatus').getAttribute('role'), 'status');
  assert.match(await page.locator('#assistTitle').textContent(), /Terraria/);
  await page.keyboard.press('Space');
  assert.deepEqual(await sent(page), [{type:'assist_stop', request_id:'visible-id', seq:2}]);
});

test('page lifecycle events cancel pending taps even after keyup', async t => {
  const page = await remote(t);
  await page.locator('#overlay [data-b="CIRCLE"]').press('Enter');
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
  await page.locator('#overlay [data-b="L1"]').hover();
  await page.mouse.down();
  await page.evaluate(() => {
    releaseLocalInputs();
    document.querySelector('#overlay [data-b="L1"]').remove();
    releaseLocalInputs();
  });
  await page.mouse.up();
  await page.locator('#overlay [data-b="CIRCLE"]').press('Enter');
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

test('old pointer events do not cancel a fresh hold or drag', async t => {
  const page = await remote(t);
  await page.evaluate(() => {
    const stick = document.querySelector('[data-stick="right"]');
    const key = document.querySelector('[data-b="R1"]');
    stick.setPointerCapture = () => {};
    const fire = (el, name, pointerId) => el.dispatchEvent(new PointerEvent(name, { pointerId }));
    for (const id of [7, 9]) {
      fire(stick, 'pointerdown', id);
      fire(key, 'pointerdown', id);
      if (id === 7) releaseLocalInputs();
    }
    fire(stick, 'lostpointercapture', 7);
    fire(key, 'pointercancel', 7);
    fire(stick, 'pointerup', 9);
    fire(key, 'pointerup', 9);
  });
  assert.deepEqual((await sent(page)).map(c => c.phase || c.action || c.type),
    ['start', 'press', 'release_all', 'start', 'press', 'end', 'release']);
  await isNeutral(page);
});

async function livePage(t) {
  const page = await remote(t);
  await page.evaluate(async () => {
    const original = window.fetch;
    const blob = await new Promise(resolve => document.createElement('canvas').toBlob(resolve, 'image/jpeg'));
    window.pictures = [];
    window.fetch = async (url, options) => {
      if (!url.startsWith('/api/screen.jpg')) return original(url, options);
      pictures.push(url);
      if (pictures.length > 1) {
        // Deliberately ignore abort, like a late response from a previous session.
        await new Promise(resolve => { window.resumePicture = resolve; });
        if (window.failPicture) return Response.json({ok: false}, {status: 503});
      }
      return new Response(blob);
    };
  });
  await page.locator('#live').check();
  await page.locator('#screen').waitFor({state: 'visible', timeout: 4000});
  await page.waitForFunction(() => !!window.resumePicture, null, {timeout: 4000});
  return page;
}

for (const reason of ['disconnect', 'socket', 'protected', 'unavailable', 'stalled']) {
  test('Live view removes a stale picture on ' + reason, async t => {
    const page = await livePage(t);
    if (reason === 'disconnect') await page.locator('[data-act="disconnect"]').click();
    if (reason === 'socket') await page.evaluate(() => sockets[0].close());
    if (reason === 'protected') await page.evaluate(async () => {
      window.fetch = async () => Response.json({ connected: true, protected_content: true });
      await tick();
    });
    if (reason === 'unavailable') await page.evaluate(() => { window.failPicture = true; resumePicture(); });
    const status = page.locator('#screenmsg[role="status"]');
    await status.waitFor({state: 'visible', timeout: 4000});
    assert.match(await status.textContent(), /disconnected|protected|fresh picture/i);
    if (reason === 'stalled') await page.locator('#live').uncheck();
    assert.equal(await page.locator('#live').isChecked(), false);
    await page.evaluate(() => resumePicture());
    await page.waitForTimeout(800);
    assert.equal(await page.locator('#screen').getAttribute('src'), null);
    const requests = await page.evaluate(() => pictures);
    assert.equal(requests.length, 2);
    assert.ok(requests.every(url => url.includes('live=1')));
    assert.ok(!(await sent(page)).includes('/api/action/connect'));
  });
}

test('Space started before a reset or reconnect cannot tap after takeover', async t => {
  const page = await remote(t);
  const cross = page.locator('#overlay [data-b="CROSS"]');
  await cross.focus();
  for (const reason of ['reset', 'blur', 'layout', 'reconnect', 'offline']) {
    if (reason === 'offline') await page.evaluate(() => sockets.at(-1).close());
    await page.keyboard.down('Space');
    if (reason === 'reset') await page.evaluate(() => sockets.at(-1).reset(inputSeq));
    if (reason === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    if (reason === 'layout') await page.evaluate(() => releaseLocalInputs());
    if (reason === 'reconnect') {
      await page.evaluate(() => sockets[0].close());
      await page.waitForFunction(() => sockets.length === 2);
    }
    if (reason === 'offline') await page.waitForFunction(() => sockets.length === 3);
    await page.keyboard.down('Space'); // Auto-repeat must not re-arm an old gesture.
    await page.keyboard.up('Space');
    assert.deepEqual(await sent(page), reason === 'blur' ? [release(1)] : [], reason);
  }
  await cross.press('Space');
  await cross.evaluate(el => el.click());
  assert.deepEqual(await sent(page), [button('CROSS', 'tap', 1), button('CROSS', 'tap', 2)]);
});

test('layout change cancels a complete click still queued during connection startup', async t => {
  const page = await remote(t);
  await page.locator('#overlay [data-b="CROSS"]').click();
  await page.evaluate(() => { releaseLocalInputs(); releaseLocalInputs(); });
  assert.deepEqual(await sent(page), [button('CROSS', 'press', 1), button('CROSS', 'release', 2), release(3)]);
});

test('reset cancels pending Space on system controls but leaves Disconnect available', async t => {
  const page = await remote(t);
  await page.locator('#typetext').fill('sample');
  for (const selector of ['#typebtn', ...['home', 'rest', 'wake', 'connect'].map(a => '[data-act="' + a + '"]:visible')]) {
    await page.locator(selector).focus();
    await page.keyboard.down('Space');
    await page.evaluate(() => sockets[0].reset(0));
    await page.keyboard.up('Space');
    assert.deepEqual(await sent(page), [], selector);
  }
  await page.locator('[data-act="disconnect"]').press('Space');
  assert.deepEqual(await sent(page), [release(1), '/api/action/disconnect']);
});

test('one pointer can move, press Cross, reverse and hold a trigger', async t => {
  const page = await remote(t);
  await page.setViewportSize({width: 360, height: 840});
  await page.locator('[data-layout="right"]').click();
  assert.equal(await page.locator('#holdPanel').isVisible(), false);
  await page.locator('#holdMode').check();
  const hold = name => page.locator('[data-hold="' + name + '"]');
  assert.deepEqual(await page.locator('[data-hold]').evaluateAll(els => els.map(e => e.dataset.hold)),
    ['Up','Down','Left','Right','L1','R1','L2','R2','CROSS','CIRCLE','SQUARE','TRIANGLE']);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await hold('Right').click();
  await page.locator('#compact [data-b="CROSS"]').click();
  assert.equal(await hold('Right').getAttribute('aria-pressed'), 'true');
  await hold('R2').press('Space');
  await page.locator('#compact [data-b="CIRCLE"]').click();
  assert.equal(await page.locator('#held').textContent(), 'Held: Move Right, R2');
  await hold('Left').press('Enter');
  assert.equal(await hold('Right').getAttribute('aria-pressed'), 'false');
  await hold('Left').click();
  await hold('R2').click();
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  const stick = (x, seq) => ({type:'stick', stick:'left', phase:x ? 'start' : 'end', x, y:0, seq});
  assert.deepEqual(await sent(page), [stick(1,1), button('CROSS','press',2), button('CROSS','release',3),
    button('R2','press',4), button('CIRCLE','press',5), button('CIRCLE','release',6),
    stick(-1,7), stick(0,8), button('R2','release',9)]);
});

test('the shape buttons can be held without a right-click', async t => {
  const page = await remote(t);
  for (const layout of ['standard', 'right']) {
    await page.locator(`[data-layout="${layout}"]`).click();
    await page.locator('#holdMode').check();
    for (const [name, button] of [['Cross', 'CROSS'], ['Circle', 'CIRCLE'], ['Square', 'SQUARE'], ['Triangle', 'TRIANGLE']]) {
      const hold = page.getByRole('button', {name: `Hold ${name}`, exact: true});
      const steps = async () => (await sent(page)).map(m => `${m.button} ${m.action}`);
      await sent(page);
      await hold.click();
      assert.equal(await hold.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#held').textContent(), `Held: ${button}`);
      await page.locator(`${layout === 'standard' ? '#overlay' : '#compact'} [data-b="${button}"]`).first().click();
      assert.deepEqual(await steps(), [`${button} press`], 'an ordinary click does not let go of it');
      await hold.press('Enter');
      assert.deepEqual(await steps(), [`${button} release`]);
      assert.equal(await page.locator('#held').textContent(), 'Held: none');
    }
  }
});

test('all hold exit paths clear state and never restore live gestures', async t => {
  const page = await remote(t);
  for (const reason of ['reload','release','blur','tab','disconnect','layout','reset','socket']) {
    await page.locator('[data-layout="left"]').click();
    await page.locator('#holdMode').check();
    await page.locator('[data-hold="Up"]').click();
    await page.locator('[data-hold="L2"]').click();
    assert.equal(await page.locator('#held').textContent(), 'Held: Move Up, L2');
    await sent(page);
    if (reason === 'reload') {
      await page.reload();
  await openAll(page);
      assert.ok(await page.locator('#holdMode').isChecked());
    }
    if (reason === 'release') await page.locator('#releaseHolds').press('Enter');
    if (reason === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    if (reason === 'tab') await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', {value:true, configurable:true});
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
    });
    if (reason === 'disconnect') await page.locator('[data-act="disconnect"]').click();
    if (reason === 'layout') await page.locator('[data-layout="standard"]').click();
    if (reason === 'reset') await page.locator('#resetLayout').click();
    if (reason === 'socket') await page.evaluate(() => sockets[0].close());
    assert.equal(await page.locator('#held').textContent(), 'Held: none', reason);
    assert.equal(await page.locator('[data-hold][aria-pressed="true"]').count(), 0);
    const messages = await sent(page);
    if (['reload','socket'].includes(reason)) assert.deepEqual(messages, []);
    else assert.equal(messages[0].type, 'release_all', reason);
  }
});

test('late Space or click on Stop cannot consent to a replacement request', async t => {
  const page = await remote(t);
  const control = page.locator('#assistControl');
  await page.evaluate(() => {
    document.querySelector('#live').checked = true;
    document.querySelector('#screen').src = 'data:,test';
  });
  for (const [i, reason] of ['Space','click','blur'].entries()) {
    await requestAssist(page, reason === 'blur' ? 'waiting' : 'active', 3*i+1);
    await control.focus();
    if (reason === 'click') { await control.hover(); await page.mouse.down(); }
    else await page.keyboard.down('Space');
    if (reason === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    else {
      await requestAssist(page, 'ended', 3*i+2);
      await page.evaluate(version => sockets[0].onmessage({data:JSON.stringify({type:'assist',
        view:{phase:'waiting', request_id:'next', title:'Terraria', version}})}), 3*i+3);
    }
    if (reason === 'click') await page.mouse.up();
    else await page.keyboard.up('Space');
    const commands = await sent(page);
    assert.deepEqual(commands.map(c => c.type), reason === 'blur' ? ['release_all'] : [], reason);
  }
  await control.click();
  assert.deepEqual(await sent(page), [], 'it replaced a request, so it is reviewed first');
  await page.mouse.move(1, 1);
  await control.click();
  assert.deepEqual((await sent(page)).map(c => c.type), ['assist_start']);
});

// Every click and key press here comes after the new request, meant for what the button said before.
test('clicks and keys meant for Dismiss, Stop or another request never start the one that replaced it', async t => {
  const page = await remote(t);
  const control = page.locator('#assistControl');
  await page.evaluate(() => { $('live').checked = true; $('screen').src = 'data:,test'; });
  let version = 1;
  const show = (phase, id) => page.evaluate(view => sockets.at(-1).onmessage({data: JSON.stringify({type: 'assist', view})}),
    {phase, request_id: id, title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.', version: version++});
  const assists = async () => (await sent(page)).filter(m => m.type !== 'release_all').map(m => [m.type, m.request_id]);
  for (const full of [false, true]) {
    await page.evaluate(full => { showTools(false); setFull(full); }, full);
    for (const before of [['ended'], ['active', 'ended'], ['ended', 'gone'], []]) for (const way of ['click', 'Enter', 'Space']) {
      const name = `${full ? 'full screen' : 'page'}, ${before}, ${way}`, old = `old ${name}`, next = `next ${name}`;
      await show('waiting', old);
      assert.equal(await control.textContent(), 'Start Assist', `${name}: nothing was replaced`);
      for (const phase of before.filter(p => p !== 'gone')) await show(phase, old);
      if (before.includes('gone')) {  // Dismissed, so nothing is replaced and one press starts it.
        await control.click();
        assert.equal(await page.locator('#assistBox').isVisible(), false, name);
        await show('waiting', next);
        if (way === 'click') await control.click(); else await control.press(way);
        assert.deepEqual(await assists(), [['assist_start', next]], name);
      } else {
        await control.focus();
        await show('waiting', next);
        assert.match(await page.locator('#assistStatus').innerText(), /Review it first/, name);
        if (way === 'click') await control.click();
        else for (let i = 0; i < 3; i++) await page.keyboard.press(way);
        assert.deepEqual(await assists(), [], name);
        assert.equal(await control.textContent(), 'Start Assist', `${name}: reviewed`);
        assert.doesNotMatch(await page.locator('#assistStatus').innerText(), /Review it first/, name);  // Only what can be seen.
        assert.equal(await page.evaluate(() => document.activeElement.id), 'assistTitle', name);
        await show('waiting', next);  // Progress on the same request does not ask again.
        await page.mouse.move(1, 1);  // Away from the review, or the click does not count.
        if (way === 'click') await control.click();
        else { await page.keyboard.press('Tab'); await page.keyboard.press('Tab'); await page.keyboard.press(way); }
        assert.deepEqual(await assists(), [['assist_start', next]], name);
      }
      await show('ended', next);
      await control.click();  // Dismiss
      assert.deepEqual(await assists(), [], name);
    }
  }
  // Without a review, the next phases and the next request are as usual.
  for (const [phase, id, label] of [['waiting', 'a', 'Start Assist'], ['waiting', 'b', 'Review request'], ['active', 'b', 'Stop and take over'], ['ended', 'b', 'Dismiss']]) {
    await show(phase, id);
    assert.equal(await control.textContent(), label);
  }
  await control.click();
  await show('waiting', 'c');
  assert.equal(await control.textContent(), 'Start Assist');
});

test('after a review, more clicks on the same spot can only cancel, in any window', async t => {
  const page = await remote(t);
  await page.evaluate(() => { $('live').checked = true; $('screen').src = 'data:,test'; });
  let version = 1;
  for (const [width, height] of [[320, 480], [360, 600], [390, 844], [480, 600], [500, 400], [520, 600], [800, 400], [1024, 600], [1280, 800]]) {
    await page.setViewportSize({width, height});
    for (const full of [false, true]) for (const place of full ? places : ['bottom right']) {
      const name = `${width}x${height}, ${full ? place : 'page'}`;
      const spot = await page.evaluate(([full, place, version]) => {
        showTools(false);
        setFull(full);
        changeLook({place});
        const show = (phase, request_id, i) => renderAssist({phase, request_id, version: version + i, title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'});
        show('waiting', 'old', 0); show('ended', 'old', 1); show('waiting', 'next', 2);
        $('assistControl').scrollIntoView({block: 'nearest'});
        const r = $('assistControl').getBoundingClientRect();
        return {left: r.left, right: r.right, top: r.top, bottom: r.bottom};
      }, [full, place, version]);
      version += 3;
      assert.ok(await page.evaluate(s => {
        const r = $('cancelRequest').getBoundingClientRect(), box = $('assistBox').getBoundingClientRect();
        return r.width && r.right <= box.right && r.bottom <= box.bottom && (r.left >= s.right + 8 || r.top >= s.bottom + 8);
      }, spot), `${name}: Cancel shows before the review too, with a gap`);
      await sent(page);
      const x = (spot.left + spot.right) / 2, y = (spot.top + spot.bottom) / 2;
      const edges = [[spot.right - 3, y], [spot.left + 3, y], [x, spot.top + 3], [x, spot.bottom - 3]];
      await page.mouse.click(...edges[0]);
      assert.equal(await page.locator('#assistControl').textContent(), 'Start Assist', `${name}: reviewed`);
      assert.ok(await page.evaluate(s => {
        const r = $('assistControl').getBoundingClientRect();
        return r.width && (r.left >= s.right + 8 || r.top >= s.bottom + 8);
      }, spot), `${name}: Start is somewhere else, with a gap`);
      for (const edge of edges) await page.mouse.dblclick(...edge);
      const types = (await sent(page)).map(m => m.type);
      // In a very narrow column the box can move a little, so one edge may do nothing.
      assert.ok(types.length >= 6 && types.every(type => type === 'assist_stop'), `${name}: ${types}`);
      await page.evaluate(version => renderAssist({phase: 'idle', request_id: null, version, title: '', message: ''}), version++);
    }
  }
});

// Real mouse and keys. The pointer rests where Dismiss was, the review comes by click or key, and the page may then change.
test('after a review, Start needs the pointer to move away first, whatever the page does', async t => {
  const page = await remote(t);
  await page.evaluate(() => { $('live').checked = true; $('screen').src = 'data:,test'; });
  const control = page.locator('#assistControl');
  const frame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const show = (...views) => page.evaluate(views => {
    for (const [phase, request_id] of views) renderAssist({phase, request_id, version: (assistView?.version || 0) + 1, title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'});
  }, views);
  const starts = async () => (await sent(page)).filter(m => m.type === 'assist_start').length;
  const changes = {
    nothing: () => {},
    'a pixel wider': (w, h) => page.setViewportSize({width: w + 1, height: h}),
    'a pixel narrower': (w, h) => page.setViewportSize({width: w - 1, height: h}),
    'a pixel taller': (w, h) => page.setViewportSize({width: w, height: h + 1}),
    'a pixel shorter': (w, h) => page.setViewportSize({width: w, height: h - 1}),
    'much shorter': (w, h) => page.setViewportSize({width: w, height: h - 60}),
    'full screen on or off': () => page.evaluate(() => setFull(!isFull())),
  };
  for (const [width, height, place] of [[1024, 650, 'bottom right'], [1126, 650, 'top center'], [891, 600, 'top center'], [735, 400, 'top right'], [390, 844, 'page'], [1280, 800, 'page']])
    for (const way of ['click', 'Enter']) for (const [change, apply] of Object.entries(changes)) {
      const name = `${width}x${height}, ${place}, ${way}, ${change}`;
      await page.mouse.move(1, 1);
      await page.setViewportSize({width, height});
      await page.evaluate(place => { showTools(false); setFull(place !== 'page'); changeLook({place: place === 'page' ? 'bottom right' : place, size: 100}); }, place);
      await show(['idle', null], ['waiting', 'old'], ['ended', 'old']);
      await control.scrollIntoViewIfNeeded();
      await frame();
      const old = await control.boundingBox();
      await control.focus();
      await page.mouse.move(old.x + old.width / 2, old.y + old.height / 2);
      await show(['waiting', 'next']);
      await starts();
      const spot = await control.boundingBox();
      const x = spot.x + spot.width / 2;
      // By key, the pointer still rests on the old Dismiss. By click, it is on Review.
      const points = way === 'click' ? [spot.y + 3, spot.y + spot.height / 2, spot.y + spot.height - 3] : [old.y + old.height / 2];
      if (way === 'click') await page.mouse.click(x, points[1]); else await page.keyboard.press(way);
      assert.equal(await control.textContent(), 'Start Assist', `${name}: reviewed`);
      await apply(width, height);
      await frame();
      for (const y of [...points, ...points]) await page.mouse.click(x, y);
      assert.equal(await starts(), 0, name);
      await page.mouse.move(1, 1);
      await control.click();
      assert.equal(await starts(), 1, `${name}: a real choice works`);
    }
  // The page says why nothing happened. Keys and clicks without a pointer still count.
  await page.setViewportSize({width: 1024, height: 650});
  await page.evaluate(() => { setFull(true); changeLook({place: 'bottom right'}); });
  await show(['idle', null], ['waiting', 'old'], ['ended', 'old']);
  await control.hover();
  await control.focus();
  await show(['waiting', 'next']);
  await page.keyboard.press('Enter');
  const box = await control.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  assert.match(await page.locator('#assistStatus').innerText(), /Move away from this spot first/);
  assert.equal(await starts(), 0);
  await page.evaluate(() => window.dispatchEvent(new WheelEvent('wheel', {deltaY: 100, ctrlKey: true})));  // Zoom, not a scroll.
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  assert.equal(await starts(), 0, 'zooming does not count as moving away');
  await control.press('Enter');
  assert.equal(await starts(), 1);
  // Scrolling Start under a resting mouse is a choice as well.
  await page.setViewportSize({width: 390, height: 500});
  await page.evaluate(() => setFull(false));
  await show(['idle', null], ['waiting', 'old'], ['ended', 'old'], ['waiting', 'next']);
  await page.evaluate(() => $('assistControl').scrollIntoView({block: 'end'}));  // So there is room to scroll.
  await control.click();
  const from = await page.locator('#cancelRequest').boundingBox(), to = await control.boundingBox();
  await page.mouse.wheel(0, to.y - from.y);
  await page.waitForFunction(y => Math.abs($('assistControl').getBoundingClientRect().y - y) < 5, from.y);
  await sent(page);
  await page.mouse.click(from.x + from.width / 2, from.y + from.height / 2);
  assert.equal(await starts(), 1);
});

// The window gets shorter after the review, so Start lands under a mouse that nobody moved.
test('after a review, only a real move or scroll lets a click on that spot start Assist', async t => {
  const tries = {
    'a wheel turn that moves nothing': async page => { await page.mouse.wheel(0, 100); },
    'a wheel turn before the window changes': async () => {},
    'moving with the button held': async (page, x, y) => {
      await page.mouse.down(); await page.mouse.move(x + 60, y); await page.mouse.move(x, y); await page.mouse.up();
    },
    'letting go of the button somewhere else on Start': async (page, x, y) => {
      await page.mouse.down(); await page.mouse.move(x + 60, y); await page.mouse.up();
    },
    'a small move': async (page, x, y) => { await page.mouse.move(x + 20, y); },
    'a mouse that was never seen': async () => {},
    'a mouse that was outside the window': async () => {},
  };
  for (const [name, act] of Object.entries(tries)) {
    const page = await remote(t);
    const frame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const starts = async () => (await sent(page)).filter(m => m.type === 'assist_start').length;
    const control = page.locator('#assistControl');
    await page.setViewportSize({width: 1366, height: 768});
    await page.evaluate(() => {
      $('live').checked = true;
      $('screen').src = 'data:,test';
      showTools(false);
      setFull(true);
      changeLook({place: 'bottom right', size: 70, position: null});
      [['waiting', 'old'], ['ended', 'old'], ['waiting', 'next']].forEach(([phase, request_id], i) =>
        renderAssist({phase, request_id, version: i + 1, title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'}));
      $('assistControl').focus();
    });
    await frame();
    const review = await control.boundingBox(), x = review.x + 40, y = review.y + review.height - 6;
    if (name === 'a mouse that was outside the window') {
      await page.mouse.move(600, 300);
      await page.evaluate(() => document.documentElement.dispatchEvent(new PointerEvent('pointerleave', {pointerType: 'mouse'})));
    }
    if (name.startsWith('a mouse that was')) await page.keyboard.press('Enter'); else await page.mouse.click(x, y);
    assert.equal(await control.textContent(), 'Start Assist', `${name}: reviewed`);
    if (name === 'a wheel turn before the window changes') await page.mouse.wheel(0, 100);
    await frame();
    await page.setViewportSize({width: 1366, height: 738});
    await frame();
    assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y).id, [x, y]), 'assistControl', `${name}: Start is under the mouse`);
    await act(page, x, y);
    await frame();
    if (name === 'letting go of the button somewhere else on Start') {
      await page.mouse.down();
      await page.mouse.up();
      await page.mouse.click(x + 60, y);
      assert.equal(await starts(), 0, 'the drag endpoint is not a fresh choice either');
    }
    await page.mouse.click(x, y);
    await page.mouse.click(x, y);
    assert.equal(await starts(), 0, name);
    await page.mouse.move(600, 300);
    await page.mouse.click(x, y);
    assert.equal(await starts(), 1, `${name}: a real choice works`);
    await page.close();
  }
});

test('a touch or pen cannot give consent for a parked mouse', async t => {
  for (const action of ['tap review', 'tap elsewhere', 'pen elsewhere']) {
    const page = await remote(t, {hasTouch: true});
    await page.setViewportSize({width: 1366, height: 768});
    await page.evaluate(() => {
      $('live').checked = true;
      $('screen').src = 'data:,test';
      showTools(false);
      setFull(true);
      changeLook({place: 'bottom right', size: 70, position: null});
      renderAssist({phase: 'ended', request_id: 'old', version: 1, title: 'Terraria', message: 'Done'});
    });
    const button = page.locator('#assistControl');
    const old = await button.boundingBox();
    await page.mouse.move(old.x + 85, old.y + old.height / 2);
    await page.evaluate(() => renderAssist({phase: 'waiting', request_id: 'next', version: 2,
      title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'}));
    const review = await button.boundingBox();
    const x = review.x + 40, y = review.y + review.height - 6;
    if (action === 'tap review') {
      await button.tap();
    } else {
      await page.mouse.click(x, y);
      if (action === 'tap elsewhere') await page.touchscreen.tap(650, 250);
      else {
        const pen = await page.context().newCDPSession(page);
        for (const type of ['mousePressed', 'mouseReleased']) {
          await pen.send('Input.dispatchMouseEvent', {type, x: 650, y: 250, button: 'left', clickCount: 1, pointerType: 'pen'});
        }
        await pen.detach();
      }
      await page.setViewportSize({width: 1366, height: 738});
    }
    assert.equal(await button.textContent(), 'Start Assist');
    await page.mouse.down();
    await page.mouse.up();
    assert.equal(await button.evaluate(b => document.activeElement === b), true, action);
    assert.equal((await sent(page)).some(m => m.type === 'assist_start'), false, action);
    await page.mouse.move(600, 300);
    await button.click();
    assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1);
  }
});

async function reviewPointer(t, pointerType) {
  const page = await remote(t, {hasTouch: true, viewport: {width: 1366, height: 768}});
  await page.evaluate(() => {
    $('live').checked = true;
    $('screen').src = 'data:,test';
    showTools(false);
    setFull(true);
    changeLook({place: 'bottom right', size: 70, position: null});
    renderAssist({phase: 'ended', request_id: 'old', version: 1, title: 'Terraria', message: 'Done'});
    renderAssist({phase: 'waiting', request_id: 'next', version: 2,
      title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'});
  });
  const pointer = await page.context().newCDPSession(page);
  const button = page.locator('#assistControl');
  const r = await button.boundingBox();
  const x = Math.floor(r.x + 40), y = Math.floor(r.y + r.height - 6);
  const event = (type, x) => pointer.send('Input.dispatchMouseEvent', {type, x, y, button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType});
  const tap = async x => { await event('mousePressed', x); await event('mouseReleased', x); };
  const resize = async () => {
    assert.equal(await button.textContent(), 'Start Assist');
    await page.setViewportSize({width: 1366, height: 738});
    await page.waitForFunction(([x, y]) => [x, x + 60].every(px => document.elementFromPoint(px, y) === $('assistControl')), [x, y]);
  };
  return {page, pointer, x, y, event, tap, resize};
}

test('a pen or mouse drag during or after Review guards both ends', async t => {
  for (const pointerType of ['pen', 'mouse']) for (const dragReview of [true, false]) {
    const {page, pointer, x, event, tap, resize} = await reviewPointer(t, pointerType);
    const drag = async () => {
      await event('mousePressed', x);
      await event('mouseMoved', x + 60);
      await event('mouseReleased', x + 60);
    };
    if (dragReview) await drag(); else await tap(x);
    await resize();
    if (!dragReview) await drag();
    await tap(x);
    await tap(x + 60);
    await tap(x);
    assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 0);
    if (pointerType === 'mouse') {
      await page.mouse.move(600, 300);
      await tap(x + 120);
    } else {
      // A little movement during a fresh tap elsewhere is still intentional.
      await event('mousePressed', x + 120);
      await event('mouseMoved', x + 122);
      await event('mouseReleased', x + 122);
    }
    assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1);
    await pointer.detach();
    await page.close();
  }
});

test('a finger cannot start Assist at the end of a blocked pen drag', async t => {
  const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, 'pen');
  await tap(x);
  await resize();
  await event('mousePressed', x);
  await event('mouseMoved', x + 60);
  await event('mouseReleased', x + 60);
  await page.touchscreen.tap(x + 60, y);
  assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 0);
  await pointer.detach();
});

test('after pen hover a drag on Start is still not a tap, even if it returns', async t => {
  for (const back of [false, true]) {
    const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, 'pen');
    await tap(x);
    await resize();
    for (const px of [x + 60, x]) {
      await pointer.send('Input.dispatchMouseEvent',
        {type: 'mouseMoved', x: px, y, pointerType: 'pen', button: 'none', buttons: 0});
    }
    await event('mousePressed', x);
    await event('mouseMoved', x + 60);
    if (back) await event('mouseMoved', x);
    await event('mouseReleased', back ? x : x + 60);
    await page.touchscreen.tap(back ? x : x + 60, y);
    assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 0);
    await pointer.detach();
    await page.close();
  }
});

test('overlapping pen and finger presses cannot authorize Start or lose a drag endpoint', async t => {
  for (const order of ['finger up first', 'pen up first', 'finger cancelled', 'finger down first', 'pen cancelled']) {
    const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, 'pen');
    await tap(x);
    await resize();
    for (const px of [x + 60, x]) {
      await pointer.send('Input.dispatchMouseEvent',
        {type: 'mouseMoved', x: px, y, pointerType: 'pen', button: 'none', buttons: 0});
    }
    const touch = type => pointer.send('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchStart' ? [{x: order === 'finger up first' ? x : x + 60, y}] : []
    });
    if (order === 'pen cancelled') await page.evaluate(() => {
      // CDP can cancel a touch but has no pen cancel command.
      $('assistControl').addEventListener('pointerdown', e => {
        window.cancelPen = () => $('assistControl').dispatchEvent(new PointerEvent('pointercancel',
          {pointerId: e.pointerId, pointerType: 'pen', bubbles: true}));
      }, {once: true});
    });
    if (order === 'finger down first') await touch('touchStart');
    await event('mousePressed', x);
    await event('mouseMoved', x + 60);
    if (order !== 'finger down first') await touch('touchStart');
    if (order === 'finger cancelled') await touch('touchCancel');
    if (order === 'finger up first') await touch('touchEnd');
    if (order === 'pen cancelled') await page.evaluate(() => window.cancelPen());
    await event('mouseReleased', x + 60);
    if (order !== 'finger up first' && order !== 'finger cancelled') await touch('touchEnd');
    const starts = async () => (await sent(page)).filter(m => m.type === 'assist_start').length;
    assert.equal(await starts(), 0, order);
    await page.touchscreen.tap(x + 60, y);
    assert.equal(await starts(), 0, order + ' must keep the endpoint guarded');
    await page.touchscreen.tap(x + 120, y);
    assert.equal(await starts(), 1, order + ' must allow a fresh tap elsewhere');
    await pointer.detach();
    await page.close();
  }
});

test('Release all clears gameplay immediately without forgetting a held pen on Start', async t => {
  for (const when of ['before lift', 'after lift', 'pen retap', 'before moving', 'keep moving', 'reset']) {
    const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, 'pen');
    await page.evaluate(() => $('holdMode').click());
    const hover = px => pointer.send('Input.dispatchMouseEvent',
      {type: 'mouseMoved', x: px, y, pointerType: 'pen', button: 'none', buttons: 0});
    await tap(x);
    await resize();
    await page.locator('[data-hold="Right"]').tap();
    assert.equal(await page.locator('#held').textContent(), 'Held: Move Right');
    await hover(x + 60);
    await hover(x);
    await sent(page);
    await event('mousePressed', x);
    if (when !== 'before moving') await event('mouseMoved', x + 60);
    if (when !== 'reset') {
      await page.locator('#releaseHolds').tap();
      assert.deepEqual((await sent(page)).map(m => m.type), ['release_all']);
      assert.equal(await page.locator('#held').textContent(), 'Held: none');
    }
    if (when === 'reset' || when === 'after lift') {
      await page.evaluate(() => sockets[0].reset(inputSeq));
      assert.equal(await page.locator('#held').textContent(), 'Held: none');
    }
    if (when === 'before moving') await event('mouseMoved', x + 60);
    if (when === 'before lift') await page.touchscreen.tap(x + 60, y);
    const end = when === 'keep moving' ? x + 120 : x + 60;
    if (when === 'keep moving') await event('mouseMoved', end);
    await event('mouseReleased', end);
    if (when !== 'pen retap') await page.touchscreen.tap(x + 60, y);
    if (when === 'keep moving') await page.touchscreen.tap(end, y);
    await tap(x);
    assert.deepEqual(await sent(page), [], when);
    await hover(x + 180);
    await hover(x);
    await tap(x);
    assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1, when);
    await pointer.detach();
    await page.close();
  }
});

test('a grip edit and a pen press on Start cannot confirm each other, in either order', async t => {
  for (const id of ['movePad', 'resizePad']) {
    for (const order of ['pen up first', 'grip up first', 'pen down first', 'release all']) {
      const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, 'pen');
      if (order === 'release all') await page.evaluate(() => $('holdMode').click());
      await tap(x);
      await resize();
      const hover = px => pointer.send('Input.dispatchMouseEvent',
        {type: 'mouseMoved', x: px, y, pointerType: 'pen', button: 'none', buttons: 0});
      if (order !== 'pen up first') {
        await hover(x + 60);
        await hover(x);
      }
      const r = await page.locator('#' + id).boundingBox();
      const grip = {x: r.x + r.width / 2, y: r.y + r.height / 2};
      const touch = type => pointer.send('Input.dispatchTouchEvent',
        {type, touchPoints: type === 'touchEnd' ? [] : [grip]});
      await sent(page);
      const penFirst = order === 'pen down first';
      if (penFirst) await event('mousePressed', x);
      await touch('touchStart');
      grip.y -= 14;
      await touch('touchMove');
      assert.equal(await page.evaluate(() => editing?.moved), true);
      if (!penFirst) {
        await event('mousePressed', x);
        await event('mouseMoved', x + 60);
      }
      if (order === 'pen up first') await event('mouseReleased', x + 60);
      await touch('touchEnd');
      if (order === 'release all') {
        await page.locator('#releaseHolds').tap();
        assert.deepEqual((await sent(page)).map(m => m.type), ['release_all']);
      }
      if (order !== 'pen up first') await event('mouseReleased', penFirst ? x : x + 60);
      if (!penFirst) await page.touchscreen.tap(x + 60, y);
      await tap(x);
      assert.deepEqual(await sent(page), [], id + ' ' + order);
      await hover(x + 120);
      await hover(x);
      await tap(x);
      assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1);
      await pointer.detach();
      await page.close();
    }
  }
});

test('a pen can finish a drag after blur without authorizing its new endpoint', async t => {
  const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, 'pen');
  await tap(x);
  await resize();
  await event('mousePressed', x);
  await event('mouseMoved', x + 45);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await event('mouseMoved', x + 100);
  await event('mouseReleased', x + 100);
  await page.touchscreen.tap(x + 100, y);
  assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 0);
  await page.locator('#assistControl').press('Enter');
  assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1);
  await pointer.detach();
});

test('a resumed contact after a tab switch cannot confirm an overlapping Assist press', async t => {
  for (const first of ['stationary', 'touch', 'pen', 'pen lift']) {
    const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, 'pen');
    await tap(x);
    await resize();
    const touch = (type, offset) => pointer.send('Input.dispatchTouchEvent',
      {type, touchPoints: offset == null ? [] : [{x: x + offset, y}]});
    const hover = px => pointer.send('Input.dispatchMouseEvent',
      {type: 'mouseMoved', x: px, y, pointerType: 'pen', button: 'none', buttons: 0});
    await pointer.send('Emulation.setFocusEmulationEnabled', {enabled: false});
    await page.bringToFront();
    await page.evaluate(() => window.addEventListener('blur', e => { window.lostFocus = e.isTrusted; }));
    if (first === 'touch' || first === 'stationary') await touch('touchStart', 60);
    else await event('mousePressed', x);
    const other = await page.context().newPage();
    await other.bringToFront();
    await page.bringToFront();
    assert.equal(await page.evaluate(() => window.lostFocus), true);
    await other.close();
    await sent(page);
    if (first === 'stationary') {
      await tap(x + 60);
      await touch('touchEnd');
    } else if (first === 'touch') {
      await touch('touchMove', 80);
      await hover(x + 110);
      await hover(x);
      await tap(x);
      await touch('touchEnd');
    } else {
      await touch('touchStart', 80);
      if (first === 'pen') await event('mouseMoved', x + 80);
      else await event('mouseReleased', x + 80);
      await touch('touchEnd');
      if (first === 'pen') await event('mouseReleased', x + 80);
    }
    assert.deepEqual(await sent(page), [], first);
    await page.locator('#assistControl').press('Enter');
    assert.deepEqual((await sent(page)).map(m => m.type), ['assist_start']);
    await pointer.detach();
    await page.close();
  }
});

test('a stationary pen or mouse stays down across blur until release or a fresh hover', async t => {
  for (const pointerType of ['pen', 'mouse']) {
    for (const away of [false, true]) {
      const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, pointerType);
      await tap(x);
      await resize();
      await pointer.send('Emulation.setFocusEmulationEnabled', {enabled: false});
      await page.bringToFront();
      await page.evaluate(() => window.addEventListener('blur', e => { window.lostFocus = e.isTrusted; }));
      await event('mousePressed', x);
      const other = await page.context().newPage();
      await other.bringToFront();
      if (away) {
        const remote = await page.context().newCDPSession(other);
        await remote.send('Input.dispatchMouseEvent', {type: 'mouseReleased', pointerType,
          x, y, button: 'left', buttons: 0, clickCount: 1});
        await remote.detach();
      }
      await page.bringToFront();
      assert.equal(await page.evaluate(() => window.lostFocus), true);
      await other.close();
      await sent(page);
      if (away) {
        // The old tab did not see the release. Hover proves the button is up.
        await pointer.send('Input.dispatchMouseEvent', {type: 'mouseMoved', pointerType,
          x: x + 120, y, button: 'none', buttons: 0});
      } else {
        await page.touchscreen.tap(x + 35, y);
        await event('mouseReleased', x);
      }
      assert.deepEqual(await sent(page), [], pointerType);
      await page.touchscreen.tap(x + 35, y);
      assert.deepEqual((await sent(page)).map(m => m.type), ['assist_start'], pointerType);
      await pointer.detach();
      await page.close();
    }
  }
});

test('after a release in another tab the first down goes to the actual button without hover', async t => {
  for (const pointerType of ['pen', 'mouse']) {
    for (const action of ['outside', 'cancel', 'start']) {
      const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, pointerType);
      await tap(x);
      await resize();
      await pointer.send('Emulation.setFocusEmulationEnabled', {enabled: false});
      await page.bringToFront();
      await pointer.send('Input.dispatchMouseEvent', {type: 'mouseMoved', pointerType,
        x: x + 90, y, button: 'none', buttons: 0});
      await event('mousePressed', x);
      const other = await page.context().newPage();
      await other.bringToFront();
      const remote = await page.context().newCDPSession(other);
      await remote.send('Input.dispatchMouseEvent', {type: 'mouseReleased', pointerType,
        x, y, button: 'left', buttons: 0, clickCount: 1});
      await remote.detach();
      await page.bringToFront();
      await other.close();
      await sent(page);
      const control = page.locator(action === 'cancel' ? '#cancelRequest' : '#assistControl');
      const r = await control.boundingBox();
      const at = offset => ({x: Math.floor(r.x + r.width / 2),
        y: Math.floor(r.y + (action === 'outside' ? r.height + offset : r.height / 2))});
      const press = (type, point) => pointer.send('Input.dispatchMouseEvent', {type, ...point, pointerType,
        button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1});
      await press('mousePressed', at(3));
      if (action === 'outside') await press('mouseMoved', at(-3));
      await press('mouseReleased', at(-3));
      const expected = action === 'outside' ? [] : [action === 'cancel' ? 'assist_stop' : 'assist_start'];
      assert.deepEqual((await sent(page)).map(m => m.type), expected, pointerType + ' ' + action);
      await pointer.detach();
      await page.close();
    }
  }
});

test('a held pen cannot authorize a new request across replacement or completion', async t => {
  for (const ended of [false, true]) {
    const {page, pointer, x, event, tap, resize} = await reviewPointer(t, 'pen');
    await tap(x);
    await resize();
    await event('mousePressed', x);
    await page.evaluate(ended => {
      if (ended) renderAssist({phase: 'ended', request_id: 'next', version: 3, title: 'Game', message: 'Done'});
      renderAssist({phase: 'waiting', request_id: 'new', version: 4, title: 'Game', message: 'Replacement'});
    }, ended);
    const button = page.locator('#assistControl');
    await sent(page);
    await button.tap();
    const r = await button.boundingBox();
    const point = {x: r.x + r.width / 2, y: r.y + r.height / 2};
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
    const pen = type => pointer.send('Input.dispatchMouseEvent', {type, ...point, pointerType: 'pen',
      button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1});
    await pen('mouseMoved');
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    await pen('mouseReleased');
    assert.deepEqual(await sent(page), []);
    assert.equal(await button.textContent(), 'Review request');
    await button.press('Enter');
    await button.press('Enter');
    assert.deepEqual((await sent(page)).map(m => [m.type, m.request_id]), [['assist_start', 'new']]);
    await pointer.detach();
    await page.close();
  }
});

test('a touch on Start cannot cancel the replacement that moves under it', async t => {
  const {page, pointer, x, y, tap, resize} = await reviewPointer(t, 'pen');
  await tap(x);
  await resize();
  await sent(page);
  await pointer.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x, y}]});
  await page.evaluate(() => renderAssist({phase: 'waiting', request_id: 'replacement', version: 3,
    title: 'Game', message: 'Replacement'}));
  await pointer.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
  assert.deepEqual(await sent(page), []);
  await page.locator('#cancelRequest').tap();
  assert.deepEqual((await sent(page)).map(m => [m.type, m.request_id]), [['assist_stop', 'replacement']]);
  await pointer.detach();
});

test('a deliberate Cancel survives overlapping contact on Start', async t => {
  const {page, pointer, x, event, tap, resize} = await reviewPointer(t, 'pen');
  await tap(x);
  await resize();
  const r = await page.locator('#cancelRequest').boundingBox();
  await sent(page);
  await pointer.send('Input.dispatchTouchEvent', {type: 'touchStart',
    touchPoints: [{x: r.x + r.width / 2, y: r.y + r.height / 2}]});
  await event('mousePressed', x);
  await event('mouseReleased', x);
  await pointer.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
  assert.deepEqual((await sent(page)).map(m => m.type), ['assist_stop']);
  await pointer.detach();
});

test('lifting a finger first cannot swallow Cancel or Stop from a pen or mouse', async t => {
  for (const pointerType of ['pen', 'mouse']) {
    const {page, pointer, x, y, tap, resize} = await reviewPointer(t, pointerType);
    await tap(x);
    await resize();
    for (const phase of ['waiting', 'active']) {
      if (phase === 'active') await page.evaluate(() => renderAssist({
        phase: 'active', version: 3, request_id: 'next', title: 'Game', message: 'Assist'
      }));
      const r = await page.locator(phase === 'waiting' ? '#cancelRequest' : '#assistControl').boundingBox();
      const target = {x: r.x + r.width / 2, y: r.y + r.height / 2};
      const press = (type, point) => pointer.send('Input.dispatchMouseEvent',
        {type, ...point, pointerType, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1});
      await sent(page);
      await pointer.send('Input.dispatchTouchEvent', {type: 'touchStart',
        touchPoints: [phase === 'waiting' ? {x, y} : {x: 10, y: 10}]});
      await press('mousePressed', target);
      await pointer.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      assert.deepEqual(await sent(page), []);
      await press('mouseReleased', target);
      assert.deepEqual((await sent(page)).map(m => m.type), ['assist_stop'], pointerType + ' ' + phase);
      await press('mousePressed', target);
      await press('mouseReleased', {x: 10, y: 10});
      assert.deepEqual(await sent(page), [], 'releasing outside the button');
      await press('mousePressed', target);
      await press('mouseReleased', target);
      assert.deepEqual((await sent(page)).map(m => m.type), ['assist_stop'], 'native click never repeats Stop');
    }
    await pointer.detach();
    await page.close();
  }
});

test('the primary mouse release decides safety actions even with a second button down', async t => {
  const {page, pointer, x, tap, resize} = await reviewPointer(t, 'pen');
  await page.evaluate(() => $('holdMode').click());
  await tap(x);
  await resize();
  await sent(page);
  for (const id of ['releaseHolds', 'cancelRequest', 'assistControl']) {
    if (id === 'assistControl') await page.evaluate(() => renderAssist({
      phase: 'active', version: 3, request_id: 'next', title: 'Game', message: 'Assist'
    }));
    const r = await page.locator('#' + id).boundingBox();
    const inside = () => page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
    for (const button of ['right', 'middle']) {
      for (const primaryInside of [true, false]) {
        await inside();
        await page.mouse.down();
        await page.mouse.down({button});
        if (!primaryInside) await page.mouse.move(20, 20);
        await page.mouse.up();
        const expected = id === 'releaseHolds' ? 'release_all' : 'assist_stop';
        assert.deepEqual((await sent(page)).map(m => m.type), primaryInside ? [expected] : [], id);
        if (primaryInside) await page.mouse.move(20, 20);
        else await inside();
        await page.mouse.up({button});
        assert.deepEqual(await sent(page), [], 'secondary release cannot confirm ' + id);
      }
    }
  }
  await pointer.detach();
});

test('lifting a finger before a pen or mouse cannot leave a held direction stuck', async t => {
  const {page, pointer, x, y, tap, resize} = await reviewPointer(t, 'pen');
  await page.evaluate(() => $('holdMode').click());
  await tap(x);
  await resize();
  for (const pointerType of ['pen', 'mouse']) {
    await page.locator('[data-hold="Right"]').tap();
    assert.equal(await page.locator('#held').textContent(), 'Held: Move Right');
    const r = await page.locator('#releaseHolds').boundingBox();
    const press = type => pointer.send('Input.dispatchMouseEvent', {type, x: r.x + r.width / 2,
      y: r.y + r.height / 2, pointerType, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1});
    await sent(page);
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x, y}]});
    await press('mousePressed');
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    await press('mouseReleased');
    assert.deepEqual((await sent(page)).map(m => m.type), ['release_all']);
    assert.equal(await page.locator('#held').textContent(), 'Held: none');
  }
  await pointer.detach();
});

test('touch capture cannot confirm a release outside Start, Cancel or Stop', async t => {
  const {page, pointer, x, tap, resize} = await reviewPointer(t, 'pen');
  await tap(x);
  await resize();
  await sent(page);
  for (const action of ['Start', 'Cancel', 'Stop']) {
    if (action === 'Stop') await page.evaluate(() => renderAssist({
      phase: 'active', version: 3, request_id: 'next', title: 'Game', message: 'Assist'
    }));
    const control = page.locator(action === 'Cancel' ? '#cancelRequest' : '#assistControl');
    const r = await control.boundingBox();
    const at = offset => ({x: Math.floor(r.x + r.width) + offset, y: Math.floor(r.y + r.height / 2)});
    assert.equal(await control.evaluate((el, p) => el.contains(document.elementFromPoint(p.x, p.y)), at(-3)), true);
    assert.equal(await control.evaluate((el, p) => el.contains(document.elementFromPoint(p.x, p.y)), at(4)), false);
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [at(-3)]});
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [at(4)]});
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    assert.deepEqual(await sent(page), [], action);
    await control.tap();
    assert.deepEqual((await sent(page)).map(m => m.type), [action === 'Start' ? 'assist_start' : 'assist_stop']);
  }
  await pointer.detach();
});

test('a blocked pen contact cannot erase an earlier protected endpoint', async t => {
  for (const target of ['assistControl', 'movePad', 'resizePad']) {
    const {page, pointer, x, y, event, tap, resize} = await reviewPointer(t, 'pen');
    await tap(x);
    await resize();
    await sent(page);
    await event('mousePressed', x);
    await event('mouseMoved', x + 60);
    await event('mouseReleased', x + 60);
    const r = await page.locator('#' + target).boundingBox();
    const point = target === 'assistControl' ? {x, y} : {x: r.x + r.width / 2, y: r.y + r.height / 2};
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
    await tap(x);
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    await page.touchscreen.tap(x + 60, y);
    assert.deepEqual(await sent(page), [], target);
    await page.touchscreen.tap(x + 120, y);
    assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1, target);
    await pointer.detach();
    await page.close();
  }
});

test('Cancel survives Release all and server resets but not replacement or cancellation', async t => {
  for (const action of ['release', 'reset', 'replace', 'cancel']) {
    const {page, pointer, x, tap, resize} = await reviewPointer(t, 'pen');
    await page.evaluate(() => $('holdMode').click());
    await tap(x);
    await resize();
    const center = async selector => {
      const r = await page.locator(selector).boundingBox();
      return {x: r.x + r.width / 2, y: r.y + r.height / 2};
    };
    await sent(page);
    await pointer.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [await center('#cancelRequest')]});
    if (action === 'release') {
      const point = await center('#releaseHolds');
      for (const type of ['mousePressed', 'mouseReleased']) {
        await pointer.send('Input.dispatchMouseEvent', {type, ...point, button: 'left',
          buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, pointerType: 'pen'});
      }
      assert.deepEqual((await sent(page)).map(m => m.type), ['release_all']);
    }
    if (action === 'reset') await page.evaluate(() => sockets[0].reset(inputSeq));
    if (action === 'replace') await page.evaluate(() => renderAssist({phase: 'waiting', request_id: 'new',
      version: 3, title: 'Game', message: 'New request'}));
    await pointer.send('Input.dispatchTouchEvent', {
      type: action === 'cancel' ? 'touchCancel' : 'touchEnd', touchPoints: []
    });
    const expected = ['release', 'reset'].includes(action) ? [['assist_stop', 'next']] : [];
    assert.deepEqual((await sent(page)).map(m => [m.type, m.request_id]), expected, action);
    await pointer.detach();
    await page.close();
  }
});

test('pen hover permits a fresh tap without authorizing a parked mouse or finger', async t => {
  const {page, pointer, x, y, tap, resize} = await reviewPointer(t, 'pen');
  const hover = px => pointer.send('Input.dispatchMouseEvent',
    {type: 'mouseMoved', x: px, y, pointerType: 'pen', button: 'none', buttons: 0});
  const starts = async () => (await sent(page)).filter(m => m.type === 'assist_start').length;
  await page.mouse.move(x, y);
  await tap(x);
  await resize();
  await hover(x + 24);
  await hover(x);
  await tap(x);
  assert.equal(await starts(), 0, 'small pen movements are still guarded');
  await hover(x + 60);
  await hover(x);
  await page.mouse.down();
  await page.mouse.up();
  await page.touchscreen.tap(x, y);
  assert.equal(await starts(), 0, 'hover alone, the resting mouse and a finger at the old spot cannot start');
  await tap(x);
  assert.equal(await starts(), 1, 'the pen can return to the original spot and tap Start');
  await pointer.detach();
});

test('a wheel turn at the edge cannot cancel a real scroll the other way', async t => {
  const page = await remote(t, {viewport: {width: 390, height: 1250}});
  await page.evaluate(() => {
    $('live').checked = true;
    $('screen').src = 'data:,test';
    showTools(false);
    renderAssist({phase: 'ended', request_id: 'old', version: 1, title: 'Terraria', message: 'Done'});
    renderAssist({phase: 'waiting', request_id: 'next', version: 2,
      title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'});
  });
  const button = page.locator('#assistControl');
  // The fonts on Linux can put Review below the fold. Keep the page at its
  // top edge with room to click Review and then scroll a button's height.
  const first = await button.boundingBox();
  await page.setViewportSize({width: 390, height: Math.ceil(first.y + first.height + 12)});
  const r = await button.boundingBox(), x = r.x + 40, y = r.y + r.height / 2;
  await page.mouse.click(x, y);
  assert.equal(await button.textContent(), 'Start Assist');
  await page.mouse.wheel(0, -100);
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.mouse.wheel(0, (await button.boundingBox()).y - r.y);
  await page.waitForFunction(([x, y]) => document.elementFromPoint(x, y) === $('assistControl'), [x, y], {timeout: 3000});
  await page.mouse.click(x, y);
  assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1);
});

// Leave the mouse where Review was, with room to scroll Start underneath it.
async function reviewNearBottom(t, keyboard = false) {
  const page = await remote(t, {viewport: {width: 390, height: 500}});
  await page.evaluate(() => {
    $('live').checked = true;
    $('screen').src = 'data:,test';
    showTools(false);
    renderAssist({phase: 'ended', request_id: 'old', version: 1, title: 'Terraria', message: 'Done'});
    renderAssist({phase: 'waiting', request_id: 'next', version: 2,
      title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'});
    $('assistControl').scrollIntoView({block: 'end'});
  });
  const button = page.locator('#assistControl');
  const r = await button.boundingBox(), x = r.x + 40, y = r.y + 24;
  if (keyboard) await button.press('Enter');
  else await page.mouse.click(x, y);
  assert.equal(await button.textContent(), 'Start Assist');
  await page.evaluate(() => {
    const top = scrollY;
    // Ignore a late scrollend from scrollIntoView during setup.
    window.doneScrolling = new Promise(resolve => {
      function settled() {
        if (scrollY <= top + 24) return;
        document.removeEventListener('scrollend', settled);
        resolve(true);
      }
      document.addEventListener('scrollend', settled);
    });
  });
  return {page, button, x, y};
}

test('a held click, unrelated scrolling or an unseen mouse cannot authorize Start', async t => {
  for (const action of ['held', 'horizontal', 'unseen', 'one pixel', 'Shift+wheel']) {
    const {page, button, x, y} = await reviewNearBottom(t, action === 'unseen');
    if (action === 'unseen') await page.mouse.wheel(0, 60);
    else {
      if (action === 'horizontal') await page.mouse.wheel(60, 0);
      await page.keyboard.press('ArrowDown');
      if (action === 'Shift+wheel') {
        // Chrome reports a vertical delta while scrolling horizontally. Only the key moves this page.
        await page.keyboard.down('Shift');
        await page.mouse.wheel(0, 100);
        await page.keyboard.up('Shift');
      }
    }
    await page.waitForFunction(() => doneScrolling, null, {timeout: 3000});
    assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y).id, [x, y]), 'assistControl', action);
    if (action === 'held') await page.mouse.down();
    if (action === 'held' || action === 'one pixel') {
      const before = await page.evaluate(() => scrollY);
      await page.mouse.wheel(0, 1);
      await page.waitForFunction(y => scrollY > y, before, {timeout: 3000});
    }
    if (action === 'held') await page.mouse.up();
    await page.mouse.click(x, y);
    assert.equal((await sent(page)).some(m => m.type === 'assist_start'), false, action);
    await button.press('Enter');
    assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1);
    await page.close();
  }
});

test('releasing Start over Cancel leaves the next deliberate wheel scroll usable', async t => {
  const {page, x, y} = await reviewNearBottom(t);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => doneScrolling, null, {timeout: 3000});
  const hit = y => page.evaluate(([x, y]) => document.elementFromPoint(x, y).id, [x, y]);
  assert.equal(await hit(y), 'assistControl');
  assert.equal(await hit(y - 40), 'cancelRequest');
  await page.mouse.down();
  await page.mouse.move(x, y - 40);
  await page.mouse.up();
  assert.deepEqual(await sent(page), [], 'dragging off Start neither starts nor cancels');
  await page.mouse.wheel(0, 40);
  await page.waitForFunction(([x, y]) => document.elementFromPoint(x, y) === $('assistControl'), [x, y - 40], {timeout: 3000});
  await page.mouse.down();
  await page.mouse.up();
  assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1);
});

test('a deliberate touch can start after keyboard review or a touch scroll', async t => {
  for (const keyboard of [true, false]) {
    const page = await remote(t, {hasTouch: true});
    await page.setViewportSize({width: 390, height: 500});
    await page.evaluate(() => {
      $('live').checked = true;
      $('screen').src = 'data:,test';
      showTools(false);
      for (const [phase, id, version] of [['ended', 'old', 1], ['waiting', 'next', 2]]) {
        renderAssist({phase, request_id: id, version, title: 'Terraria', message: 'Review this request.'});
      }
      $('assistControl').scrollIntoView({block: 'end'});
    });
    const button = page.locator('#assistControl');
    if (keyboard) await button.press('Enter');
    else {
      const r = await button.boundingBox();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      await page.touchscreen.tap(x, y);
      const touch = await page.context().newCDPSession(page);
      const before = await page.evaluate(() => scrollY);
      // The buttons consume gestures. Start on the scrollable strip above Cancel.
      const top = (await page.locator('#cancelRequest').boundingBox()).y - 45;
      for (let i = 0; i <= 8; i++) {
        await touch.send('Input.dispatchTouchEvent', {type: i ? 'touchMove' : 'touchStart',
          touchPoints: [{x, y: top - 10 * i}]});
      }
      await page.waitForFunction(y => scrollY > y + 24, before, {timeout: 3000});
      await touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      await touch.detach();
      const start = await button.boundingBox();
      assert.ok(Math.abs(start.y + start.height / 2 - y) <= 24, 'Start is near the original tap');
    }
    assert.equal((await sent(page)).some(m => m.type === 'assist_start'), false);
    await button.tap();
    assert.equal((await sent(page)).filter(m => m.type === 'assist_start').length, 1);
  }
});

test('after a review, moving or resizing the controller keeps Cancel in its box', async t => {
  const page = await remote(t);
  let version = 1;
  for (const [width, height] of [[800, 400], [1024, 600], [1366, 768]]) for (const place of places) for (const look of [{size: 200}, {position: {x: .55, y: .5}}]) {
    await page.setViewportSize({width, height});
    assert.ok(await page.evaluate(([place, look, version]) => {
      showTools(false);
      setFull(true);
      changeLook({place, size: 70, position: null});
      const show = (phase, request_id, i) => renderAssist({phase, request_id, version: version + i, title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'});
      show('waiting', 'old', 0); show('ended', 'old', 1); show('waiting', 'next', 2);
      $('assistControl').click();
      if ($('assistControl').textContent !== 'Start Assist' || !$('cancelRequest').nextElementSibling) return false;  // Reviewed, so Start is last.
      changeLook(look);
      const box = $('assistBox').getBoundingClientRect();
      return ['cancelRequest', 'assistControl'].every(id => {
        const r = $(id).getBoundingClientRect();
        return r.width && r.left >= box.left && r.right <= box.right;
      });
    }, [place, look, version]), `${width}x${height}, ${place}, ${JSON.stringify(look)}`);
    version += 3;
    await page.evaluate(version => renderAssist({phase: 'idle', request_id: null, version, title: '', message: ''}), version++);
  }
});

test('after a review, resizing or full screen keeps Cancel in its box and off the controller', async t => {
  const page = await remote(t);
  let version = 1;
  for (const place of places) for (const [width, height, full] of [[1366, 768, true], [1000, 768, false], [600, 768, false], [390, 844, true]]) {
    const name = `${place}, ${width}x${height}, ${full ? 'full screen' : 'page'}`;
    await page.setViewportSize({width: 1366, height: 768});
    await page.evaluate(([place, version]) => {
      showTools(false);
      setFull(false);
      changeLook({place});
      const show = (phase, request_id, i) => renderAssist({phase, request_id, version: version + i, title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'});
      show('waiting', 'old', 0); show('ended', 'old', 1); show('waiting', 'next', 2);
    }, [place, version]);
    version += 3;
    assert.equal(await page.locator('#assistControl').textContent(), 'Review request', name);
    await page.locator('#assistControl').click();
    assert.equal(await page.locator('#cancelRequest + #assistControl').textContent(), 'Start Assist', name);
    await page.setViewportSize({width, height});
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));  // The page hears of the new size.
    if (full) await page.evaluate(() => setFull(true));
    assert.ok(await page.evaluate(() => {
      const box = $('assistBox').getBoundingClientRect();
      return ['cancelRequest', 'assistControl'].every(id => {
        const r = $(id).getBoundingClientRect();
        return r.width && r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom;
      }) && document.documentElement.scrollWidth <= document.documentElement.clientWidth;
    }), name);
    if (full) assert.ok(await apart(page, '#overlay', '#assistBox'), name);
    await page.evaluate(version => renderAssist({phase: 'idle', request_id: null, version, title: '', message: ''}), version++);
  }
});

test('a request that came while the connection was lost is reviewed first, and the same one is not', async t => {
  const page = await remote(t);
  const control = page.locator('#assistControl');
  const show = id => page.evaluate(id => sockets.at(-1).onmessage({data: JSON.stringify({type: 'assist',
    view: {phase: 'waiting', request_id: id, title: 'Terraria', message: '', version: 1}})}), id);
  const reconnect = async () => {
    const count = await page.evaluate(() => sockets.length);
    await page.evaluate(() => sockets.at(-1).close());
    await page.waitForFunction(count => sockets.length > count, count);
  };
  await show('one');
  await reconnect();
  await show('one');
  assert.equal(await control.textContent(), 'Start Assist');
  await reconnect();
  await show('two');
  assert.equal(await control.textContent(), 'Review request');
  await reconnect();
  await show('two');
  assert.equal(await control.textContent(), 'Review request', 'a lost connection is not a review');
  // Focus stays on Cancel, and the page does not jump.
  await page.evaluate(() => { $('cancelRequest').focus({preventScroll: true}); scrollTo(0, 0); });
  await reconnect();
  await show('three');
  assert.deepEqual(await page.evaluate(() => [document.activeElement.id, scrollY]), ['cancelRequest', 0]);
  const state = await page.evaluate(() => {  // The message changes when the connection goes. A review then still works.
    sockets.at(-1).close();
    $('assistControl').click();
    return [$('assistControl').textContent, $('assistStatus').innerText];
  });
  assert.deepEqual(state, ['Start Assist', 'Disconnected. Check the remote before continuing.']);
});

test('an active drag cannot leave a phantom fixed direction', async t => {
  const page = await remote(t);
  await page.locator('[data-layout="left"]').click();
  await page.locator('#holdMode').check();
  await page.locator('[data-hold="Right"]').focus();
  await page.locator('[data-stick="left"]').hover({position:{x:10,y:60}});
  await page.mouse.down();
  await page.keyboard.press('Enter');
  await page.mouse.up();
  assert.deepEqual((await sent(page)).map(c => c.phase), ['start','end']);
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
});

test('Stop stays reachable beside progress while scrolling to manual controls', async t => {
  const page = await remote(t);
  await requestAssist(page);
  for (const width of [1440, 360]) {
    await page.setViewportSize({width, height: 640});
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const stop = page.getByRole('button', {name:'Stop and take over'});
    assert.ok(await stop.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight && r.width >= 44 && r.height >= 44 &&
        document.elementFromPoint(r.x + r.width/2, r.y + r.height/2) === el &&
        document.documentElement.scrollWidth <= innerWidth;
    }));
  }
});

test('Live view updates smoothly, one request at a time, without blinking', async t => {
  const page = await remote(t);
  const result = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 960; canvas.height = 540;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg'));
    const original = window.fetch, screen = document.querySelector('#screen');
    let open = 0, most = 0, shown = 0, blinks = 0, watching = true, served = 0;
    const asked = [];
    window.fetch = async (url, options) => {
      if (!url.startsWith('/api/screen.jpg')) return original(url, options);
      most = Math.max(most, ++open);
      asked.push(new URL(url, location).searchParams.get('after'));
      await new Promise(resolve => setTimeout(resolve, 10));
      open--;
      return new Response(blob, {headers: {'X-Frame-Time': String(++served)}});
    };
    screen.addEventListener('load', () => shown++);
    const watch = () => {
      if (shown && !screen.complete) blinks++;
      if (watching) requestAnimationFrame(watch);
    };
    watch();
    document.querySelector('#live').click();
    await new Promise(resolve => setTimeout(resolve, 2000));
    watching = false;
    return {most, shown, blinks, asked: asked.slice(0, 3)};
  });
  assert.equal(result.most, 1);
  assert.equal(result.blinks, 0);
  assert.deepEqual(result.asked, ['', '1', '2']);
  // The server paces this at the PS5's rate. Leave room for a busy test machine.
  assert.ok(result.shown >= 40, `${result.shown} pictures in 2 s`);
});

// A stand-in decoder. Tests send samples and choose when it fails.
async function videoPage(t, options) {
  const page = await remote(t, options);
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 36;
    canvas.getContext('2d').fillRect(0, 0, 64, 36);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg'));
    const original = window.fetch;
    window.photos = 0;
    window.fetch = async (url, options) => {
      if (!url.startsWith('/api/screen.jpg')) return original(url, options);
      photos++;
      await new Promise(resolve => setTimeout(resolve, 20));
      return new Response(blob, {headers: {'X-Frame-Time': String(photos)}});
    };
    window.configs = [];
    window.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init); } };
    window.VideoDecoder = class {
      static isConfigSupported = async () => ({supported: true});
      state = 'unconfigured'; decodeQueueSize = 0;
      constructor(init) { Object.assign(this, init); window.decoder = this; }
      configure(config) { configs.push(config); this.state = 'configured'; }
      decode(chunk) { this.output(new VideoFrame(canvas, {timestamp: chunk.timestamp})); }
      close() { this.state = 'closed'; }
    };
    window.sample = key => videos.at(-1).onmessage?.(
      {data: new Uint8Array([+key, 0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0]).buffer});
    window.playing = () => { window.feeding = setInterval(sample, 20, true); };
  });
  await page.locator('#live').check();
  await page.locator('#screen').waitFor({state: 'visible'});  // Photos fill in until video starts.
  await page.evaluate(() => { sample(false); });
  assert.equal(await page.locator('#video').isVisible(), false);
  await page.evaluate(() => playing());
  await page.locator('#video').waitFor({state: 'visible'});
  return page;
}

test('a second finger cannot press Cross during a move or resize', async t => {
  const page = await videoPage(t, {hasTouch: true, isMobile: true, deviceScaleFactor: 2,
    viewport: {width: 390, height: 844}});
  await page.evaluate(() => { showTools(false); setFull(true); });
  await sent(page);
  const touch = await page.context().newCDPSession(page);
  const send = (type, ...touchPoints) => touch.send('Input.dispatchTouchEvent', {type, touchPoints});
  const cross = page.locator('#overlay [data-b="CROSS"]');
  for (const id of ['movePad', 'resizePad']) {
    const r = await page.locator('#' + id).boundingBox();
    const grip = {id: 1, x: r.x + r.width / 2, y: r.y + r.height / 2};
    await send('touchStart', grip);
    grip.y -= 16;
    await send('touchMove', grip);
    assert.equal(await page.evaluate(() => editing?.moved), true);
    const b = await cross.boundingBox();
    await send('touchStart', grip, {id: 2, x: b.x + b.width / 2, y: b.y + b.height / 2});
    await send('touchEnd');
    assert.deepEqual(await sent(page), [], id);
    await cross.tap();
    assert.deepEqual((await sent(page)).map(m => m.action), ['press', 'release']);
  }
  await touch.detach();
});

test('Stop and Release all stay usable during edits, but Start stays blocked', async t => {
  const page = await videoPage(t, {hasTouch: true, isMobile: true, deviceScaleFactor: 2,
    viewport: {width: 390, height: 844}});
  await page.evaluate(() => { showTools(false); setFull(true); $('holdMode').click(); });
  const touch = await page.context().newCDPSession(page);
  const send = (type, ...touchPoints) => touch.send('Input.dispatchTouchEvent', {type, touchPoints});
  const point = async (selector, id) => {
    const r = await page.locator(selector).boundingBox();
    return {id, x: r.x + r.width / 2, y: r.y + r.height / 2};
  };
  for (const [version, phase] of ['idle', 'waiting', 'active'].entries()) {
    if (version) await page.evaluate(({phase, version}) => {
      renderAssist({phase, version, request_id: 'a', title: 'Game', message: 'Assist'});
    }, {phase, version});
    const selector = version ? '#assistControl' : '#releaseHolds';
    const expected = version === 0 ? ['release_all'] : version === 1 ? [] : ['assist_stop'];
    for (const id of ['#movePad', '#resizePad']) {
      const grip = await point(id, 1);
      await send('touchStart', grip);
      await sent(page);
      const target = await point(selector, 2);
      await page.mouse.click(target.x, target.y);
      assert.deepEqual((await sent(page)).map(m => m.type), expected, 'mouse ' + phase);
      await page.locator(selector).focus();
      for (const key of ['Enter', 'Space']) {
        await page.keyboard.press(key);
        assert.deepEqual((await sent(page)).map(m => m.type), expected, key + ' ' + phase);
      }
      await send('touchStart', grip, target);
      await send('touchEnd', target);
      assert.equal(await page.evaluate(() => !!editing), true);
      assert.deepEqual((await sent(page)).map(m => m.type), expected, 'second finger ' + phase);
      await send('touchEnd');
      assert.deepEqual(await sent(page), []);
    }
  }
  await touch.detach();
});

test('a quick menu tap works immediately after a touch move or resize', async t => {
  const page = await videoPage(t, {hasTouch: true, isMobile: true, deviceScaleFactor: 2,
    viewport: {width: 390, height: 844}});
  const touch = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    showTools(false);
    setFull(true);
    changeLook({place: 'bottom right', size: 85, position: null});
  });
  await sent(page);
  const menu = page.locator('#padMenu');
  const pad = page.locator('#overlay');
  for (const id of ['movePad', 'resizePad']) {
    const before = await pad.boundingBox();
    const r = await page.locator('#' + id).boundingBox();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    await touch.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x, y}]});
    await touch.send('Input.dispatchTouchEvent', {type: 'touchMove',
      touchPoints: [id === 'movePad' ? {x: x - 45, y: y - 80} : {x, y: y + 26}]});
    await touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    await menu.tap();
    assert.equal(await menu.getAttribute('aria-expanded'), 'true', id);
    await page.locator('#quickClose').tap();
    const after = await pad.boundingBox();
    assert.ok(id === 'movePad' ? after.y < before.y : after.width < before.width, id);
    assert.deepEqual(await sent(page), [], 'no gameplay while editing or opening the menu');
  }
  await touch.detach();
});

test('Live view plays the original video and stops asking for photos', async t => {
  const page = await videoPage(t);
  assert.equal(await page.locator('#screen').isVisible(), false);
  assert.equal(await page.locator('#screenmsg').isVisible(), false);
  assert.equal(await page.evaluate(() => pictureShown()), true);
  const before = await page.evaluate(() => photos);
  await page.waitForTimeout(2500);  // Past the photo's own expiry.
  assert.equal(await page.evaluate(() => photos), before);
  assert.equal(await page.locator('#video').isVisible(), true);
  assert.deepEqual(await page.evaluate(() => configs),
    [{codec: 'avc1.640028', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true}]);
});

for (const reason of ['decoder error', 'silence', 'closed socket', 'slow decoder']) {
  const returns = reason !== 'closed socket';
  test('Live view falls back to photos after ' + reason + (returns ? ', then returns to video' : ''), async t => {
    const page = await videoPage(t);
    await page.evaluate(reason => {
      clearInterval(feeding);
      if (reason === 'slow decoder') { decoder.decodeQueueSize = 61; sample(true); }
      if (reason === 'decoder error') decoder.error(new Error('broken'));
      if (reason === 'closed socket') videos[0].close();
    }, reason);
    await page.locator('#screen').waitFor({state: 'visible', timeout: 4000});
    assert.equal(await page.locator('#video').isVisible(), false);
    assert.equal(await page.locator('#live').isChecked(), true);
    assert.deepEqual(await page.evaluate(() => [decoder.state, videos[0].readyState]), ['closed', returns ? 1 : 3]);
    if (!returns) return;
    await page.waitForTimeout(500);
    await page.evaluate(() => { sample(false); });  // Not a place to start.
    assert.equal(await page.locator('#screen').isVisible(), true);
    await page.evaluate(() => playing());
    await page.locator('#video').waitFor({state: 'visible'});
    assert.equal(await page.locator('#screen').isVisible(), false);
    assert.equal(await page.evaluate(() => videos.length), 1);
  });
}

test('Live view stays on photos when the decoder keeps failing', async t => {
  const page = await videoPage(t);
  for (let i = 0; i < 3; i++) {
    await page.locator('#video').waitFor({state: 'visible'});
    await page.evaluate(() => { decoder.error(new Error('broken')); });
  }
  await page.locator('#screen').waitFor({state: 'visible'});
  await page.waitForTimeout(300);  // Key pictures are still coming.
  assert.equal(await page.locator('#video').isVisible(), false);
  assert.equal(await page.evaluate(() => videos[0].readyState), 3);
});

test('Disconnect clears the original video and ignores late pictures', async t => {
  const page = await videoPage(t);
  await page.locator('[data-act="disconnect"]').click();
  await page.locator('#screenmsg').waitFor({state: 'visible'});
  const photos = await page.evaluate(() => {
    decoder.decode({timestamp: 0});
    return window.photos;
  });
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#video').isVisible(), false);
  assert.equal(await page.evaluate(() => pictureShown()), false);
  assert.equal(await page.evaluate(() => window.photos), photos);
  assert.equal(await page.evaluate(() => decoder.state), 'closed');
});

for (const side of ['left', 'right']) {
  test(side + ' layout keeps both sticks and every button beside the picture', async t => {
    const page = await remote(t);
    await page.setViewportSize({width: 1540, height: 788});  // Chrome on a 1920x1080 laptop at 125%.
    await page.locator('#platformer').check();
    const names = await page.locator('#overlay [data-b]').evaluateAll(els => els.map(el => el.dataset.b).sort());
    await page.locator('[data-layout="' + side + '"]').click();
    const shown = await page.locator('[data-b]:visible').evaluateAll(els => els.map(el => el.dataset.b).sort());
    assert.deepEqual(shown, names);
    await page.locator('#holdMode').check();
    await page.evaluate(() => scrollTo(0, 0));
    for (const control of await page.locator('[data-b]:visible, #jump, [data-stick], [data-hold], #live, #releaseHolds').all()) {
      const box = await control.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 788, await control.evaluate(el => el.outerHTML));
    }
    for (const which of ['left', 'right']) {
      const stick = page.locator('#compact [data-stick="' + which + '"]');
      await stick.hover({position: {x: 95, y: 60}});
      await page.mouse.down();
      await page.mouse.up();
      const frames = await sent(page);
      assert.ok(frames[0].stick === which && frames[0].phase === 'start' && frames[0].x > 0);
      assert.equal(frames.at(-1).phase, 'end');
    }
    await page.locator('[data-layout="standard"]').click();
    assert.equal(await page.locator('#overlay [data-stick]:visible').count(), 2);
  });
}

async function fullPage(t) {
  const page = await videoPage(t);
  await page.locator('[data-layout="right"]').click();
  await page.setViewportSize({width: 1366, height: 768});
  // Stands in for the browser's own screen, so the tests do not depend on a real display.
  await page.evaluate(() => {
    let element = null;
    const change = to => { element = to; document.dispatchEvent(new Event('fullscreenchange')); };
    window.keysLocked = [];
    Object.defineProperty(document, 'fullscreenElement', {get: () => element});
    Element.prototype.requestFullscreen = async function () { change(this); };
    document.exitFullscreen = async () => change(null);
    Object.defineProperty(navigator, 'keyboard', {value: {}});  // Chrome gives it to secure pages only.
    navigator.keyboard.lock = async keys => { keysLocked.push(...keys); };
    navigator.keyboard.unlock = () => { keysLocked.length = 0; };
  });
  const full = () => page.evaluate(() => [Boolean(document.fullscreenElement), isFull()]);
  // Drag a stick from its middle and let go. (0, -1) is the top.
  const push = async (which, x, y) => {
    const box = await page.locator(`#overlay [data-stick="${which}"]`).boundingBox();
    const middle = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(...middle);
    await page.mouse.down();
    await page.mouse.move(middle[0] + box.width / 2 * x, middle[1] + box.height / 2 * y, {steps: 3});
    await page.mouse.up();
  };
  const holding = () => page.locator('#held').textContent();
  await page.evaluate(() => showTools(false));
  await page.locator('#full').click();
  await sent(page);
  return {page, full, push, holding};
}
const plain = messages => messages.map(({seq, ...rest}) => rest);
const inside = async (page, inner) => {
  const box = await page.locator(inner).boundingBox(), size = page.viewportSize();
  return box.x >= 0 && box.y >= 0 && box.x + box.width <= size.width && box.y + box.height <= size.height;
};

// Every part of the button can be clicked, not just its middle.
const clearOn = page => selector => page.locator(selector).evaluate(el => {
  const r = el.getBoundingClientRect();
  return [.05, .5, .95].every(x => [.1, .5, .9].every(y => el.contains(document.elementFromPoint(r.x + r.width * x, r.y + r.height * y))));
});
const places = ['bottom right', 'bottom center', 'bottom left', 'top right', 'top center', 'top left'];
const centers = ['bottom center', 'top center'];
const apart = async (page, one, two) => {
  const [a, b] = [await page.locator(one).boundingBox(), await page.locator(two).boundingBox()];
  return a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
};
// The controller sits where the place says, 12 pixels from each edge it names, inside `area`.
const placed = async (page, place, area) => {
  const box = await page.locator('#overlay').boundingBox(), [edge, side] = place.split(' ');
  const gaps = {top: box.y - area.y, bottom: area.y + area.height - box.y - box.height,
    left: box.x - area.x, right: area.x + area.width - box.x - box.width};
  const near = (a, b) => Math.abs(a - b) <= 2;  // The page's picture has a 1 pixel border.
  return near(gaps[edge], 12) && (side === 'center' ? near(gaps.left, gaps.right) : near(gaps[side], 12))
    && Object.values(gaps).every(gap => gap >= 10);
};

test('the page shows the picture with the same controller on it, and tucks the rest away', async t => {
  const page = await remote(t);
  await page.evaluate(() => { showTools(false); $('extras').open = false; });
  const contains = async (outer, inner) => {
    const [a, b] = [await page.locator(outer).boundingBox(), await page.locator(inner).boundingBox()];
    return b.x >= a.x && b.y >= a.y && b.x + b.width <= a.x + a.width + 1 && b.y + b.height <= a.y + a.height + 1;
  };
  for (const [width, height] of [[1540, 788], [1024, 600], [800, 600]]) {
    await page.setViewportSize({width, height});
    for (const size of [100, 200]) {
      await page.evaluate(size => changeLook({size}), size);
      assert.ok(await contains('#screenbox', '#overlay'), `size ${size} at ${width}`);
    }
    assert.ok(await inside(page, '#screenbox') && await inside(page, '#pageTools'));
  }
  for (const id of ['#compact', '#look', '#typetext', '#feed', '#wake', '#holdBar']) assert.equal(await page.locator(id).isVisible(), false, id);
  await sent(page);
  // Hold Jump forward to walk and jump, and hold a button as well.
  await page.evaluate(() => $('platformer').click());
  await sent(page);
  await page.locator('#overlay [data-b="R2"]').click({button: 'right'});
  await page.locator('#jump').click();
  assert.deepEqual((await sent(page)).map(m => [m.button || m.stick, m.action || m.phase]),
    [['R2', 'press'], ['left', 'start'], ['CROSS', 'press'], ['CROSS', 'release'], ['left', 'end']]);
  assert.equal(await page.locator('#held').textContent(), 'Held: R2');
  assert.ok(await contains('#screenbox', '#holdBar'));
  await page.keyboard.press('Escape');
  assert.equal((await sent(page)).at(-1).type, 'release_all');
  // Settings opens over the picture, clear of the controller at its normal size.
  await page.setViewportSize({width: 1540, height: 788});
  await page.evaluate(() => changeLook({size: 100}));
  await page.locator('#pageTools').press('Enter');
  assert.ok(await contains('#screenbox', '#look'));
  const [look, pad] = [await page.locator('#look').boundingBox(), await page.locator('#overlay').boundingBox()];
  assert.ok(look.x + look.width <= pad.x);
  await page.locator('#toolsClose').press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'pageTools');
  // On a phone the controller goes below the picture.
  await page.setViewportSize({width: 390, height: 844});
  const [picture, below] = [await page.locator('#screenbox').boundingBox(), await page.locator('#overlay').boundingBox()];
  assert.ok(below.y >= picture.y + picture.height && below.x >= 0 && below.x + below.width <= 390);
});

test('turning Live view off lets go of held buttons', async t => {
  const page = await videoPage(t);
  await page.evaluate(() => showTools(false));
  await page.locator('#overlay [data-b="R2"]').click({button: 'right'});
  assert.equal(await page.locator('#held').textContent(), 'Held: R2');
  await sent(page);
  await page.locator('#live').uncheck();
  assert.ok((await sent(page)).some(m => m.type === 'release_all'));
  assert.equal(await page.locator('#holdBar').isVisible(), false);
});

test('nothing moves the player once the left stick is let go', async t => {
  const {page, push} = await fullPage(t);
  const pad = page.locator('#overlay [data-stick="left"]');
  const stopped = async what => {
    const moves = await sent(page);
    assert.deepEqual(plain(moves.slice(-1)), [{type: 'stick', stick: 'left', phase: 'end', x: 0, y: 0}], what);
    assert.equal(await pad.locator('.knob').evaluate(el => el.style.transform), '', what);
    await page.waitForTimeout(100);
    assert.deepEqual(await sent(page), [], what + ', later');
  };
  for (const [x, y] of [[0, -1], [1, 0], [.3, 0], [.05, .05], [3, 3]]) {
    await push('left', x, y);
    await stopped(`a push to ${x}, ${y}`);
  }
  await pad.click({position: {x: 20, y: 50}});
  await stopped('a click on its edge');
  await pad.dblclick({position: {x: 20, y: 50}});
  await stopped('a double click');
});

test('on the normal page, Esc lets go of whatever is pressed, and later moves are ignored', async t => {
  const page = await videoPage(t);
  await page.evaluate(() => { $('platformer').click(); document.activeElement.blur(); });
  const esc = async () => {
    await sent(page);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#look').isVisible(), true, 'the first Esc only lets go');
    await isNeutral(page);
  };
  for (const layout of ['standard', 'left', 'right']) {
    await page.locator(`[data-layout="${layout}"]`).click();
    const pad = layout === 'standard' ? '#overlay' : '#compact';
    for (const control of [`${pad} [data-b="R2"]`, '#jump', '[data-stick="left"]', '[data-stick="right"]']) {
      const box = await page.locator(control).boundingBox();
      await page.locator(control).hover({position: {x: box.width * .8, y: box.height / 2}});
      await page.mouse.down();
      assert.ok((await sent(page)).length, `${layout} ${control} is pressed`);
      await esc();
      await page.mouse.move(box.x + 5, box.y + 5);
      await page.mouse.up();
      await page.waitForTimeout(60);
      assert.deepEqual((await sent(page)).map(m => m.type), ['release_all'], `${layout} ${control}`);
    }
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.down('ArrowUp');  // The same for a key.
    await esc();
    await page.keyboard.up('ArrowUp');
    assert.deepEqual((await sent(page)).map(m => m.type), ['release_all'], `${layout} key`);
  }
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#look').isVisible(), false, 'with nothing pressed, Esc closes Settings');
});

test('Esc in the middle of a click or Space on a Hold button cancels it', async t => {
  const page = await videoPage(t);
  for (const layout of ['standard', 'right']) {
    await page.evaluate(() => showTools(true));
    await page.locator(`[data-layout="${layout}"]`).click();
    await page.locator('#holdMode').check();
    for (const name of ['L2', 'Right']) {
      const hold = page.locator(`[data-hold="${name}"]`);
      for (const [down, up] of [
        [async () => { await hold.hover(); await page.mouse.down(); }, () => page.mouse.up()],
        [async () => { await hold.focus(); await page.keyboard.down(' '); }, () => page.keyboard.up(' ')],
      ]) {
        await sent(page);
        await down();
        await page.keyboard.down('Escape');
        await page.keyboard.down('Escape');  // Holding Esc repeats it.
        await page.keyboard.up('Escape');
        await up();
        assert.deepEqual((await sent(page)).map(m => m.type), ['release_all'], `${layout} ${name}`);
        assert.equal(await page.locator('#held').textContent(), 'Held: none');
        assert.ok(await page.locator('#look').isVisible(), 'one press of Esc does one thing');
      }
    }
    await page.locator('#holdMode').uncheck();
  }
});

test('open Settings never covers Release all or Stop and take over, by mouse or keyboard', async t => {
  const page = await videoPage(t);
  let version = 1;
  const clear = clearOn(page);
  const tabTo = async selector => {
    await page.evaluate(() => $('live').focus());
    for (let i = 0; i < 80 && !await page.locator(selector).evaluate(el => el === document.activeElement); i++) await page.keyboard.press('Shift+Tab');
    assert.ok(await page.locator(selector).evaluate(el => el === document.activeElement), `Tab reaches ${selector}`);
  };
  for (const [width, height] of [[1366, 768], [1540, 788]]) {
    await page.setViewportSize({width, height});
    for (const layout of ['standard', 'left', 'right']) {
      for (const place of layout === 'standard' ? places : ['bottom right']) {
        const name = `${width} ${layout} ${place}`;
        await page.evaluate(() => { scrollTo(0, 0); showTools(true); });
        await page.locator(`[data-layout="${layout}"]`).click();
        await page.locator('#lookPlace').selectOption(place);
        for (const way of ['mouse', 'keyboard']) {
          await page.evaluate(() => { toggleHold('L2'); showHolds(); if (!onPicture()) $('holdMode').checked = true; });
          assert.ok(await clear('#releaseHolds'), `${name} Release all`);
          assert.ok(await clear('[data-layout="left"]'), `${name} Settings`);
          await sent(page);
          if (way === 'mouse') await page.locator('#releaseHolds').click();
          else { await tabTo('#releaseHolds'); await page.keyboard.press('Enter'); }
          assert.deepEqual((await sent(page)).map(m => m.type), ['release_all'], `${name} ${way}`);
          assert.equal(await page.locator('#held').textContent(), 'Held: none');
          await page.evaluate(() => { $('holdMode').checked = false; });

          await requestAssist(page, 'active', version++);
          for (const y of [0, 300]) {
            await page.evaluate(y => scrollTo(0, y), y);
            assert.ok(await clear('#assistControl'), `${name} Stop, scrolled ${y}`);
          }
          await sent(page);
          if (way === 'mouse') await page.locator('#assistControl').click();
          else { await tabTo('#assistControl'); await page.keyboard.press('Enter'); }
          assert.deepEqual((await sent(page)).map(m => m.type), ['assist_stop'], `${name} ${way}`);
          assert.ok(await page.locator('#look').isVisible(), 'Settings stays open');
          await requestAssist(page, 'idle', version++);
        }
      }
    }
  }
});

test('in small or zoomed windows, Release all and Live view stay clear', async t => {
  const page = await videoPage(t);
  const clear = clearOn(page);
  const holdMany = () => page.evaluate(() => {
    for (const name of ['L1', 'L2', 'R1', 'R2', 'UP', 'TRIANGLE', 'CIRCLE', 'SQUARE', 'CROSS']) toggleHold(name);
    showHolds();
  });
  await page.setViewportSize({width: 911, height: 512});
  await page.evaluate(() => { scrollTo(0, 0); showTools(true); });
  await holdMany();
  assert.ok(await clear('#releaseHolds'), 'with many holds beside open Settings');
  await page.locator('#releaseHolds').click();

  await page.setViewportSize({width: 1093, height: 614});
  for (const layout of ['left', 'right']) {
    await page.evaluate(() => { scrollTo(0, 0); showTools(true); });
    await page.locator(`[data-layout="${layout}"]`).click();
    assert.ok(await clear('#live') && await clear('#pageTools') && await clear('#full'), `${layout}: the row under the picture`);
    await page.locator('#feedbackOpen').scrollIntoViewIfNeeded();
    assert.ok(await clear('#feedbackOpen'), `${layout}: the end of Settings`);
  }
  await page.locator('[data-layout="standard"]').click();

  await page.evaluate(() => setFull(true));
  await requestAssist(page, 'waiting');
  for (const place of places) {
    await page.evaluate(place => { $('lookPlace').value = place; $('lookPlace').dispatchEvent(new Event('change', {bubbles: true})); }, place);
    await holdMany();
    assert.ok(await clear('#releaseHolds'), `full screen, ${place}, with a waiting request`);
    await page.locator('#releaseHolds').click();
    assert.ok(await clear('#assistControl') && await clear('#cancelRequest'), `${place}: the request, once nothing is held`);
  }
});

test('a button pressed by a key and the mouse stays down until both let go', async t => {
  const {page} = await fullPage(t);
  await page.evaluate(() => $('platformer').click());
  const cross = async () => (await sent(page)).filter(m => m.button === 'CROSS').map(m => m.action);
  for (const control of ['#jump', '#overlay [data-b="CROSS"]']) {
    for (const keyFirst of [true, false]) {
      await page.evaluate(() => document.activeElement.blur());
      await page.locator(control).hover();
      await page.keyboard.down('Enter');
      await page.mouse.down();
      await sent(page);
      await (keyFirst ? page.keyboard.up('Enter') : page.mouse.up());
      assert.deepEqual(await cross(), [], `${control}: still pressed by the other`);
      await (keyFirst ? page.mouse.up() : page.keyboard.up('Enter'));
      assert.deepEqual(await cross(), ['release'], `${control}: both let go`);
    }
  }
});

test('Jump forward walks and jumps while it is pressed, and lets go of both', async t => {
  const {page} = await fullPage(t);
  await page.evaluate(() => $('platformer').click());
  const jump = page.locator('#jump');
  const steps = async () => (await sent(page)).map(m => m.type === 'release_all' ? m.type : `${m.button || m.stick} ${m.action || m.phase} ${m.y ?? ''}`.trim());
  await jump.hover();
  await page.mouse.down();
  assert.deepEqual(await steps(), ['left start -1', 'CROSS press']);
  await page.mouse.up();
  assert.deepEqual(await steps(), ['CROSS release', 'left end 0']);
  await page.mouse.down();
  await page.mouse.move(5, 5);  // Sliding off counts as letting go.
  await page.mouse.up();
  assert.deepEqual((await steps()).slice(2), ['CROSS release', 'left end 0']);
  await jump.hover();
  await page.mouse.down();
  await steps();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.mouse.up();
  assert.deepEqual(await steps(), ['release_all']);
  assert.equal(await jump.evaluate(el => el.className), '');
  await jump.press('Enter');  // From a keyboard it is one short jump.
  await page.waitForTimeout(700);
  assert.deepEqual(await steps(), ['left start -1', 'CROSS press', 'CROSS release', 'left end 0']);
  // The end of a canceled jump must not cut the next one short.
  await jump.press('Enter');
  await page.waitForTimeout(300);
  await page.keyboard.press('Escape');
  await jump.press('Enter');
  await steps();
  await page.waitForTimeout(300);
  assert.deepEqual(await steps(), []);
  await page.waitForTimeout(300);
  assert.deepEqual(await steps(), ['CROSS release', 'left end 0']);
  // Nor may letting go of Space start a jump that was already canceled.
  await jump.focus();
  await page.keyboard.down(' ');
  await page.evaluate(() => leavePage());
  await steps();
  await page.keyboard.up(' ');
  assert.deepEqual(await steps(), []);
  // A stick grabbed during a keyboard jump stays with the player when the jump ends.
  const pad = await page.locator('#overlay [data-stick="left"]').boundingBox();
  await jump.press('Enter');
  await page.mouse.move(pad.x + 20, pad.y + pad.height / 2);
  await page.mouse.down();
  await steps();
  await page.waitForTimeout(700);
  assert.deepEqual(await steps(), ['CROSS release']);
  await page.mouse.up();
  assert.deepEqual(await steps(), ['left end 0']);
});

test('full screen shows only the picture and a controller that works', async t => {
  const {page, full} = await fullPage(t);
  assert.deepEqual(await full(), [true, true]);
  assert.deepEqual(await page.evaluate(() => keysLocked), ['Escape']);
  assert.deepEqual(await page.locator('#screenbox').boundingBox(), {x: 0, y: 0, width: 1366, height: 768});
  assert.equal(await page.locator('#compact').isVisible(), false);
  assert.equal(await page.locator('#holdBar').isVisible(), false);
  assert.ok(await inside(page, '#overlay'));
  await page.locator('#overlay [data-b="CROSS"]').click();
  assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['CROSS', 'press'], ['CROSS', 'release']]);
  await page.locator('#fullTools').click();
  await page.locator('#holdMode').check();
  await page.locator('#toolsClose').click();
  await page.locator('#overlay [data-hold="L2"]').click();
  assert.equal(await page.locator('#held').textContent(), 'Held: L2');
  assert.ok(await page.locator('#releaseHolds').isVisible() && await inside(page, '#overlay'));
  await page.locator('#fullExit').click();
  assert.equal((await sent(page)).at(-1).type, 'release_all');
  assert.deepEqual(await full(), [false, false]);
  assert.ok(await page.locator('#compact [data-stick="left"]').isVisible() && await page.locator('#view #holds #holdMode').isVisible());
});

test('platformer mode adds Jump forward and is remembered', async t => {
  const page = await remote(t);
  const jump = page.locator('#jump'), mode = page.locator('#platformer');
  assert.equal(await jump.isVisible(), false, 'the plain controller comes first');
  for (const on of [true, false]) {
    await mode.setChecked(on);
    assert.equal(await jump.isVisible(), on);
    await page.reload();
    await openAll(page);
    assert.equal(await mode.isChecked(), on);
    assert.equal(await jump.isVisible(), on);
  }
});

test('in full screen, a click taps a button and a right-click holds it', async t => {
  const {page, push, holding} = await fullPage(t);
  const button = name => page.locator(`#overlay [data-b="${name}"]`);
  await button('CROSS').click();
  assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['CROSS', 'press'], ['CROSS', 'release']]);
  await button('R2').click({button: 'right'});
  await button('L2').click({button: 'right'});
  assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['R2', 'press'], ['L2', 'press']]);
  assert.equal(await button('R2').getAttribute('aria-pressed'), 'true');
  assert.equal(await holding(), 'Held: R2, L2');
  await button('R2').click({button: 'right'});
  assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['R2', 'release']]);
  await push('left', 0, -1);  // Holding goes on while the stick moves.
  assert.ok((await sent(page)).every(m => m.stick === 'left'));
  assert.equal(await holding(), 'Held: L2');
  assert.equal(await page.evaluate(() => $('screenbox').dispatchEvent(new MouseEvent('contextmenu', {cancelable: true}))), false);
  await page.locator('#releaseHolds').click();
  assert.equal((await sent(page)).at(-1).type, 'release_all');
  assert.equal(await page.locator('#holdBar').isVisible(), false);
  await page.locator('#fullExit').click();
  await sent(page);
  await page.locator('#compact [data-b="R2"]').click({button: 'right'});
  assert.deepEqual(await sent(page), [], 'outside full screen, right-click is the browser\'s own');
});

test('game keys keep working after a right-click hold', async t => {
  const page = await videoPage(t);
  await page.evaluate(() => { showTools(false); document.activeElement.blur(); });
  await page.locator('#overlay [data-b="L2"]').click({button: 'right'});
  await sent(page);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['UP', 'press'], ['UP', 'release'], ['CROSS', 'press'], ['CROSS', 'release']]);
});

test('with the big buttons, losing the picture or turning it off stops a held Move', async t => {
  const page = await videoPage(t);
  await page.locator('[data-layout="left"]').click();
  await page.locator('#holdMode').check();
  const stops = [() => page.evaluate(() => stopLive('No fresh picture.')), () => page.locator('#live').uncheck()];
  for (const stop of stops) {
    await page.locator('#live').check();
    await page.locator('[data-hold="Right"]').click();
    assert.equal(await page.locator('#held').textContent(), 'Held: Move Right');
    await sent(page);
    await stop();
    assert.ok((await sent(page)).some(m => m.type === 'release_all'));
    assert.equal(await page.locator('#held').textContent(), 'Held: none');
  }
});

test('when the pictures stop, held controls let go before new ones come', async t => {
  const page = await videoPage(t);
  await page.locator('#holdMode').check();
  const hold = async () => {
    await page.locator('[data-hold="Right"]').click();
    assert.equal(await page.locator('#held').textContent(), 'Held: Move Right');
    await sent(page);
  };
  const letGo = async () => {
    await page.waitForFunction(() => document.querySelector('#held').textContent === 'Held: none', null, {timeout: 4000});
    assert.deepEqual((await sent(page)).map(m => m.type), ['release_all']);
  };
  await hold();
  await page.evaluate(() => { clearInterval(feeding); });
  await letGo();
  await page.locator('#screen').waitFor({state: 'visible', timeout: 4000});
  await hold();
  await page.evaluate(() => { fetch = () => new Promise(() => {}); });  // The photos stop too.
  await letGo();
  assert.equal(await page.locator('#live').isChecked(), true);
});

test('with Live view on, no hold, stick or jump starts until there is a picture', async t => {
  const page = await videoPage(t);
  await page.locator('#holdMode').check();
  await page.locator('#platformer').check();
  await page.evaluate(() => {
    window.realFetch = fetch;
    fetch = (url, options) => url.startsWith('/api/screen.jpg') ? new Promise(() => {}) : realFetch(url, options);
    clearInterval(feeding);
  });
  await page.waitForFunction(() => $('screenmsg').textContent.startsWith('Waiting'), null, {timeout: 4000});
  await sent(page);
  const tryAll = async () => {
    await page.evaluate(() => {
      document.querySelector('[data-hold="Right"]').click();
      document.querySelector('[data-hold="R2"]').click();
      const point = (el, type, button = 0) => el.dispatchEvent(new PointerEvent(type,
        {bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button}));
      Element.prototype.setPointerCapture = () => {};
      for (const el of document.querySelectorAll('.stick, #jump')) { point(el, 'pointerdown'); point(el, 'pointercancel'); }
      point(document.querySelector('#overlay [data-b="CROSS"]'), 'pointerdown', 2);
      $('jump').click();
    });
    return (await sent(page)).filter(m => m.type !== 'release_all');
  };
  assert.deepEqual(await tryAll(), []);
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  await page.evaluate(() => $('overlay').querySelector('[data-b="CROSS"]').click());
  assert.deepEqual((await sent(page)).map(m => m.action), ['tap'], 'one press still works');
  // The picture is back, or Live view is off on purpose: everything works again.
  await page.evaluate(() => { sample(true); });
  await page.locator('#video').waitFor({state: 'visible'});
  assert.ok((await tryAll()).length);
  await page.locator('#live').uncheck();
  await sent(page);
  assert.ok((await tryAll()).length);
});

test('video that stops while connecting leaves no photos behind to end a later hold', async t => {
  const page = await videoPage(t);
  await page.evaluate(() => { clearInterval(feeding); });
  await page.locator('#live').uncheck();
  await page.evaluate(() => {
    lastState.connected = false;
    const answer = window.fetch;
    window.fetch = (url, options) => url === '/api/action/connect'
      ? new Promise(resolve => { window.connected = () => resolve(new Response('{"ok":true}')); }) : answer(url, options);
  });
  await page.locator('#live').check();
  await page.waitForFunction(() => window.connected);
  await page.evaluate(() => { sample(true); });
  await page.locator('#video').waitFor({state: 'visible'});
  await page.evaluate(() => { decoder.error(new Error('broken')); });
  await page.locator('#screen').waitFor({state: 'visible'});
  await page.evaluate(() => { connected(); });
  await page.waitForTimeout(300);
  await page.evaluate(() => playing());
  await page.locator('#video').waitFor({state: 'visible'});
  await page.waitForTimeout(100);
  const before = await page.evaluate(() => photos);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => photos), before);
  assert.equal(await page.locator('#screen').isVisible(), false);
});

test('turning a hold off keeps a button that a key still presses', async t => {
  const {page} = await fullPage(t);
  await page.keyboard.down('q');
  for (let i = 0; i < 2; i++) await page.locator('#overlay [data-b="L1"]').click({button: 'right'});
  assert.deepEqual((await sent(page)).filter(m => m.action === 'release'), []);
  await page.keyboard.up('q');
  assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['L1', 'release']]);
});

test('Esc, a lost window, a lost connection, a lost picture and leaving full screen all let go', async t => {
  const {page, full, holding} = await fullPage(t);
  const ways = {
    escape: () => page.keyboard.press('Escape'),
    blur: () => page.evaluate(() => window.dispatchEvent(new Event('blur'))),
    picture: () => page.evaluate(() => stopLive('Connection unknown. Live view is off.')),
    exit: () => page.evaluate(() => document.exitFullscreen()),  // A long Esc, or a browser that keeps Esc for itself.
    connection: () => page.evaluate(() => sockets.at(-1).close()),
  };
  for (const [name, leave] of Object.entries(ways)) {
    if (!(await full())[1]) await page.locator('#full').click();
    if (await page.locator('#tools').isVisible()) await page.locator('#toolsClose').click();
    await page.locator('#overlay [data-b="R2"]').click({button: 'right'});
    assert.equal(await holding(), 'Held: R2', name);
    await sent(page);
    await leave();
    assert.equal(await holding(), 'Held: none', name);
    if (name !== 'connection') assert.equal((await sent(page)).at(-1).type, 'release_all', name);  // There the server lets go.
    if (name === 'escape') assert.deepEqual(await full(), [true, true], 'the first Esc only stops');
    if (name === 'picture') assert.ok(await page.locator('#live').isVisible(), 'a lost picture brings up Live view');
  }
});

test('keyboard shortcuts keep working in full screen', async t => {
  const {page} = await fullPage(t);
  await page.locator('#fullTools').click();
  await page.locator('#toolsClose').click();
  await sent(page);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('q');
  assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['UP', 'press'], ['UP', 'release'], ['L1', 'press'], ['L1', 'release']]);
  await page.keyboard.press('Enter');
  assert.ok(await page.locator('#tools').isVisible());
  assert.deepEqual(await sent(page), []);
});

test('Esc closes Settings, then leaves full screen, also when the browser refuses it', async t => {
  const {page, full} = await fullPage(t);
  await page.locator('#fullTools').click();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#tools').isVisible(), false);
  await page.keyboard.press('Escape');
  assert.deepEqual(await full(), [false, false]);
  await page.evaluate(() => { Element.prototype.requestFullscreen = () => Promise.reject(Error('no')); });
  await page.locator('#full').click();
  assert.deepEqual(await full(), [false, true], 'without the browser it still fills the window');
});

test('the controller look is set by clicks, saved and never leaves the screen', async t => {
  const {page} = await fullPage(t);
  await page.locator('#fullTools').click();
  await page.locator('#lookPlace').selectOption('top left');
  await page.locator('[data-color="#ffffff"]').click();
  await page.locator('[data-show="middle"]').uncheck();
  await page.locator('#holdMode').check();  // The tallest it gets.
  const size = await page.locator('#lookSize').boundingBox();
  await page.mouse.click(size.x + size.width - 2, size.y + size.height / 2);
  for (const id of ['#overlay', '#tools', '#fullBar']) assert.ok(await inside(page, id), id);
  const box = await page.locator('#overlay').boundingBox();
  assert.ok(box.x < 20 && box.y < 20);
  assert.ok(box.y + box.height < (await page.locator('#fullBar').boundingBox()).y, 'Exit stays free');
  assert.equal(await page.locator('#overlay [data-b="PS"]').isVisible(), false);
  assert.equal(await page.evaluate(() => getComputedStyle($('overlay')).color), 'rgb(16, 23, 43)', 'dark text on white');
  await page.reload();
  await openAll(page);
  assert.equal(await page.locator('#lookPlace').inputValue(), 'top left');
  assert.equal(await page.locator('#overlay [data-part="middle"]').getAttribute('hidden'), '');
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage['ps5-remote-layout']);
    saved.look = {place: 'nowhere', size: 9000, clear: 'x', color: 'red', off: 5};
    localStorage['ps5-remote-layout'] = JSON.stringify(saved);
  });
  await page.reload();
  await openAll(page);
  assert.deepEqual(await page.evaluate(() => [$('lookPlace').value, $('lookSize').value]), ['bottom right', '200']);
});

test('in full screen, every place keeps the whole controller, Release all and Exit clear at any window size', async t => {
  const {page} = await fullPage(t);
  const clear = clearOn(page);
  for (const holdMode of [false, true]) {
    await page.evaluate(on => { if ($('holdMode').checked !== on) $('holdMode').click(); }, holdMode);
    for (const [width, height] of [[1920, 1080], [1366, 768], [911, 512], [480, 800]]) {
      await page.setViewportSize({width, height});
      for (const place of places) for (const size of [70, 100, 200]) {
        const name = `${place}, size ${size}, ${width}x${height}, Click to hold ${holdMode}`;
        await page.evaluate(look => changeLook(look), {place, size});
        assert.ok(await placed(page, place, {x: 0, y: 0, width, height}), name);
        assert.ok(await apart(page, '#overlay', '#fullBar'), `${name}: Settings and Exit`);
        // In a corner of a narrow window, Click to hold keeps Release all over these two. Esc still leaves.
        if (!holdMode || place.includes('center')) assert.ok(await clear('#fullTools') && await clear('#fullExit'), `${name}: Settings and Exit`);
        await page.evaluate(() => { toggleHold('L2'); showHolds(); });
        assert.ok(await apart(page, '#overlay', '#holdBar') && await clear('#releaseHolds'), `${name}: Release all`);
        await page.locator('#releaseHolds').click();
        assert.equal(await page.locator('#held').textContent(), 'Held: none');
      }
    }
  }
});

test('on the page, the center places stay on the picture, clear of Release all and Settings', async t => {
  const page = await videoPage(t);
  const clear = clearOn(page);
  await page.evaluate(() => { showTools(false); scrollTo(0, 0); });
  for (const place of centers) {
    for (const holdMode of [false, true]) {
      await page.evaluate(on => { if ($('holdMode').checked !== on) $('holdMode').click(); }, holdMode);
      for (const [width, height] of [[1540, 788], [1024, 600], [800, 600]]) {
        await page.setViewportSize({width, height});
        for (const size of [100, 200]) {
          const name = `${place}, size ${size}, ${width}x${height}, Click to hold ${holdMode}`;
          await page.evaluate(look => { changeLook(look); toggleHold('L2'); showHolds(); }, {place, size});
          assert.ok(await placed(page, place, await page.locator('#screenbox').boundingBox()), name);
          assert.ok(await apart(page, '#overlay', '#holdBar') && await clear('#releaseHolds'), `${name}: Release all`);
          await page.locator('#releaseHolds').click();
        }
      }
    }
    await page.evaluate(() => { $('holdMode').click(); changeLook({size: 100}); });
    // Settings opens beside the controller, so every change to it shows at once.
    await page.setViewportSize({width: 1366, height: 768});
    await page.locator('#pageTools').click();
    assert.ok(await apart(page, '#overlay', '#look'), `${place}: Settings on the page`);
    await page.evaluate(() => setFull(true));
    await page.locator('#fullTools').click();
    assert.ok(await apart(page, '#overlay', '#tools'), `${place}: Settings in full screen`);
    await page.evaluate(() => { setFull(false); scrollTo(0, 0); });
    // On a phone the controller goes below the picture, in the middle.
    await page.setViewportSize({width: 390, height: 844});
    const [picture, below] = [await page.locator('#screenbox').boundingBox(), await page.locator('#overlay').boundingBox()];
    assert.ok(below.y >= picture.y + picture.height && Math.abs(below.x * 2 + below.width - 390) <= 2, `${place}: phone`);
  }
});

test('open Settings leaves centered buttons and sticks clickable while resizing', async t => {
  const page = await videoPage(t);
  for (const full of [false, true]) {
    await page.evaluate(on => { setFull(on); showTools(true); scrollTo(0, 0); }, full);
    const sizes = [[1024, 600], [911, 512], [1366, 768], [1064, 736], [480, 800]];
    if (full) sizes.push([480, 272], [520, 320]);
    for (const [width, height] of sizes) {
      await page.setViewportSize({width, height});
      for (const place of centers) for (const size of [100, 200]) for (const hold of [false, true]) {
        const name = `${place}, ${width}x${height}, size ${size}, full ${full}, hold ${hold}`;
        await page.evaluate(({place, size, hold}) => {
          changeLook({place, size});
          if ($('holdMode').checked !== hold) $('holdMode').click();
        }, {place, size, hold});
        assert.ok(await apart(page, '#overlay', full ? '#tools' : '#look'), name);
        const blocked = await page.locator('#overlay :is([data-b], [data-hold], .stick):visible').evaluateAll(els =>
          els.filter(el => {
            const r = el.getBoundingClientRect();
            return !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
          }).map(el => el.dataset.b || el.dataset.hold || el.dataset.stick));
        assert.deepEqual(blocked, [], name);
      }
    }
  }
});

test('every place is chosen by mouse or keyboard alone, and is there after a reload', async t => {
  const page = await remote(t);
  const place = page.locator('#lookPlace');
  const now = () => page.evaluate(() => [$('lookPlace').value, document.documentElement.dataset.place, JSON.parse(localStorage['ps5-remote-layout']).look.place]);
  assert.deepEqual(await place.locator('option').evaluateAll(els => els.map(el => el.value)), places);
  for (const wanted of places) {
    await place.selectOption(wanted);
    await page.reload();
    await openAll(page);
    assert.deepEqual(await now(), [wanted, wanted, wanted]);
  }
  await place.selectOption(places[0]);
  await sent(page);
  await place.focus();
  for (const wanted of places.slice(1)) {
    await page.keyboard.press('ArrowDown');
    assert.deepEqual(await now(), [wanted, wanted, wanted]);
  }
  assert.deepEqual(await sent(page), [], 'choosing never presses the D-pad');
  // The place belongs to the saved setup: it stays with the big buttons, and with size and see-through.
  for (const wanted of centers) {
    await page.evaluate(look => changeLook(look), {place: wanted, size: 130, clear: 20});
    for (const side of ['left', 'right', 'standard']) {
      await page.locator(`[data-layout="${side}"]`).click();
      await page.reload();
      await openAll(page);
      assert.deepEqual(await now(), [wanted, wanted, wanted], side);
      assert.deepEqual(await page.evaluate(() => [$('lookSize').value, $('lookClear').value]), ['130', '20']);
    }
  }
});

for (const place of centers) {
  test(`at the ${place}, holds work by mouse and keyboard, and end with full screen`, async t => {
    const {page, full, push, holding} = await fullPage(t);
    const clear = clearOn(page);
    const did = async () => (await sent(page)).map(m => [m.button || m.stick || m.type, m.action || m.phase].filter(Boolean).join(' '));
    const tabTo = async selector => {
      const there = () => page.locator(selector).evaluate(el => el === document.activeElement);
      for (let i = 0; i < 60 && !await there(); i++) await page.keyboard.press('Tab');
      assert.ok(await there(), `Tab reaches ${selector}`);
    };
    const middle = async () => assert.ok(await placed(page, place, {x: 0, y: 0, ...page.viewportSize()}));
    await page.locator('#fullTools').click();
    await page.locator('#lookPlace').selectOption(place);
    await page.locator('#holdMode').check();
    await page.locator('#toolsClose').click();
    await middle();
    for (const control of await page.locator('#overlay :is([data-b], [data-hold])').all()) {
      assert.ok(await control.evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), await control.evaluate(el => el.outerHTML));
    }
    await did();

    // One mouse: walk, press Cross, look around, then let go of it all.
    await page.locator('[data-hold="Right"]').click();
    await page.locator('#overlay [data-b="CROSS"]').click();
    assert.deepEqual(await did(), ['left start', 'CROSS press', 'CROSS release']);
    await push('right', 1, 0);
    assert.ok((await did()).every(what => what.startsWith('right ')));
    assert.equal(await holding(), 'Held: Move Right');
    await page.locator('#releaseHolds').click();
    assert.deepEqual(await did(), ['release_all']);
    assert.equal(await holding(), 'Held: none');

    // The keyboard alone.
    await tabTo('[data-hold="R2"]');
    await did();  // Tab may pass through the browser's own buttons first, which lets go of everything.
    await page.keyboard.press('Enter');
    assert.equal(await holding(), 'Held: R2');
    await tabTo('#releaseHolds');
    await page.keyboard.press('Enter');
    assert.deepEqual(await did(), ['R2 press', 'release_all']);

    // A new window size moves the controller and keeps the hold. Leaving full screen, either way, ends it.
    for (const leave of [() => page.locator('#fullExit').click(), () => page.evaluate(() => document.exitFullscreen())]) {
      await page.setViewportSize({width: 1366, height: 768});
      await page.locator('[data-hold="L2"]').click();
      await page.setViewportSize({width: 911, height: 512});
      await middle();
      assert.equal(await holding(), 'Held: L2');
      assert.ok(await clear('#releaseHolds') && await clear('#fullExit'));
      assert.deepEqual(await did(), ['L2 press']);
      await leave();
      assert.deepEqual(await did(), ['release_all']);
      assert.equal(await holding(), 'Held: none');
      assert.deepEqual(await full(), [false, false]);
      await page.locator('#full').click();
      assert.deepEqual(await full(), [true, true]);
      await middle();
      await did();
    }

  });

  test(`at the ${place}, an Assist request moves nothing and covers nothing at any window size`, async t => {
    const {page} = await fullPage(t);
    const clear = clearOn(page);
    let version = 1;
    const box = () => page.locator('#overlay').boundingBox();
    // Every controller button gets a click in its middle.
    const covered = () => page.locator('#overlay :is([data-b], [data-hold]):visible').evaluateAll(els => els.filter(el => {
      const r = el.getBoundingClientRect();
      return !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }).map(el => el.dataset.b || el.dataset.hold));
    for (const holdMode of [false, true]) {
      await page.evaluate(on => { if ($('holdMode').checked !== on) $('holdMode').click(); }, holdMode);
      for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 768], [911, 512], [800, 400], [640, 360], [600, 600], [768, 1024], [480, 800], [390, 844], [375, 450], [500, 400]]) {
        await page.setViewportSize({width, height});
        for (const size of [70, 100, 200]) {
          const name = `size ${size}, ${width}x${height}, Click to hold ${holdMode}`;
          await page.evaluate(look => changeLook(look), {place, size});
          const before = await box();
          for (const [phase, buttons] of [['waiting', ['#assistControl', '#cancelRequest']], ['active', ['#assistControl']]]) {
            await requestAssist(page, phase, version++);
            // A long title and message, so the text wraps.
            await page.evaluate(() => { $('assistTitle').textContent = 'Assist Mode · Grand Theft Auto VI'; $('assistStatus').textContent = 'Enable Live view and check the Games row before starting.'; });
            assert.deepEqual(await box(), before, `${name}, ${phase}: the controller stays put`);
            assert.ok(await apart(page, '#overlay', '#assistBox'), `${name}, ${phase}: beside the controller`);
            assert.ok(await inside(page, '#assistBox'), `${name}, ${phase}: on the screen`);
            assert.deepEqual(await covered(), [], `${name}, ${phase}`);
            await page.evaluate(() => { toggleHold('L2'); showHolds(); });
            for (const id of [...buttons, '#fullTools', '#fullExit', '#releaseHolds']) assert.ok(await clear(id), `${name}, ${phase}: ${id}`);
            await page.evaluate(() => leavePage());
          }
          await requestAssist(page, 'idle', version++);
        }
        // A request that comes while the mouse is on Close, or on Live view at the other end, never takes the click.
        for (const id of ['#toolsClose', '#live']) {
          const name = `${id} in Settings, ${width}x${height}, Click to hold ${holdMode}`;
          await page.evaluate(() => { changeLook({size: 100}); showTools(true); });
          await page.locator(id).hover();
          for (const phase of ['waiting', 'ended']) {
            await requestAssist(page, phase, version++);
            assert.ok(await clear(id), `${name}, ${phase}`);
          }
          await requestAssist(page, 'waiting', version++);
          await sent(page);
          await page.mouse.down();
          await page.mouse.up();
          assert.ok((await sent(page)).every(m => m.type !== 'assist_start'), name);
          if (id === '#toolsClose') assert.equal(await page.locator('#tools').isVisible(), false, name);
          else await page.locator('#live').check();
          await requestAssist(page, 'idle', version++);
          await page.evaluate(() => showTools(false));
        }
      }
    }
  });
}

test('a clean profile starts floating and keeps both layouts through switches and reloads', async t => {
  const page = await remote(t);
  await page.evaluate(() => showTools(false));
  const mode = name => page.locator('[data-mode="' + name + '"]');
  const layout = () => page.evaluate(() => [padMode, $('lookPlace').value, $('lookSize').value, look.position]);
  assert.equal(await page.evaluate(() => localStorage.getItem('ps5-remote-layout')), null);
  assert.deepEqual(await layout(), ['floating', 'bottom right', '100', undefined]);
  await sent(page);
  await page.locator('#padMenu').click();
  assert.ok(await page.locator('#padTip').isVisible());
  await page.locator('#dismissTip').press('Enter');
  await page.locator('#lookSize').press('Home');
  await page.locator('#quickClose').click();
  await page.locator('#movePad').press('ArrowLeft');
  const custom = await layout();
  assert.equal(custom[1], 'custom');
  assert.equal(custom[2], '70');
  await page.locator('#padMenu').click();
  await mode('fixed').press('Space');
  assert.ok(await page.locator('#movePad').isHidden() && await page.locator('#resizePad').isHidden());
  await page.locator('#lookPlace').selectOption('top left');
  await page.locator('#lookSize').press('ArrowRight');
  assert.deepEqual(await layout(), ['fixed', 'top left', '101', undefined]);
  assert.deepEqual(await sent(page), []);
  await page.reload();
  await page.locator('#padMenu').click();
  assert.deepEqual(await layout(), ['fixed', 'top left', '101', undefined]);
  await mode('floating').click();
  assert.deepEqual(await layout(), custom);
  assert.ok(await page.locator('#padTip').isHidden());
  await page.locator('#lookReset').click();
  assert.deepEqual(await layout(), ['floating', 'bottom right', '100', undefined]);
  await mode('fixed').click();
  assert.deepEqual(await layout(), ['fixed', 'top left', '101', undefined]);
  assert.deepEqual(await sent(page), []);
});

test('upgrades preserve old presets, favorites, side controls and preview positions without writing on load', async t => {
  const page = await remote(t);
  const prefs = {side: 'left', favorites: ['L1', 'R2', '', ''], holdMode: true, platformer: true,
    look: {place: 'top right', size: '125', color: '#ffffff', clear: '25', off: ['middle']}};
  const load = async prefs => {
    await page.evaluate(p => localStorage.setItem('ps5-remote-layout', JSON.stringify(p)), prefs);
    await page.reload();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['ps5-remote-layout'])), prefs);
  };
  await load(prefs);
  assert.ok(await page.locator('#compact').isVisible());
  assert.deepEqual(await page.locator('#pins button').allTextContents(), ['L1', 'R2']);
  await openAll(page);
  await page.locator('[data-layout="standard"]').click();
  assert.deepEqual(await page.evaluate(() => [padMode, look, $('platformer').checked, $('holdMode').checked]),
    ['fixed', prefs.look, true, true]);
  await page.locator('[data-mode="floating"]').click();
  await page.locator('[data-mode="fixed"]').click();
  assert.deepEqual(await page.evaluate(() => look), prefs.look);
  prefs.side = 'standard';
  prefs.look.position = {x: .32, y: .63};
  await load(prefs);
  assert.deepEqual(await page.evaluate(() => [padMode, look]), ['floating', prefs.look]);
  await page.setViewportSize({width: 390, height: 844});
  const screen = await page.locator('#screenbox').boundingBox();
  assert.ok((await page.locator('#overlay').boundingBox()).y >= screen.y + screen.height);
  await page.setViewportSize({width: 1366, height: 768});
  assert.ok(await page.locator('#movePad').isVisible());
  assert.deepEqual(await page.evaluate(() => look), prefs.look);
});

test('fullscreen game keys resume after closing the menu or using a grip with the mouse', async t => {
  const {page, holding} = await fullPage(t);
  await page.setViewportSize({width: 800, height: 800});
  await page.evaluate(() => changeLook({size: 200, place: 'bottom right'}));
  await sent(page);
  const before = await page.locator('#overlay').boundingBox();
  await page.locator('#movePad').press('ArrowLeft');
  assert.ok(Math.abs((await page.locator('#overlay').boundingBox()).x - before.x + 12) < 2);
  await page.locator('#padMenu').click();
  await page.locator('#quickClose').click();
  for (const id of ['#movePad', '#resizePad']) {
    await page.locator(id).hover();
    await page.mouse.down();
    await page.mouse.move(465, 390);
    await page.mouse.up();
    assert.deepEqual(await sent(page), []);
    await page.keyboard.press('q');
    assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['L1','press'], ['L1','release']]);
  }
  await page.locator('#overlay [data-b="L2"]').click({button: 'right'});
  assert.equal(await holding(), 'Held: L2');
  await sent(page);
  await page.locator('#padMenu').click();
  await page.locator('[data-mode="fixed"]').click();
  assert.equal(await holding(), 'Held: none');
  assert.deepEqual((await sent(page)).map(m => m.type), ['release_all']);
  await page.locator('#quickClose').click();
  assert.ok(await inside(page, '#overlay'));
});

test('a failed save is visible outside Settings and in the quick menu', async t => {
  const {page} = await fullPage(t);
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('blocked'); }; });
  await page.locator('#movePad').press('ArrowLeft');
  const warning = page.locator('#layoutMessage');
  assert.ok(await warning.isVisible());
  await page.locator('#padMenu').click();
  await page.locator('#lookSize').press('Home');
  assert.ok(await warning.isVisible());
  assert.match(await warning.innerText(), /session only/);
});

test('short fullscreen windows keep menu, grips and Release clear together', async t => {
  const {page} = await fullPage(t);
  await page.locator('#overlay [data-b="L2"]').click({button: 'right'});
  const clear = clearOn(page);
  for (const [width, height] of [[640,280], [600,240], [540,304], [568,320], [375,450]]) {
    await page.setViewportSize({width, height});
    for (const x of [0, .5, 1]) for (const menu of ['closed', 'quick', 'full']) {
      await page.evaluate(({x, menu}) => {
        changeLook({position: {x, y: .5}, size: 100});
        showTools(menu !== 'closed', menu === 'quick');
      }, {x, menu});
      for (const id of ['#fullBar', '#holdBar', ...(menu === 'closed' ? [] : ['#tools'])]) {
        assert.ok(await apart(page, '#overlay', id), [width, height, x, menu, id].join(' '));
      }
      assert.ok(await clear('#releaseHolds') && await clear('#fullExit'));
    }
    await page.evaluate(() => { showTools(false); $('holdMode').click(); });
    await page.evaluate(() => { changeLook({place: 'bottom center'}); showTools(true, true); });
    assert.ok(await apart(page, '#overlay', '#tools'), width + ' center');
    if (await page.locator('#holdMode').isChecked()) await page.evaluate(() => $('holdMode').click());
    await page.evaluate(() => { showTools(false); toggleHold('L2'); showHolds(); });
  }
  await page.locator('#releaseHolds').click();
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
});

test('a waiting request cannot take a page click on Fixed, a grip or Release all', async t => {
  const page = await videoPage(t);
  let version = 1;
  for (const [width, height, id] of [[1366, 768, '[data-mode="fixed"]'], [800, 450, '#movePad'], [1366, 768, '#releaseHolds']]) {
    await page.setViewportSize({width, height});
    await page.evaluate(id => {
      showTools(false);
      selectMode('floating');
      $('extras').open = false;
      changeLook({place: id === '#releaseHolds' ? 'top right' : 'bottom right'});
      if (id === '#releaseHolds') $('holdMode').click();
      scrollTo(0, 0);
    }, id);
    if (id === '#releaseHolds') {
      await page.locator('[data-hold="L2"]').click();
      assert.equal(await page.locator('#held').textContent(), 'Held: L2');
    }
    if (id !== '#movePad') await page.locator('#padMenu').click();
    const target = page.locator(id);
    await target.hover();
    const before = await target.boundingBox();
    await sent(page);
    await requestAssist(page, 'waiting', version++);
    assert.deepEqual(await target.boundingBox(), before);
    await page.mouse.down();
    await page.mouse.up();
    assert.deepEqual((await sent(page)).map(m => m.type), id === '#releaseHolds' ? ['release_all'] : []);
    if (id === '#releaseHolds') assert.equal(await page.locator('#held').textContent(), 'Held: none');
    if (id.includes('fixed')) assert.equal(await target.getAttribute('aria-pressed'), 'true');
    await page.locator('#reviewAssist').click();
    assert.ok(await clearOn(page)('#assistControl') && await clearOn(page)('#cancelRequest'));
    assert.deepEqual(await sent(page), []);
    await requestAssist(page, 'idle', version++);
  }
});

test('the first nudge keeps scale with Settings open and a drag uses its final coordinates', async t => {
  const {page} = await fullPage(t);
  const box = () => page.locator('#overlay').boundingBox();
  for (const [width, height] of [[1024, 600], [911, 512]]) {
    await page.setViewportSize({width, height});
    await page.evaluate(() => { changeLook({size: 200, place: 'bottom right'}); showTools(true); });
    const before = await box();
    await page.locator('#movePad').press('ArrowLeft');
    const after = await box();
    assert.equal(after.width, before.width);
    assert.ok(Math.abs(after.x - before.x + 12) < 2, width);
  }
  await page.setViewportSize({width: 1366, height: 768});
  await page.evaluate(() => { showTools(false); changeLook({size: 100, place: 'bottom left'}); });
  await sent(page);
  const start = await box();
  const move = page.locator('#movePad');
  await move.hover();
  await page.mouse.down();
  await move.evaluate(el => {
    const r = el.getBoundingClientRect();
    for (const [type, dx] of [['pointermove', 10], ['pointerup', 30]]) {
      el.dispatchEvent(new PointerEvent(type, {pointerId: 1, clientX: r.x + r.width / 2 + dx, clientY: r.y + r.height / 2}));
    }
  });
  await page.mouse.up();
  assert.ok(Math.abs((await box()).x - start.x - 30) < 2);
  assert.deepEqual(await sent(page), []);
});

test('Escape during a drag also cancels a pending keyboard hold', async t => {
  const {page, holding} = await fullPage(t);
  await page.evaluate(() => $('holdMode').click());
  const hold = page.locator('[data-hold="L2"]');
  for (const before of [true, false]) {
    await hold.focus();
    await sent(page);
    if (before) await page.keyboard.down('Space');
    await page.locator('#movePad').hover();
    await page.mouse.down();
    if (!before) await page.keyboard.down('Space');
    await page.keyboard.press('Escape');
    await page.keyboard.up('Space');
    await page.mouse.up();
    assert.equal(await holding(), 'Held: none');
    assert.ok((await sent(page)).every(m => m.type === 'release_all'));
  }
});

test('portrait Settings stays clear at each corner and the first left-side nudge keeps Settings on the right', async t => {
  const {page} = await fullPage(t);
  for (const [width, height] of [[360,740], [390,844], [480,800]]) {
    await page.setViewportSize({width, height});
    for (const place of places) for (const quick of [false, true]) {
      await page.evaluate(({place, quick}) => { changeLook({place, size: 200}); showTools(true, quick); }, {place, quick});
      assert.ok(await apart(page, '#overlay', '#tools'), [width, height, place, quick].join(' '));
    }
  }
  await page.setViewportSize({width: 1366, height: 768});
  for (const place of ['top left', 'bottom left']) {
    await page.evaluate(place => { changeLook({place, size: 100}); showTools(true); }, place);
    await page.locator('#movePad').press('ArrowRight');
    assert.ok(Math.abs((await page.locator('#overlay').boundingBox()).x - 24) < 2, place);
    assert.ok(await apart(page, '#overlay', '#tools'));
  }
});

test('moving and resizing the floating pad never sends game input, including across controls', async t => {
  const page = await remote(t);
  await page.setViewportSize({width: 1366, height: 768});
  await page.evaluate(() => { showTools(false); scrollTo(0, 0); });
  const box = () => page.locator('#overlay').boundingBox();
  const drag = async (id, dx, dy, cancel = false) => {
    const r = await page.locator(id).boundingBox();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, {steps: 6});
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
  };
  await sent(page);
  const start = await box();
  await drag('#movePad', -420, -140);
  const moved = await box();
  assert.ok(Math.abs(start.x - moved.x - 420) < 3 && Math.abs(start.y - moved.y - 140) < 3);
  await drag('#resizePad', 65, -15);
  const resized = await box();
  assert.ok(resized.width > moved.width + 25 && resized.height > moved.height);
  await drag('#movePad', 50, 70, true);
  assert.deepEqual(await box(), resized);
  await page.locator('#movePad').press('ArrowLeft');
  assert.ok(Math.abs((await box()).x - resized.x + 12) < 2);
  await page.locator('#resizePad').press('ArrowDown');
  assert.ok((await box()).width < resized.width);
  assert.deepEqual(await sent(page), []);
  const saved = await box();
  await page.reload();
  assert.deepEqual(await box(), saved);
  await page.setViewportSize({width: 800, height: 450});
  assert.ok(await inside(page, '#overlay'));
  await page.setViewportSize({width: 1366, height: 768});
  assert.deepEqual(await box(), saved);
  await sent(page);
  await page.locator('#padMenu').click();
  assert.equal(await page.locator('#lookPlace').inputValue(), 'custom');
  await page.locator('#lookSize').press('Home');
  assert.equal(await page.locator('#lookSize').inputValue(), '70');
  await page.locator('#quickClose').click();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'padMenu');
  for (const el of await page.locator('#overlay :is(button, .stick):visible').all()) {
    const r = await el.boundingBox();
    assert.ok(Math.min(r.width, r.height) >= 24, await el.evaluate(e => e.outerHTML));
    assert.ok(await el.evaluate(e => {
      const b = e.getBoundingClientRect();
      return e.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
    }));
  }
  await page.locator('#padMenu').press('Enter');
  await page.locator('#lookReset').click();
  await page.locator('#quickClose').click();
  assert.deepEqual(await box(), start);
  assert.deepEqual(await sent(page), []);
});

test('custom location stays in bounds with Hold, Settings and Assist, and presets clear it', async t => {
  const {page, holding} = await fullPage(t);
  const clear = clearOn(page);
  await page.evaluate(() => { $('holdMode').click(); changeLook({position: {x: .2, y: .7}, size: 100}); });
  await page.locator('[data-hold="L2"]').click();
  assert.equal(await holding(), 'Held: L2');
  await sent(page);
  for (const [width, height] of [[1366, 768], [911, 512], [480, 800], [800, 400], [390, 844]]) {
    await page.setViewportSize({width, height});
    await page.locator('#padMenu').click();
    assert.ok(await apart(page, '#overlay', '#tools'), width + ' settings');
    assert.ok(await clear('#releaseHolds') && await clear('#fullExit'));
    await page.locator('#quickClose').click();
    assert.ok(await inside(page, '#overlay'));
    assert.equal(await holding(), 'Held: L2');
  }
  await page.setViewportSize({width: 1366, height: 768});
  await page.locator('#movePad').press('ArrowUp');
  assert.deepEqual(await sent(page), []);
  const before = await page.locator('#overlay').boundingBox();
  await requestAssist(page, 'waiting', 12);
  assert.deepEqual(await page.locator('#overlay').boundingBox(), before);
  assert.ok(await apart(page, '#overlay', '#assistBox'));
  await page.locator('#releaseHolds').click();
  assert.equal(await holding(), 'Held: none');
  await requestAssist(page, 'idle', 13);
  await page.locator('#padMenu').click();
  await page.locator('#lookPlace').selectOption('top center');
  await page.locator('#quickClose').click();
  assert.ok(await placed(page, 'top center', {x: 0, y: 0, ...page.viewportSize()}));
  assert.equal(await page.evaluate(() => JSON.parse(localStorage['ps5-remote-layout']).look.position), undefined);
});

test('keyboard moves a held pad across the portrait Assist row in both directions', async t => {
  const {page, holding} = await fullPage(t);
  await page.setViewportSize({width: 390, height: 844});
  await page.evaluate(() => { $('holdMode').click(); changeLook({position: {x: .5, y: .9}}); });
  await page.locator('[data-hold="L2"]').click();
  await sent(page);
  await page.locator('#movePad').focus();
  for (const key of ['ArrowUp', 'ArrowDown']) {
    for (let i = 0; i < 60; i++) await page.keyboard.press(key);
    const box = await page.locator('#overlay').boundingBox();
    assert.ok(key === 'ArrowUp' ? box.y < 20 : box.y + box.height > 824, key);
    assert.equal(await holding(), 'Held: L2');
    assert.equal(await page.locator('#padStatus').evaluate(el => getComputedStyle(el).visibility), 'visible');
    assert.match(await page.locator('#padStatus').textContent(), /% down/);
    assert.match(await page.locator('[data-hold="L2"]').evaluate(el => getComputedStyle(el, '::after').content), /✓/);
  }
  assert.deepEqual(await sent(page), []);
  await page.locator('#releaseHolds').click();
  assert.equal(await holding(), 'Held: none');
});

test('a waiting Assist request cannot take a click on the compact menu', async t => {
  const {page} = await fullPage(t);
  let version = 1;
  for (const [width, height] of [[911, 512], [1366, 768], [800, 400]]) {
    await page.setViewportSize({width, height});
    for (const place of places) {
      await page.evaluate(place => changeLook({place}), place);
      await page.locator('#padMenu').click();
      const close = page.locator('#quickClose');
      await close.hover();
      await sent(page);
      await requestAssist(page, 'waiting', version++);
      const target = await close.evaluate(el => {
        const r = el.getBoundingClientRect();
        return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.id;
      });
      assert.equal(target, 'quickClose', place + ' ' + width);
      await page.mouse.down();
      await page.mouse.up();
      assert.deepEqual(await sent(page), []);
      assert.equal(await close.isVisible(), false);
      await requestAssist(page, 'idle', version++);
    }
  }
});

test('pressed and held shape labels contrast with the yellow highlight', async t => {
  const page = await remote(t);
  await page.evaluate(() => showTools(false));
  for (const name of ['CROSS', 'CIRCLE', 'TRIANGLE', 'SQUARE']) {
    const button = page.locator('#overlay [data-b="' + name + '"]');
    await button.hover();
    await page.mouse.down();
    assert.equal(await button.evaluate(el => getComputedStyle(el).color), 'rgb(16, 23, 43)', name);
    await page.mouse.up();
    await button.click({button: 'right'});
    assert.equal(await button.evaluate(el => getComputedStyle(el).color), 'rgb(16, 23, 43)', name);
    await page.locator('#releaseHolds').click();
  }
});

test('controls and grips keep their hit targets at every preset when Assist appears', async t => {
  const {page} = await fullPage(t);
  for (const [width, height] of [[911, 512], [640, 360], [1366, 768], [800, 400], [390, 844], [480, 800], [375, 450], [520, 320], [480, 272]]) {
    await page.setViewportSize({width, height});
    const errors = await page.evaluate(places => {
      const errors = [];
      let version = 1 + (assistView?.version || 0);
      const request = phase => renderAssist({phase, version: version++, title: 'Terraria', message: 'Checking Games', request_id: 'corner'});
      for (const hold of [false, true]) for (const size of [100, 70, 200]) for (const place of places) {
        if ($('holdMode').checked !== hold) $('holdMode').click();
        changeLook({place, size});
        const before = $('overlay').getBoundingClientRect();
        for (const phase of ['waiting', 'active']) {
          request(phase);
          const r = $('overlay').getBoundingClientRect(), b = $('assistBox').getBoundingClientRect();
          if (r.x !== before.x || r.y !== before.y || r.width !== before.width || r.height !== before.height) errors.push('moved');
          if (r.x < b.right && b.x < r.right && r.y < b.bottom && b.y < r.bottom) errors.push('overlap');
          for (const el of document.querySelectorAll('#overlay button, #overlay .stick, #assistControl, #cancelRequest, #fullExit, #fullTools, #releaseHolds')) {
            const box = el.getBoundingClientRect();
            if (!box.width) continue;
            const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            if (!el.contains(hit)) errors.push([place, hold, size, phase, el.id || el.dataset.b || el.dataset.hold, hit?.id]);
          }
        }
        request('idle');
      }
      return errors.slice(0, 6);
    }, places);
    assert.deepEqual(errors, [], width + 'x' + height);
  }
});

test('a quick stick drag always sends where the mouse stopped', async t => {
  const page = await remote(t);
  const pad = page.locator('[data-stick="right"]');
  await pad.hover();
  await page.mouse.down();
  await pad.evaluate(el => {
    const {x, y, width, height} = el.getBoundingClientRect();
    for (const dx of [.67, .83, .995]) el.dispatchEvent(new PointerEvent('pointermove', {pointerId: 1, clientX: x + width * dx, clientY: y + height / 2}));
    el.dispatchEvent(new PointerEvent('pointerup', {pointerId: 2}));  // Another finger lifts.
  });
  await page.waitForTimeout(100);
  const frames = await sent(page);
  assert.deepEqual(frames.map(f => f.phase), ['start', 'move']);
  assert.ok(frames[1].x > .95);
  await page.mouse.up();
  await page.waitForTimeout(100);
  assert.equal((await sent(page)).at(-1).phase, 'end');  // Nothing late moves it again.
});

test('feedback sends only what was written, and only when asked', async t => {
  const page = await remote(t);
  const asked = [];
  await page.context().route('https://github.com/**', route => {
    asked.push(route.request().url());
    return route.fulfill({contentType: 'text/html', body: ''});
  });
  await page.locator('#feedbackOpen').click();
  await page.locator('#feedbackSend').click();
  assert.equal(await page.locator('#feedback').evaluate(el => el.open), true, 'an empty box stays open');
  const words = '跳&?'.repeat(200);
  await page.locator('#feedbackText').fill(words);
  assert.deepEqual(asked, []);
  const [opened] = await Promise.all([page.waitForEvent('popup'), page.locator('#feedbackSend').click()]);
  await opened.waitForLoadState();
  await opened.close();
  assert.equal(asked.length, 1);
  assert.deepEqual([...new URL(asked[0]).searchParams], [['title', 'Feedback'], ['body', words]]);
  assert.ok(encodeURIComponent('跳'.repeat(800)).length < 8000, 'the longest text still fits');
  await page.locator('#feedback').getByRole('button', {name: 'Close'}).click();
  assert.equal(await page.locator('#feedback').evaluate(el => el.open), false);
});

test('feedback opens over full screen, lets go of everything and keeps keys from the game', async t => {
  const {page, full, holding} = await fullPage(t);
  await page.locator('#overlay [data-b="R2"]').click({button: 'right'});
  assert.notEqual(await holding(), 'Held: none');
  await page.locator('#fullTools').click();
  await page.locator('#feedbackOpen').click();
  assert.equal(await holding(), 'Held: none');
  await sent(page);
  await page.locator('#feedbackNote').click();
  await page.evaluate(() => document.activeElement.blur());
  for (const key of ['Enter', 'ArrowUp', 's']) await page.keyboard.press(key);
  assert.deepEqual(await sent(page), []);
  await page.setViewportSize({width: 640, height: 480});
  assert.ok(await inside(page, '#feedback'));
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#feedback').evaluate(el => el.open), false);
  assert.deepEqual(await full(), [true, true], 'Esc closes only the form');
});

// Reuse a screen point, not a locator. A late click goes to whatever replaced the old button.
test('Assist transitions never put a game action under Start or Stop', async t => {
  const page = await videoPage(t, {viewport: {width: 1366, height: 768}});
  await page.evaluate(() => { showTools(false); $('extras').open = false; });
  let version = 0;
  const show = (phase, message) => page.evaluate(view => renderAssist(view),
    {phase, message, title: 'Terraria', request_id: 'test', version: ++version});
  for (const mode of ['floating', 'fixed']) {
    await page.evaluate(mode => { selectMode(mode); changeLook({place: 'bottom right'}); }, mode);
    await show('waiting', 'Turn on Live view at Games, then choose Start Assist.');
    await page.locator('#reviewAssist').click();
    const start = await page.locator('#assistControl').boundingBox();
    const x = Math.round(start.x + start.width * .214), y = Math.round(start.y + 12);
    await sent(page);
    await page.mouse.click(x, y);
    assert.deepEqual((await sent(page)).map(c => c.type), ['assist_start']);
    await show('active', 'Checking Games. Find Terraria one tile to the right.');
    await page.mouse.down({clickCount: 2});
    await page.mouse.up({clickCount: 2});
    assert.deepEqual(await sent(page), [], mode);
    await show('idle', '');
    await page.evaluate(() => changeLook({place: 'top right'}));
    for (const scroll of [0, 250]) {
      await show('active', 'Checking Games. Find Terraria one tile to the right.');
      await page.evaluate(y => scrollTo(0, y), scroll);
      const stop = await page.locator('#assistControl').boundingBox();
      const px = stop.x + stop.width * .55, py = stop.y + stop.height / 2;
      await page.mouse.move(px, py);
      await sent(page);
      await show('ended', 'Assist timed out.');
      await page.mouse.down();
      await page.mouse.up();
      assert.deepEqual(await sent(page), [], mode + ' at ' + scroll);
      await show('idle', '');
    }
  }
});

test('hiding a focused Move grip keeps arrows out of gameplay', async t => {
  const page = await videoPage(t, {viewport: {width: 761, height: 800}});
  await page.evaluate(() => showTools(false));
  await sent(page);
  await page.locator('#movePad').press('ArrowLeft');
  await page.setViewportSize({width: 760, height: 800});
  await page.locator('#movePad').waitFor({state: 'hidden'});
  await page.keyboard.press('ArrowLeft');
  assert.deepEqual(await sent(page), []);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'padMenu');
});

test('a mouse cannot send Home or text during a touch layout edit', async t => {
  const page = await videoPage(t, {hasTouch: true, viewport: {width: 1366, height: 800}});
  await page.evaluate(() => { showTools(false); $('extras').open = false; });
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
  await sent(page);
  for (const grip of ['#movePad', '#resizePad']) {
    const r = await page.locator(grip).boundingBox();
    const point = {x: r.x + r.width / 2, y: r.y + r.height / 2};
    await touch('touchStart', point);
    await touch('touchMove', {...point, x: point.x - 60});
    await page.locator('#standardHome').click();
    assert.ok(await page.evaluate(() => editing?.moved));
    await page.locator('#standardHome').hover();
    await page.mouse.down();
    await touch('touchEnd');
    await page.mouse.up();
    assert.deepEqual(await sent(page), []);
  }
  const editDuringPress = async (selector, keyboard = false) => {
    const r = await page.locator('#movePad').boundingBox();
    const pt = {x: r.x + r.width / 2, y: r.y + r.height / 2};
    if (keyboard) {
      await page.locator(selector).focus();
      await page.keyboard.down('Space');
    } else {
      await page.locator(selector).hover();
      await page.mouse.down();
    }
    await touch('touchStart', pt);
    await touch('touchMove', {...pt, x: pt.x - 60});
    assert.ok(await page.evaluate(() => editing?.moved));
    await touch('touchEnd');
    if (keyboard) await page.keyboard.up('Space');
    else await page.mouse.up();
    assert.deepEqual(await sent(page), [], selector);
  };
  await editDuringPress('#standardHome');
  await editDuringPress('#standardHome', true);
  await page.evaluate(() => { showTools(true); $('typetext').value = 'Offline'; });
  const grip = await page.locator('#movePad').boundingBox();
  await touch('touchStart', {x: grip.x + grip.width / 2, y: grip.y + grip.height / 2});
  await page.locator('#typebtn').click();
  await page.locator('#typebtn').hover();
  await page.mouse.down();
  await touch('touchEnd');
  await page.mouse.up();
  assert.equal(await page.locator('#typetext').inputValue(), 'Offline');
  assert.deepEqual(await sent(page), []);
  await editDuringPress('#typebtn');
  assert.equal(await page.locator('#typetext').inputValue(), 'Offline');
  await page.evaluate(() => showTools(false));
  await page.locator('#standardHome').click();
  assert.deepEqual(await sent(page), ['/api/action/home']);
  await cdp.detach();
});

test('a second touch can release, cancel or stop while the first stays on video', async t => {
  const page = await videoPage(t, {hasTouch: true, isMobile: true, viewport: {width: 1366, height: 768}});
  await page.evaluate(() => { showTools(false); setFull(true); $('holdMode').click(); });
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
  const first = {x: 680, y: 366, id: 1};
  let version = 0;
  for (const order of ['video first', 'control first', 'video lifts first']) {
    await requestAssist(page, 'idle', ++version);
    await page.locator('[data-hold="Up"]').press('Enter');
    for (const [i, selector] of ['#releaseHolds', '#cancelRequest', '#assistControl'].entries()) {
      if (i) await requestAssist(page, i === 1 ? 'waiting' : 'active', ++version);
      const r = await page.locator(selector).boundingBox();
      const control = {x: r.x + r.width / 2, y: r.y + r.height / 2, id: 2};
      const points = order === 'video first' ? [first, control] : [control, first];
      await sent(page);
      await touch('touchStart', points[0]);
      await touch('touchStart', ...points);
      if (order === 'video lifts first') await touch('touchEnd', first);
      await touch('touchEnd', control);
      assert.deepEqual((await sent(page)).map(c => c.type), [i ? 'assist_stop' : 'release_all'], order + selector);
      assert.equal(await page.locator('#held').textContent(), 'Held: none');
      if (order !== 'video lifts first') await touch('touchEnd');
      assert.deepEqual(await sent(page), []);
    }
  }
  await cdp.detach();
});

test('small portrait keeps a usable controller at normal size in both modes', async t => {
  const {page} = await fullPage(t);
  await page.evaluate(() => renderAssist({phase: 'waiting', version: 1, request_id: 'a',
    title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'}));
  for (const [width, height] of [[320, 480], [320, 568], [360, 600], [375, 639]]) {
    await page.setViewportSize({width, height});
    for (const mode of ['floating', 'fixed']) {
      await page.evaluate(mode => { selectMode(mode); changeLook({place: 'bottom right', size: 100}); }, mode);
      assert.ok(await page.locator('#assistStatus').evaluate(el => el.scrollHeight <= el.clientHeight + 1), 'Assist message');
      assert.ok(await apart(page, '#overlay', '#assistBox'));
      assert.ok(await clearOn(page)('#assistControl') && await clearOn(page)('#cancelRequest'));
      for (const selector of ['#overlay [data-b="CROSS"]', '#overlay [data-b="L1"]', '#padMenu']) {
        const r = await page.locator(selector).boundingBox();
        assert.ok(Math.min(r.width, r.height) >= 24, [width, height, mode, selector, r.height].join(' '));
      }
    }
  }
});

test('short portrait keeps the larger controller layout when Click to hold adds rows', async t => {
  const {page} = await fullPage(t);
  await page.setViewportSize({width: 400, height: 500});
  let version = 0;
  for (const mode of ['floating', 'fixed']) {
    await page.evaluate(mode => { selectMode(mode); changeLook({place: 'bottom right', size: 100}); }, mode);
    for (const hold of [false, true, false]) {
      await page.evaluate(hold => { if ($('holdMode').checked !== hold) $('holdMode').click(); }, hold);
      for (const phase of ['idle', 'waiting']) {
        await requestAssist(page, phase, ++version);
        if (phase === 'waiting') {
          assert.ok(await apart(page, '#overlay', '#assistBox'));
          assert.ok(await clearOn(page)('#assistControl') && await clearOn(page)('#cancelRequest'));
        }
        const targets = ['#overlay [data-b="CROSS"]', '#overlay [data-b="L1"]', '#padMenu'];
        if (hold) targets.push('[data-hold="Up"]');
        for (const selector of targets) {
          const r = await page.locator(selector).boundingBox();
          assert.ok(Math.min(r.width, r.height) >= 24, [mode, hold, phase, selector, r.height].join(' '));
          assert.ok(await page.locator(selector).evaluate(el => {
            const r = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
          }), selector);
        }
      }
    }
  }
});

test('progress, timeout and a replacement keep the old Stop area safe', async t => {
  const page = await videoPage(t, {viewport: {width: 1280, height: 720}});
  let version = 0;
  const show = (phase, message, request_id = 'A') => page.evaluate(view => renderAssist(view),
    {phase, message, request_id, version: ++version, title: 'Terraria'});
  for (const [width, height, scroll, side] of [
    [320, 568, 0, false], [320, 568, 15, false], [412, 500, 0, false], [1280, 720, 0, true],
  ]) {
    await page.setViewportSize({width, height});
    if (side) await page.evaluate(() => { showLayout('right'); $('holdMode').click(); });
    else await page.evaluate(() => changeLook({place: 'top right'}));
    await page.evaluate(() => { showTools(false); $('extras').open = false; });
    await show('active', 'Checking Games. Find Terraria one tile to the right.');
    await page.evaluate(y => scrollTo(0, y), scroll);
    const stop = page.locator('#assistControl');
    const r = await stop.boundingBox();
    const x = side ? 943 : r.x + r.width * .6, y = side ? 671 : r.y + r.height * .15;
    const atStop = () => stop.evaluate((el, point) => el.contains(document.elementFromPoint(...point)), [x, y]);
    assert.ok(await atStop(), 'original Stop target ' + width);
    await page.mouse.move(x, y);
    await sent(page);
    await show('active', 'Moving right once.');
    assert.ok(await atStop(), 'progress ' + width);
    if (side) {
      await page.mouse.down();
      await page.mouse.up();
      assert.deepEqual((await sent(page)).map(c => c.type), ['assist_stop']);
    }
    await show('ended', 'Assist timed out.');
    assert.ok(await atStop(), 'Dismiss ' + width);
    await show('waiting', 'Turn on Live view at Games, then choose Start Assist.', 'B');
    await page.mouse.down();
    await page.mouse.up();
    const commands = await sent(page);
    for (const c of commands) assert.deepEqual([c.type, c.request_id], ['assist_stop', 'B'], 'replacement ' + width);
    await show('idle', '');
  }
});

test('a replacement timeout and a repeated Dismiss cannot click through to Home', async t => {
  const page = await videoPage(t, {viewport: {width: 1280, height: 720}});
  let version = 0;
  const show = (phase, request_id, message) => page.evaluate(view => renderAssist(view),
    {phase, request_id, message, version: ++version, title: 'Terraria'});
  for (const action of ['timeout', 'idle', 'dismiss', 'keyboard dismiss', 'dismiss then replace']) {
    await show('idle', '', '');
    await page.evaluate(side => {
      showTools(false);
      $('extras').open = false;
      if (side) { showLayout('right'); if (!$('holdMode').checked) $('holdMode').click(); }
      scrollTo(0, 0);
    }, action !== 'timeout');
    await show('active', 'A', 'Checking Games. Find Terraria one tile to the right.');
    await show('ended', 'A', 'Assist timed out.');
    const replacement = () => show('waiting', 'B', 'Turn on Live view at Games, then choose Start Assist.');
    if (action === 'timeout') await replacement();
    const r = await page.locator('#assistControl').boundingBox();
    const x = action === 'timeout' ? r.x + r.width / 2 : 943;
    const y = action === 'timeout' ? r.y + r.height / 2 : 671;
    await page.mouse.move(x, y);
    assert.equal(await page.evaluate(({x,y}) => document.elementFromPoint(x,y).id, {x,y}), 'assistControl');
    await sent(page);
    if (action === 'timeout') {
      const panel = page.locator('#assistBox');
      const before = await panel.boundingBox();
      await show('ended', 'B', 'Assist timed out.');
      assert.deepEqual(await panel.boundingBox(), before);
    } else if (action === 'idle') {
      await show('idle', '', '');
    } else if (action === 'keyboard dismiss') {
      await page.locator('#assistControl').press('Enter');
      assert.ok(await page.locator('#assistBox').isHidden());
    } else {
      await page.mouse.down();
      await page.mouse.up();
      assert.ok(await page.locator('#assistBox').isHidden());
      if (action === 'dismiss then replace') await replacement();
    }
    await page.mouse.down();
    await page.mouse.up();
    assert.deepEqual(await sent(page), [], action);
    if (action === 'dismiss' || action === 'idle') {
      await page.mouse.move(1, 1);
      await page.mouse.click(x, y);
      assert.deepEqual(await sent(page), ['/api/action/home'], 'a deliberate return still works');
    }
  }
});

test('a parked mouse cannot send Home when Dismiss or a reconnect uncovers it', async t => {
  const page = await videoPage(t, {viewport: {width: 320, height: 568}});
  await page.evaluate(() => { showTools(false); $('extras').open = false; scrollTo(0, 0); });
  let version = 0;
  for (const reason of ['idle', 'dismiss']) {
    await page.mouse.move(1, 1);
    await requestAssist(page, 'active', ++version);
    const r = await page.locator('#assistControl').boundingBox();
    const x = r.x + r.width * .6, y = r.y + r.height * .15;
    await page.mouse.move(x, y);
    await sent(page);
    if (reason === 'idle') await requestAssist(page, 'idle', ++version);
    else {
      await requestAssist(page, 'ended', ++version);
      await page.mouse.click(x, y);
    }
    assert.ok(await page.locator('#assistBox').isHidden());
    await page.mouse.click(x, y);
    assert.deepEqual(await sent(page), [], reason);
  }
});

test('a repeat on a dismissed request cannot start the next one on a small screen', async t => {
  const page = await videoPage(t, {hasTouch: true, viewport: {width: 320, height: 480}});
  await page.evaluate(() => { showTools(false); setFull(true); });
  let version = 0;
  for (const type of ['mouse', 'touch']) {
    await requestAssist(page, 'active', ++version);
    await requestAssist(page, 'ended', ++version);
    const r = await page.locator('#assistControl').boundingBox();
    const x = r.x + r.width / 4, y = r.y + r.height / 2;
    const tap = () => type === 'mouse' ? page.mouse.click(x, y) : page.touchscreen.tap(x, y);
    await tap();
    assert.ok(await page.locator('#assistBox').isHidden());
    await page.evaluate(version => renderAssist({phase: 'waiting', request_id: 'B', version,
      title: 'Terraria', message: 'Turn on Live view at Games, then choose Start Assist.'}), ++version);
    await sent(page);
    await tap();
    assert.deepEqual(await sent(page), [], type);
    if (type === 'mouse') await page.mouse.move(1, 1);
    else await page.touchscreen.tap(1, 1);
    await tap();
    const commands = await sent(page);
    assert.deepEqual(commands.filter(c => c.type !== 'release_all').map(c => [c.type, c.request_id]),
      [['assist_start', 'B']], type);
  }
});

test('reconnect cannot turn a held finger or hovering pen over Stop into Home', async t => {
  const page = await videoPage(t, {hasTouch: true, viewport: {width: 1280, height: 720}});
  await page.evaluate(() => {
    showTools(false); $('extras').open = false; showLayout('right'); $('holdMode').click(); scrollTo(0, 0);
  });
  const cdp = await page.context().newCDPSession(page);
  const x = 943, y = 671;
  const pen = type => cdp.send('Input.dispatchMouseEvent', {type, x, y, pointerType: 'pen',
    button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1});
  for (const type of ['touch', 'pen']) {
    await page.evaluate(() => renderAssist({phase: 'active', request_id: 'A', version: 1, title: 'Terraria'}));
    const count = await page.evaluate(() => { sockets.at(-1).close(); return sockets.length; });
    await page.waitForFunction(n => sockets.length > n, count);
    assert.equal(await page.evaluate(([x,y]) => document.elementFromPoint(x,y).id, [x,y]), 'assistControl');
    await sent(page);
    if (type === 'touch') await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x,y}]});
    else await pen('mouseMoved');
    await page.evaluate(() => sockets.at(-1).onmessage({data: JSON.stringify({
      type: 'assist', view: {phase: 'idle', version: 0, request_id: null, title: '', message: ''}})}));
    assert.equal(await page.evaluate(([x,y]) => document.elementFromPoint(x,y).dataset.act, [x,y]), 'home');
    if (type === 'touch') await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    else { await pen('mousePressed'); await pen('mouseReleased'); }
    assert.deepEqual(await sent(page), [], type);
  }
  await cdp.detach();
});

test('a deliberate Disconnect survives a touch edit on either grip', async t => {
  for (const selector of ['#movePad', '#resizePad']) {
    const page = await videoPage(t, {hasTouch: true, viewport: {width: 1366, height: 900}});
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
    await page.evaluate(() => { showTools(false); $('extras').open = false; });
    await page.locator('#overlay [data-b="R1"]').click({button: 'right'});
    assert.equal(await page.locator('#held').textContent(), 'Held: R1');
    await page.evaluate(() => { showTools(true); $('extras').open = true; });
    const disconnect = page.locator('[data-act="disconnect"]');
    await disconnect.hover();
    const r = await page.locator(selector).boundingBox();
    const pt = {x: r.x + r.width / 2, y: r.y + r.height / 2};
    await sent(page);
    await page.mouse.down();
    await touch('touchStart', pt);
    await touch('touchMove', {...pt, x: pt.x - 60});
    assert.ok(await page.evaluate(() => editing?.moved), selector);
    await touch('touchEnd');
    await page.mouse.up();
    const commands = await sent(page);
    assert.equal(commands.filter(c => c === '/api/action/disconnect').length, 1, selector);
    assert.ok(commands.some(c => c.type === 'release_all'));
    assert.equal(await page.locator('#held').textContent(), 'Held: none');
    assert.equal(await page.locator('#live').isChecked(), false);
    await cdp.detach();
    await page.close();
  }
});

test('a touch release cannot open Settings behind a disappearing Release all', async t => {
  const page = await videoPage(t, {hasTouch: true, isMobile: true, viewport: {width: 500, height: 400}});
  await page.evaluate(() => {
    showTools(false); setFull(true); changeLook({place: 'top right'});
    toggleHold('L2'); showHolds();
    window.strayClicks = [];
    document.addEventListener('click', e => {
      if (!$('releaseHolds').contains(e.target)) strayClicks.push(e.target.id);
    }, true);
  });
  const r = await page.locator('#releaseHolds').boundingBox();
  await sent(page);
  await page.touchscreen.tap(r.x + r.width * .9, r.y + r.height * .8);
  assert.deepEqual((await sent(page)).map(c => c.type), ['release_all']);
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  assert.deepEqual(await page.evaluate(() => strayClicks), []);
  assert.ok(await page.locator('#tools').isHidden());
  await page.locator('#fullTools').tap();
  assert.ok(await page.locator('#tools').isVisible());
});

test('Disconnect works with the right mouse button still down on a held input', async t => {
  const page = await videoPage(t, {viewport: {width: 1366, height: 900}});
  await page.locator('#overlay [data-b="R1"]').hover();
  await page.mouse.down({button: 'right'});
  assert.equal(await page.locator('#held').textContent(), 'Held: R1');
  await sent(page);
  await page.locator('[data-act="disconnect"]').hover();
  await page.mouse.down({button: 'left'});
  await page.mouse.up({button: 'left'});
  await page.mouse.up({button: 'right'});
  const commands = await sent(page);
  assert.equal(commands.filter(c => c === '/api/action/disconnect').length, 1);
  assert.ok(commands.some(c => c.type === 'release_all'));
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  assert.equal(await page.locator('#live').isChecked(), false);
});

test('short portrait centers keep Assist readable with Hold and preserve game targets', async t => {
  const {page} = await fullPage(t);
  const clear = clearOn(page);
  let version = 0;
  await page.evaluate(() => $('holdMode').click());
  for (const [width, height] of [[360, 476], [400, 500]]) {
    await page.setViewportSize({width, height});
    for (const mode of ['floating', 'fixed']) for (const place of centers) {
      await page.evaluate(({mode, place}) => {
        selectMode(mode);
        changeLook({place, size: 100});
      }, {mode, place});
      const before = await page.locator('#overlay').boundingBox();
      assert.ok(await placed(page, place, {x: 0, y: 0, width, height}));
      for (const phase of ['waiting', 'active']) {
        await requestAssist(page, phase, ++version, 'Turn on Live view at Games, then choose Start Assist.');
        const box = await page.locator('#assistBox').boundingBox();
        assert.ok(box.width >= 144, [width, height, mode, place, box.width].join(' '));
        assert.ok(await inside(page, '#assistBox') && await apart(page, '#overlay', '#assistBox'));
        assert.deepEqual(await page.locator('#overlay').boundingBox(), before);
        const cross = await page.locator('#overlay [data-b="CROSS"]').boundingBox();
        assert.ok(cross.width >= (width === 400 ? 26 : 22));
        assert.ok(await page.evaluate(({x, y, width, height}) =>
          document.elementFromPoint(x + width / 2, y + height / 2)?.closest('#overlay [data-b="CROSS"]') != null, cross));
        for (const id of ['#assistControl', '#fullTools', '#fullExit']) assert.ok(await clear(id), id);
        if (phase === 'waiting') {
          assert.ok(await clear('#cancelRequest') && await clear('#releaseHolds'));
          assert.ok(await apart(page, '#assistBox', '#holdBar'));
          assert.ok(await page.locator('#assistStatus').evaluate(el => el.scrollHeight <= el.clientHeight + 1));
        }
      }
      await requestAssist(page, 'idle', ++version);
    }
  }
});

test('closing the controller menu brings the whole Release all bar back on a scrolled tablet', async t => {
  const page = await remote(t, {hasTouch: true, isMobile: true, viewport: {width: 800, height: 800}});
  await page.evaluate(() => {
    showTools(false);
    changeLook({place: 'bottom right'});
  });
  await page.locator('#padMenu').tap();
  await page.locator('#holdMode').check();
  await page.evaluate(() => {
    const top = $('releaseHolds').getBoundingClientRect().top;
    scrollBy(0, top + 24);
  });
  assert.ok(await page.locator('#releaseHolds').evaluate(el => el.getBoundingClientRect().top < 0));
  await page.locator('#quickClose').tap();
  assert.deepEqual(await sent(page), []);
  assert.ok(await inside(page, '#holdBar'));
  assert.ok(await clearOn(page)('#releaseHolds'));
  await page.locator('[data-hold="Right"]').tap();
  assert.equal(await page.locator('#held').textContent(), 'Held: Move Right');
  await page.locator('#releaseHolds').tap();
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  await isNeutral(page);
});

test('hold feedback changes contrast immediately and clears before sending even during video fallback', async t => {
  const page = await videoPage(t, {hasTouch: true, isMobile: true, viewport: {width: 412, height: 864}});
  await page.evaluate(() => {
    showTools(false);
    setFull(true);
    $('holdMode').click();
    const right = document.querySelector('[data-hold="Right"]');
    const cross = document.querySelector('#overlay [data-b="CROSS"]');
    const colors = el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor];
    window.feedbackColors = [];
    right.addEventListener('click', () => feedbackColors.push(colors(right), colors($('releaseHolds'))));
    cross.addEventListener('pointerdown', () => feedbackColors.push(colors(cross)));
    window.neutral = () => [$('held').textContent, right.ariaPressed, document.querySelector('[data-stick="left"] .knob').style.transform];
    window.releases = [];
    const send = ws.send.bind(ws);
    ws.send = data => {
      if (JSON.parse(data).type === 'release_all') releases.push(neutral());
      send(data);
    };
    commands.length = 0;
  });
  await page.locator('[data-hold="Right"]').tap();
  await page.locator('#overlay [data-b="CROSS"]').tap();
  const box = await page.locator('#releaseHolds').boundingBox();
  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x: box.x + box.width / 2, y: box.y + box.height / 2}]});
  await page.evaluate(() => { clearInterval(feeding); decoder.error(new Error('interrupted')); });
  await touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
  await page.locator('#screen').waitFor({state: 'visible'});
  const empty = ['Held: none', 'false', ''];
  assert.deepEqual(await page.evaluate(() => releases), [empty, empty]);
  assert.deepEqual(await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(neutral())))), empty);
  assert.deepEqual((await sent(page)).map(m => m.type), ['stick', 'button', 'button', 'release_all', 'release_all']);
  const ink = 'rgb(16, 23, 43)', gold = 'rgb(255, 220, 155)';
  assert.deepEqual(await page.evaluate(() => feedbackColors), [[ink, gold], [ink, 'rgb(242, 184, 75)'], [ink, gold]]);
});

test('custom positions keep both replacement Assist buttons clear in short portrait', async t => {
  const {page} = await fullPage(t);
  await page.setViewportSize({width: 400, height: 500});
  await page.evaluate(() => {
    $('holdMode').click();
    changeLook({place: 'bottom center'});
  });
  await page.locator('#movePad').press('ArrowUp');
  await page.evaluate(() => {
    renderAssist({phase: 'ended', request_id: 'old', version: 1, title: 'Terraria', message: 'Done'});
    renderAssist({phase: 'waiting', request_id: 'next', version: 2, title: 'Terraria',
      message: 'Turn on Live view at Games, then choose Start Assist.'});
  });
  for (const [width, height] of [[400, 500], [360, 476]]) {
    await page.setViewportSize({width, height});
    for (const open of [false, true]) {
      await page.evaluate(open => {
        if (open) placePad(0, .9);
        showTools(open, true);
      }, open);
      assert.ok(await apart(page, '#assistBox', '#holdBar'));
      assert.ok(await apart(page, '#assistBox', '#overlay'));
      assert.ok(await page.locator('#assistBox').evaluate(el => el.scrollHeight <= el.clientHeight + 1));
      for (const id of ['#cancelRequest', '#assistControl']) {
        assert.ok(await clearOn(page)(id), id);
        const box = await page.locator(id).boundingBox();
        assert.ok(box.width >= 44 && box.height >= 44);
      }
    }
  }
});

test('closing Settings waits for the held stick before scrolling Release all into view', async t => {
  const page = await remote(t, {hasTouch: true, isMobile: true, viewport: {width: 800, height: 800}});
  await page.evaluate(() => {
    showTools(false);
    changeLook({place: 'bottom right'});
  });
  await page.locator('#padMenu').tap();
  await page.locator('#holdMode').check();
  await page.evaluate(() => scrollBy(0, $('releaseHolds').getBoundingClientRect().top + 24));
  const stick = await page.locator('#overlay [data-stick="right"]').boundingBox();
  const at = {x: stick.x + stick.width / 2, y: stick.y + stick.height / 2};
  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [at]});
  await page.evaluate(() => $('quickClose').click());
  await touch.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{...at, x: at.x + 1}]});
  await page.waitForFunction(() => commands.some(m => m.phase === 'move'));
  await touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
  const events = await sent(page);
  assert.deepEqual(events.map(m => m.phase), ['start', 'move', 'end']);
  assert.ok(Math.abs(events[1].y) < .05 && Math.abs(events[1].x) < .1, JSON.stringify(events));
  assert.ok(await inside(page, '#holdBar'));
  await isNeutral(page);
});

test('short portrait Stop stays under the finger while Assist progress changes', async t => {
  const page = await videoPage(t, {hasTouch: true, isMobile: true});
  const touch = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    showTools(false);
    setFull(true);
    $('holdMode').click();
  });
  let version = 0;
  for (const [width, height] of [[360, 476], [400, 500]]) {
    await page.setViewportSize({width, height});
    for (const place of centers) {
      await page.evaluate(place => changeLook({place}), place);
      await requestAssist(page, 'active', ++version, 'Checking Games. Find Terraria one tile to the right.');
      const stop = page.locator('#assistControl');
      const before = await stop.boundingBox();
      await sent(page);
      await touch.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [
        {x: before.x + before.width / 2, y: before.y + before.height * .8},
      ]});
      await requestAssist(page, 'active', ++version, 'Moving right once.');
      await touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      assert.deepEqual((await sent(page)).map(m => m.type), ['assist_stop']);
      assert.deepEqual(await stop.boundingBox(), before);
    }
  }
});

test('short portrait Release all stays still as the list of holds grows', async t => {
  const {page} = await fullPage(t);
  await page.evaluate(() => $('holdMode').click());
  for (const [width, height] of [[325, 476], [340, 476], [360, 476], [400, 500]]) {
    await page.setViewportSize({width, height});
    for (const place of centers) {
      await page.evaluate(place => changeLook({place}), place);
      assert.ok(await apart(page, '#fullBar', '#holdBar'));
      const release = page.locator('#releaseHolds');
      const before = await release.boundingBox();
      await page.evaluate(() => {
        for (const name of ['Up', 'CROSS', 'CIRCLE', 'SQUARE', 'L1', 'TRIANGLE', 'L2', 'R1', 'R2']) {
          document.querySelector(`[data-hold="${name}"]`).click();
        }
      });
      assert.equal(await page.locator('#held').textContent(), 'Held: Move Up, CROSS, CIRCLE, SQUARE, L1, TRIANGLE, L2, R1, R2');
      assert.ok(await page.locator('#held').evaluate(el => el.scrollHeight <= el.clientHeight + 1));
      assert.deepEqual(await release.boundingBox(), before);
      assert.ok(await clearOn(page)('#releaseHolds'));
      await release.click();
      await isNeutral(page);
    }
  }
});
