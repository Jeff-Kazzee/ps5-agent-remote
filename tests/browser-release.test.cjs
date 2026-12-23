// See tests/README.md for the pinned Playwright setup and Chrome requirement.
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
  await page.locator('.remote [data-b="R2"]').hover();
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

async function requestAssist(page, phase = 'active', version = 1) {
  await page.evaluate(({phase,version}) => {
    sockets[0].onmessage({data: JSON.stringify({type:'assist', view:{
      phase, version, title:'Terraria', message:'Checking Games', request_id:'visible-id',
    }})});
  }, {phase,version});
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
  await page.locator('.remote [data-b="L1"]').hover();
  await page.mouse.down();
  await page.evaluate(() => {
    releaseLocalInputs();
    document.querySelector('.remote [data-b="L1"]').remove();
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

test('old pointer events do not cancel a fresh hold or drag', async t => {
  const page = await remote(t);
  await page.evaluate(() => {
    const stick = document.querySelector('[data-stick="left"]');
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
  const cross = page.locator('.remote [data-b="CROSS"]');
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
  await page.locator('.remote [data-b="CROSS"]').click();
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
    ['Up','Down','Left','Right','L1','R1','L2','R2']);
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
  assert.deepEqual((await sent(page)).map(c => c.type), ['assist_start']);
});

test('an active Standard drag cannot leave a phantom fixed direction', async t => {
  const page = await remote(t);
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
async function videoPage(t) {
  const page = await remote(t);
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
    const names = await page.locator('#standard [data-b]').evaluateAll(els => els.map(el => el.dataset.b).sort());
    await page.locator('[data-layout="' + side + '"]').click();
    const shown = await page.locator('[data-b]:visible').evaluateAll(els => els.map(el => el.dataset.b).sort());
    assert.deepEqual(shown, names);
    await page.locator('#holdMode').check();
    await page.locator('#mousePlay').check();
    await page.locator('#gameSetup').selectOption('gta6');
    await page.evaluate(() => scrollTo(0, 0));
    for (const control of await page.locator('[data-b]:visible, [data-stick], [data-hold], #live, #releaseHolds').all()) {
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
    assert.equal(await page.locator('#standard [data-stick]:visible').count(), 2);
  });
}

async function playPage(t, setup = 'gta6') {
  const page = await videoPage(t);
  await page.setViewportSize({width: 1366, height: 1000});
  await page.locator('[data-layout="right"]').click();
  await page.locator('#mousePlay').check();
  await page.locator('#gameSetup').selectOption(setup);
  await sent(page);
  const held = want => page.waitForFunction(want => $('screenbox').classList.contains('captured') === want, want);
  // While the browser holds the pointer, a mouse only reports how far it moved.
  const move = async (x, y) => {
    await page.evaluate(([x, y]) => $('screenbox').dispatchEvent(
      new MouseEvent('mousemove', {movementX: x, movementY: y})), [x, y]);
    await page.waitForTimeout(60);
  };
  const start = async () => {
    await page.locator('#screenbox').click({position: {x: 60, y: 60}});
    await held(true);
    await move(500, 500);  // The jump to the picture must not turn the camera.
  };
  const press = async button => {
    await page.mouse.down({button}); await page.mouse.up({button});
    await page.waitForTimeout(60);
  };
  const click = () => press('left');
  const roll = async y => { await page.mouse.wheel(0, y); await page.waitForTimeout(400); };
  const mode = () => page.locator('#playMode').textContent();
  const labels = () => page.locator('#ring g').evaluateAll(all => all.map(g =>
    [...g.querySelectorAll('text')].map(el => el.textContent).join(' ')));
  // Open the ring, point at each name in turn and click it.
  const choose = async (...names) => {
    await press('right');
    for (const name of names) {
      const all = await labels(), angle = all.indexOf(name) / all.length * 2 * Math.PI;
      assert.ok(all.includes(name), name + ' in ' + all);
      await move(Math.sin(angle) * 40, -Math.cos(angle) * 40);
      assert.equal(await mode(), name);
      await click();
    }
  };
  const free = async () => { await choose('Free mouse'); await held(false); };
  return {page, held, free, move, start, click, press, roll, mode, labels, choose};
}
const plain = messages => messages.map(({seq, ...rest}) => rest);
const last = (messages, stick) => messages.filter(m => m.stick === stick).at(-1);
const buttons = messages => messages.filter(m => m.button).map(m => [m.button, m.action]);

test('Mouse play walks and turns the camera together, with nothing to switch', async t => {
  const {page, free, move, start, click, mode} = await playPage(t);
  await start();
  assert.deepEqual(await sent(page), [], 'taking the mouse pushes nothing');
  assert.equal(await mode(), 'ON FOOT');
  await move(40, 20);
  await page.waitForTimeout(900);
  let now = await sent(page);
  assert.equal(last(now, 'left'), undefined, 'a crooked turn starts no walk');
  assert.deepEqual([now[0].stick, now[0].phase, now.at(-1).phase], ['right', 'start', 'end']);
  assert.ok(now.slice(0, -1).every(m => m.x >= 0.35 && m.x <= 1 && m.y === 0), JSON.stringify(now));
  await move(-9000, 0);  // A wild flick must not leave the camera spinning.
  await page.waitForTimeout(1200);
  now = await sent(page);
  assert.ok(now[0].x < 0 && now[0].x >= -1);
  assert.equal(now.at(-1).phase, 'end');
  await move(10, -200);
  now = await sent(page);
  assert.deepEqual([last(now, 'left').x, last(now, 'left').y], [0, -1]);
  assert.equal(last(now, 'right'), undefined, 'a crooked push does not turn');
  await move(40, 30);
  now = await sent(page);
  assert.equal(last(now, 'left'), undefined, 'the walk goes on while the view turns');
  assert.ok(last(now, 'right').x > 0.35);
  await page.waitForTimeout(600);
  await sent(page);
  await move(0, 80);
  await move(0, 80);
  assert.deepEqual(plain(await sent(page)), [{type: 'stick', stick: 'left', phase: 'end', x: 0, y: 0}],
    'one long pull back stops, and only stops');
  await page.waitForTimeout(400);
  await move(0, 70);
  assert.equal(last(await sent(page), 'left').y, 1, 'a new pull backs up');
  await click();
  assert.equal(last(await sent(page), 'left').phase, 'end');
  await move(0, -70);
  await sent(page);
  await free();
  assert.deepEqual(plain(await sent(page)), [{type: 'stick', stick: 'left', phase: 'end', x: 0, y: 0}]);
});

test('Mouse play jumps and sprints with the wheel, without stopping', async t => {
  const {page, move, start, click, roll, mode, choose} = await playPage(t);
  await start();
  await move(0, -70);
  await sent(page);
  await roll(100);
  assert.equal(await mode(), 'SPRINT');
  assert.deepEqual(plain(await sent(page)), Array(2).fill({type: 'button', button: 'L3', action: 'tap'}));
  await page.mouse.wheel(0, -100);  // One roll reports many steps, and is still one jump.
  await roll(-100);
  assert.equal(await mode(), 'SPRINT');
  assert.deepEqual(plain(await sent(page)), [{type: 'button', button: 'CROSS', action: 'tap'}]);
  await roll(100);
  assert.equal(await mode(), 'ON FOOT');
  assert.deepEqual((await sent(page)).map(m => [m.stick, m.phase]), [['left', 'end'], ['left', 'start']]);
  await roll(100);
  assert.deepEqual(buttons(await sent(page)), [['L3', 'tap'], ['L3', 'tap']]);
  await click();
  assert.equal(await mode(), 'ON FOOT', 'stopping ends the sprint');
  await choose('More', 'Driving');
  await sent(page);
  await roll(-100);
  assert.deepEqual(await sent(page), [], 'the wheel does nothing in a car');
});

test('Mouse play aims, shoots and punches without holding anything', async t => {
  const {page, free, move, start, click, press, roll, mode, choose} = await playPage(t);
  await start();
  await move(0, -70);
  await sent(page);
  await choose('Aim gun');
  assert.equal(await mode(), 'AIM');
  let now = await sent(page);
  assert.equal(last(now, 'left').phase, 'end', 'aiming stops the walk');
  assert.deepEqual(buttons(now), [['L2', 'press']]);
  await move(20, 20);
  now = await sent(page);
  assert.ok(last(now, 'right').x > 0.2 && last(now, 'right').y > 0.2 && !last(now, 'left'));
  await click();
  await page.waitForTimeout(500);
  assert.deepEqual(buttons(await sent(page)), [['R2', 'press'], ['R2', 'release']], 'one click is one burst');
  await roll(-100);
  await roll(100);
  assert.deepEqual(buttons(await sent(page)), [['TRIANGLE', 'tap'], ['R1', 'tap']]);
  await free();
  assert.deepEqual(buttons(await sent(page)), [['L2', 'release']]);
  await start();
  await choose('Fight');
  assert.equal(await mode(), 'FISTS');
  await move(0, -70);
  await click();
  now = await sent(page);
  assert.equal(last(now, 'left').y, -1);
  assert.deepEqual(buttons(now), [['SQUARE', 'tap']], 'with L2 down the game does not punch');
  await move(70, 0);
  assert.ok(last(await sent(page), 'right').x > 0, 'the view turns as in walking');
  await page.mouse.wheel(0, -100); await page.waitForTimeout(300);
  assert.deepEqual(buttons(await sent(page)), [['CROSS', 'press']]);
  await page.waitForTimeout(900);
  assert.deepEqual(buttons(await sent(page)), [['CROSS', 'release']], 'one roll is one block');
  await roll(100);
  assert.deepEqual(buttons(await sent(page)), [['CROSS', 'tap']]);
  await press('middle');
  assert.equal(await mode(), 'ON FOOT');
  assert.equal(last(await sent(page), 'left').phase, 'end');
  await press('middle');
  assert.equal(await mode(), 'FISTS', 'a wheel click fights the way the player last chose');
  await page.mouse.wheel(0, -100); await page.waitForTimeout(100);
  await sent(page);
  await page.keyboard.press('Escape');
  assert.equal((await sent(page)).at(-1).type, 'release_all');
});

test('Mouse play drives with steering and gas together, then stops on a click', async t => {
  const {page, held, free, move, start, click, press, mode, choose} = await playPage(t);
  await start();
  await choose('More', 'Driving');
  assert.equal(await mode(), 'DRIVING');
  assert.deepEqual(await sent(page), [], 'correcting the page presses nothing');
  await move(60, -40);
  let now = await sent(page);
  assert.ok(last(now, 'left').x > 0.2 && last(now, 'left').x < 1 && last(now, 'left').y === 0);
  const gas = now.find(m => m.button);
  assert.ok(gas.button === 'R2' && gas.action === 'press' && gas.force > 0.3 && gas.force < 1);
  await move(0, -100);
  assert.deepEqual(plain(await sent(page)).filter(m => m.button), [{type: 'button', button: 'R2', action: 'adjust', force: 1}]);
  await page.waitForTimeout(3000);
  now = await sent(page);
  assert.equal(last(now, 'left').phase, 'end', 'the wheel eases back to straight');
  assert.ok(now.length > 5, 'and not all at once');
  assert.deepEqual(buttons(now), [], 'while the gas stays');
  await press('middle');
  assert.equal(await mode(), 'LOOK');
  await move(40, 40);
  now = await sent(page);
  assert.ok(last(now, 'right').x > 0 && last(now, 'right').y > 0 && !last(now, 'left'));
  assert.deepEqual(buttons(now), [], 'looking around keeps the gas');
  await page.waitForTimeout(1800);
  assert.equal(await mode(), 'DRIVING', 'steering comes back by itself');
  await sent(page);
  await move(0, 140);
  assert.deepEqual(buttons(await sent(page)), [['R2', 'release'], ['L2', 'press']]);
  await move(0, -140);
  await sent(page);
  await click();
  assert.deepEqual(buttons(await sent(page)), [['R1', 'press'], ['R2', 'release']]);
  await page.waitForTimeout(1100);
  assert.deepEqual(buttons(await sent(page)), [['R1', 'release']]);
  await move(0, 70);
  await sent(page);
  await click();
  assert.deepEqual(buttons(await sent(page)), [['R1', 'press'], ['L2', 'release']], 'the brake pedal would reverse faster');
  await move(0, -70);
  assert.deepEqual(buttons(await sent(page)), [['R1', 'release'], ['R2', 'press']], 'a pedal ends the stop early');
  await free();
  assert.deepEqual(buttons(await sent(page)), [['R2', 'release']]);
  assert.match(await mode(), /drive/);
  await start();
  await choose('More', 'On foot');
  assert.equal(await mode(), 'ON FOOT');
  await held(true);
});

test('A right-click opens a wheel of buttons, and the mouse never lets go', async t => {
  const {page, held, move, start, click, press, roll, mode, labels, choose} = await playPage(t);
  await start();
  await move(0, -70);
  await sent(page);
  await press('right');
  await held(true);
  assert.deepEqual(await labels(), ['Get in', 'Use △', 'Weapons', 'Fight', 'Pause', 'Free mouse', 'Aim gun', 'More']);
  assert.equal(await mode(), 'Get in');
  const [screen, ring] = [await page.locator('#screenbox').boundingBox(), await page.locator('#ring').boundingBox()];
  assert.ok(ring.height > screen.height * 0.85 && ring.y >= screen.y && ring.y + ring.height <= screen.y + screen.height);
  await roll(-100);
  assert.equal(await mode(), 'More', 'rolling goes round it too');
  await move(100, 0);
  assert.equal(await mode(), 'Weapons');
  await move(-90, 0);
  assert.equal(await mode(), 'Aim gun', 'turning back works at once');
  assert.deepEqual(await sent(page), [], 'the walk goes on and nothing is pressed yet');
  await press('right');
  assert.equal(await mode(), 'ON FOOT', 'a second right-click closes it');
  await choose('Use △');
  assert.deepEqual(plain(await sent(page)), [{type: 'button', button: 'TRIANGLE', action: 'tap'}], 'using something leaves the walk alone');
  for (const [name, one, two] of [['Focus', 'L3', 'R3'], ['L1+R1', 'L1', 'R1']]) {
    await choose('More', name);
    await page.waitForTimeout(250);
    assert.deepEqual(buttons(await sent(page)), [[one, 'press'], [two, 'press'], [one, 'release'], [two, 'release']], 'both are down together');
  }
  await press('right');
  await click();
  assert.equal(await mode(), 'DRIVING', 'stealing a car is a right-click and a click');
  let now = await sent(page);
  assert.deepEqual(buttons(now), [['TRIANGLE', 'tap']]);
  assert.equal(last(now, 'left').phase, 'end', 'getting in stops the walk');
  await move(60, -70);
  await sent(page);
  await press('right');
  assert.deepEqual(await labels(), ['Get out', 'Hotwire', 'Weapons', 'Radio', 'Pause', 'Free mouse', 'Look around', 'More']);
  now = await sent(page);
  assert.equal(last(now, 'left').phase, 'end');
  assert.deepEqual(buttons(now), [['R2', 'release']], 'the car rolls straight on while choosing');
  await press('right');
  assert.deepEqual(buttons(await sent(page)), [['R2', 'press']], 'and drives on after');
  await choose('Get out');
  assert.equal(await mode(), 'ON FOOT');
  assert.deepEqual(buttons(await sent(page)), [['R2', 'release'], ['TRIANGLE', 'tap']]);
  await press('right');
  await page.keyboard.press('Escape');
  await held(false);
  assert.equal(await page.locator('#ring').isVisible(), false);
  await page.mouse.click(600, 400, {button: 'right'});
  await page.waitForTimeout(200);
  await held(false);
  assert.match(await mode(), /Click the picture/, 'only a left-click takes the pointer');
});

test('Mouse play holds both sticks to hotwire a car', async t => {
  const {page, move, start, click, press, mode, choose} = await playPage(t);
  const at = (messages, stick) => { const m = last(messages, stick); return m && [m.phase, Math.round(m.x), Math.round(m.y)]; };
  await start();
  await choose('Get in');
  await sent(page);
  await choose('Hotwire');
  assert.equal(await mode(), 'HOTWIRE');
  let now = await sent(page);
  assert.deepEqual([at(now, 'left'), at(now, 'right')], [['start', 1, 0], ['start', -1, 0]]);
  await page.waitForTimeout(500);
  assert.deepEqual(await sent(page), [], 'they stay there with the hand off the mouse');
  await move(0, -30);
  now = await sent(page);
  assert.deepEqual([at(now, 'left'), at(now, 'right')], [['move', 0, -1], undefined]);
  await press('middle');
  await move(0, 30);
  now = await sent(page);
  assert.deepEqual([at(now, 'left'), at(now, 'right')], [undefined, ['move', 0, 1]]);
  await click();
  assert.equal(await mode(), 'DRIVING');
  now = await sent(page);
  assert.deepEqual([last(now, 'left').phase, last(now, 'right').phase], ['end', 'end']);
  assert.deepEqual(buttons(now), [], 'the click that ends it does not brake');
  await choose('Hotwire');
  await page.keyboard.press('Escape');
  assert.equal((await sent(page)).at(-1).type, 'release_all');
});

test('Esc, a takeover, a lost picture and Assist all stop Mouse play', async t => {
  const {page, held, move, start} = await playPage(t);
  const stops = {
    browserEsc: () => page.evaluate(() => document.exitPointerLock()),  // Chrome keeps this Esc from the page.
    esc: () => page.keyboard.press('Escape'),
    takeover: () => page.evaluate(() => sockets.at(-1).reset(inputSeq)),
    picture: () => page.evaluate(() => hidePicture('Waiting for a fresh picture…')),
  };
  for (const [name, stop] of Object.entries(stops)) {
    await start();
    await move(0, -50);
    assert.ok((await sent(page)).length, name);
    await stop();
    await held(false);
    await page.waitForTimeout(60);
    assert.equal(await page.locator('#held').textContent(), 'Held: none', name);
    if (name === 'takeover') assert.deepEqual(await sent(page), []);
    else assert.equal((await sent(page)).at(-1).type, 'release_all', name);
    await move(200, 0);
    assert.deepEqual(await sent(page), [], name);
    if (name === 'picture') await page.evaluate(() => { $('video').classList.remove('hidden'); $('screenmsg').classList.add('hidden'); });
    await page.waitForTimeout(100);
  }
  await start();
  await move(0, -70);
  await sent(page);
  await page.evaluate(() => renderAssist({phase: 'waiting', version: 99, title: 'Game', message: ''}));
  await held(false);
  assert.deepEqual(plain(await sent(page)), [{type: 'stick', stick: 'left', phase: 'end', x: 0, y: 0}]);
  await page.locator('#screenbox').click({position: {x: 60, y: 60}});
  await page.waitForTimeout(60);
  assert.equal(await page.evaluate(() => document.pointerLockElement), null);
  assert.deepEqual(await sent(page), []);
});

test('Mouse play stops a movement that Click to hold started', async t => {
  const {page, free, start, click, press, mode, choose} = await playPage(t);
  await page.locator('#holdMode').check();
  const stopped = async stop => {
    await page.locator('[data-hold="Up"]').click();
    await start();
    await sent(page);
    await stop();
    const now = await sent(page);
    assert.deepEqual([last(now, 'left').phase, last(now, 'left').y], ['end', 0]);
    assert.equal(await page.evaluate(() => movement), null);
  };
  await stopped(click);
  assert.equal(await mode(), 'ON FOOT');
  await free();
  await stopped(() => press('middle'));
  assert.equal(await mode(), 'FISTS', 'no gun until the player asks for one');
  await free();
  await stopped(() => choose('Get in'));
  assert.equal(await mode(), 'DRIVING');
});

test('Mouse play moves through menus with the wheel and two clicks', async t => {
  const {page, held, start, mode, choose} = await playPage(t, 'any');
  const taps = async () => buttons(await sent(page)).map(b => b.join(' '));
  await start();
  await choose('Pause');
  await held(false);
  assert.equal(await mode(), 'MENUS');
  assert.deepEqual(await taps(), ['OPTIONS tap']);
  await page.mouse.move(600, 300);
  await page.mouse.wheel(0, 100); await page.mouse.wheel(0, 100);
  await page.waitForTimeout(500);
  await page.mouse.wheel(0, -100);
  await page.waitForTimeout(100);
  await page.mouse.click(600, 300);
  await page.mouse.click(600, 300, {button: 'right'});
  assert.deepEqual(await taps(), ['DOWN tap', 'DOWN tap', 'UP tap', 'CROSS tap', 'CIRCLE tap']);
  assert.equal(await page.evaluate(() => document.pointerLockElement), null);
  await page.locator('#cursor').click();
  const box = await page.locator('#screenbox').boundingBox();
  await page.mouse.move(box.x + box.width - 20, box.y + box.height / 2);
  let now = await sent(page);
  assert.ok(last(now, 'left').x > 0.9 && Math.abs(last(now, 'left').y) < 0.05, JSON.stringify(now));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  assert.equal(last(await sent(page), 'left').phase, 'end', 'the middle rests');
  await page.mouse.move(box.x + 20, box.y + 40);
  await page.keyboard.press('Escape');
  assert.equal((await sent(page)).at(-1).type, 'release_all');
  assert.equal(await mode(), 'MENUS');
  await page.locator('#menus').click();
  await held(true);
  assert.equal(await mode(), 'ON FOOT');
});

test('Mouse play keeps a weapon wheel open until a click takes one', async t => {
  const {page, held, start, click, roll, mode, choose} = await playPage(t);
  const box = await page.locator('#screenbox').boundingBox();
  await start();
  await roll(100);
  await held(false);
  assert.equal(await mode(), 'WEAPONS');
  assert.deepEqual(plain(await sent(page)), [{type: 'button', button: 'L1', action: 'press'}]);
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2);
  assert.ok(last(await sent(page), 'right').x > 0.99);
  await roll(100);
  assert.deepEqual(plain(await sent(page)), [{type: 'button', button: 'R2', action: 'tap'}]);
  await click();
  await held(true);
  const now = await sent(page);
  assert.deepEqual(now.map(m => m.button || m.stick + ' ' + m.phase), ['L1', 'right end'], 'the button goes first');
  assert.equal(now[0].action, 'release');
  assert.equal(await mode(), 'ON FOOT');
  // Right-click also takes it, and leaves the pointer free.
  await choose('Get in');
  await choose('Radio');
  assert.equal(await mode(), 'RADIO');
  await page.mouse.click(600, 300, {button: 'right'});
  await page.waitForTimeout(250);
  assert.match(await mode(), /drive/, 'the radio does not end the drive');
  // Escape and a lost picture let go.
  await start();
  await choose('Weapons');
  await page.keyboard.press('Escape');
  assert.equal((await sent(page)).at(-1).type, 'release_all');
  await start();
  await choose('Weapons');
  await page.evaluate(() => hidePicture('gone'));
  assert.equal((await sent(page)).at(-1).type, 'release_all');
});

test('Mouse play works in any game, with nothing from one game in it', async t => {
  const {page, held, free, move, start, click, press, roll, mode, labels, choose} = await playPage(t, 'any');
  assert.deepEqual(await page.locator('#playPad button:visible').allTextContents(), ['Menus', 'Options']);
  await start();
  await press('right');
  assert.deepEqual(await labels(), ['△', 'R1', '○', 'Pause', '✕', 'Free mouse', '□', 'More']);
  await press('right');
  await choose('More');
  assert.deepEqual(await labels(), ['Driving', 'Aim', 'Look around', 'Move any way', 'Menus', 'L1', 'Other buttons', 'Back']);
  await press('right');
  await choose('More', 'Other buttons', '▲');
  assert.deepEqual(buttons(await sent(page)), [['UP', 'tap']]);
  await roll(100);
  assert.deepEqual(await sent(page), [], 'no weapon wheel to open');
  await move(0, -70);
  await roll(-100);
  await roll(100);
  assert.equal(await mode(), 'SPRINT');
  assert.deepEqual(buttons(await sent(page)), [['CROSS', 'tap'], ['L3', 'tap']]);
  await choose('More', 'Look around');
  await move(0, -40);
  let now = await sent(page);
  assert.ok(last(now, 'right').y < 0 && !last(now, 'left'), 'looks up and keeps walking');
  await free();
  await page.locator('#gameSetup').selectOption('gta6');
  await start();
  await choose('Get in');
  await free();
  await page.locator('#gameSetup').selectOption('any');
  assert.doesNotMatch(await mode(), /drive/, 'leaving the setup leaves driving');
});

test('In any game, a click repeats the last button picked', async t => {
  const {page, held, free, move, start, click, press, roll, mode, choose} = await playPage(t, 'any');
  await start();
  await move(0, -70);
  await press('middle');
  assert.equal(await mode(), 'CLICK: □');
  await click();
  await choose('R1');
  assert.equal(await mode(), 'CLICK: R1');
  await sent(page);
  await move(0, -70);
  await click();
  await click();
  await roll(-100);
  await roll(100);
  const now = await sent(page);
  assert.equal(last(now, 'left').y, -1, 'the walk goes on');
  assert.deepEqual(buttons(now), [['R1', 'tap'], ['R1', 'tap'], ['CROSS', 'tap'], ['CIRCLE', 'tap']]);
  await choose('More', 'Aim');
  assert.equal(await mode(), 'AIM');
  await click();
  await page.waitForTimeout(500);
  assert.deepEqual(buttons(await sent(page)), [['L2', 'press'], ['R2', 'press'], ['R2', 'release']]);
  await press('middle');
  assert.equal(await mode(), 'ON FOOT');
});

test('In any game, the mouse drives or moves any way', async t => {
  const {page, move, start, click, mode, choose} = await playPage(t, 'any');
  await start();
  await choose('More', 'Driving');
  await move(60, -70);
  assert.deepEqual(buttons(await sent(page)), [['R2', 'press']]);
  await click();
  assert.deepEqual(buttons(await sent(page)), [['R2', 'release']], 'no handbrake, because games differ');
  await choose('More', 'Move any way');
  assert.equal(await mode(), 'ON FOOT', 'nobody moves any way in a car');
  await move(200, 0);
  let now = await sent(page);
  assert.deepEqual([last(now, 'left').x, last(now, 'left').y], [1, 0]);
  await move(-140, 0);
  now = await sent(page);
  assert.equal(last(now, 'left').x, -1, 'turning back works at once');
  assert.equal(last(now, 'right'), undefined, 'the game moves its own camera');
  await click();
  assert.equal(last(await sent(page), 'left').phase, 'end');
  await choose('More', 'Walk and turn');
  await move(40, 0);
  now = await sent(page);
  assert.ok(last(now, 'right').x > 0 && !last(now, 'left'));
});

test('Mouse play is off by default, and saves its settings', async t => {
  const page = await videoPage(t);
  const speed = () => page.locator('#lookSpeed').inputValue();
  assert.equal(await page.locator('#mousePlay').isChecked(), false);
  await sent(page);
  await page.locator('#screenbox').click({position: {x: 60, y: 60}});
  assert.equal(await page.evaluate(() => document.pointerLockElement), null);
  assert.deepEqual(await sent(page), []);
  await page.locator('#mousePlay').check();
  assert.equal(await page.locator('#gameSetup').inputValue(), 'any');
  await page.locator('#gameSetup').selectOption('gta6');
  await page.locator('#lookSpeed').fill('8');
  await page.reload();
  assert.ok(await page.locator('#mousePlay').isChecked());
  assert.equal(await speed(), '8');
  await page.locator('#gameSetup').selectOption('any');
  assert.equal(await speed(), '5', 'each setup keeps its own slider');
  await page.locator('#gameSetup').selectOption('gta6');
  assert.equal(await speed(), '8');
  await page.locator('[data-layout="left"]').click();
  await page.locator('#resetLayout').click();
  assert.equal(await page.locator('#mousePlay').isChecked(), false);
  assert.deepEqual([await page.locator('#gameSetup').inputValue(), await speed()], ['any', '5']);
});

async function fullPage(t, setup = 'any') {
  const play = await playPage(t, setup), {page} = play;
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
  const start = async () => {
    await page.locator('#screenbox').click({position: {x: 300, y: 300}});  // Clear of everything in the corners.
    await play.held(true);
    await play.move(500, 500);
  };
  const full = () => page.evaluate(() => [Boolean(document.fullscreenElement), isFull()]);
  return {...play, start, full};
}
const inside = async (page, inner) => {
  const box = await page.locator(inner).boundingBox(), size = page.viewportSize();
  return box.x >= 0 && box.y >= 0 && box.x + box.width <= size.width && box.y + box.height <= size.height;
};

test('full screen shows only the picture and a controller that works', async t => {
  const {page, full, held, move, start, press, choose} = await fullPage(t);
  await page.locator('#mousePlay').uncheck();
  await page.locator('#full').click();
  assert.deepEqual(await full(), [true, true]);
  assert.deepEqual(await page.evaluate(() => keysLocked), ['Escape']);
  assert.deepEqual(await page.locator('#screenbox').boundingBox(), {x: 0, y: 0, width: 1366, height: 768});
  assert.equal(await page.locator('#compact').isVisible(), false);
  assert.ok(await inside(page, '#overlay'));
  await sent(page);
  await page.locator('#overlay [data-b="CROSS"]').click();
  assert.deepEqual((await sent(page)).map(m => [m.button, m.action]), [['CROSS', 'press'], ['CROSS', 'release']]);
  const box = await page.locator('#overlay [data-stick="left"]').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width, box.y + box.height / 2);
  await page.waitForTimeout(60);
  assert.ok(last(await sent(page), 'left').x > 0.9);
  await page.mouse.up();
  assert.deepEqual(plain(await sent(page)), [{type: 'stick', stick: 'left', phase: 'end', x: 0, y: 0}]);
  await page.locator('#fullTools').click();
  await page.locator('#holdMode').check();
  await page.locator('#toolsClose').click();
  await page.locator('#overlay [data-hold="L2"]').click();
  assert.equal(await page.locator('#held').textContent(), 'Held: L2');
  assert.ok(await page.locator('#releaseHolds').isVisible() && await inside(page, '#overlay'));
  // The controller also shows what Mouse play does.
  await page.locator('#fullTools').click();
  await page.locator('#mousePlay').check();
  await page.locator('#toolsClose').click();
  await start();
  await move(0, -70);
  assert.match(await page.locator('#overlay [data-stick="left"] .knob').getAttribute('style'), /translate\(0%, -86%\)/);
  assert.equal(await page.locator('#fullBar').isVisible(), false, 'nothing covers the game that cannot be used');
  await press('right');
  await held(true);
  assert.ok(await inside(page, '#ring'));
  assert.equal(await page.locator('#overlay').isVisible(), false, 'the controller does not cover the wheel');
  const middle = await page.locator('#playMode').boundingBox(), ring = await page.locator('#ring').boundingBox();
  const hole = ring.height * 76 / 400;
  assert.ok(Math.hypot(middle.width, middle.height) / 2 <= hole, 'the words fit inside the wheel');
  await press('right');
  assert.ok(await page.locator('#overlay').isVisible());
  await choose('Free mouse');
  await held(false);
  assert.ok(await page.locator('#overlay').isVisible() && await page.locator('#fullExit').isVisible());
  assert.equal(await page.locator('#overlay [data-stick="left"] .knob').getAttribute('style'), '');
  assert.ok((await page.locator('#playPad').boundingBox()).height < 60, 'the picture stays free to click');
  await page.locator('#menus').click();
  assert.equal(await page.locator('#playPad [data-b="TRIANGLE"]').isVisible(), false, 'the controller has it');
  await page.locator('#fullExit').click();
  assert.deepEqual(await full(), [false, false]);
  assert.ok(await page.locator('#playPad [data-b="TRIANGLE"]').isVisible());
  assert.ok(await page.locator('#compact [data-stick="left"]').isVisible() && await page.locator('#view #holds #holdMode').isVisible());
});

test('every way out of full screen releases everything', async t => {
  const {page, full, held, move, start} = await fullPage(t);
  const enter = async () => {
    await page.locator('#full').click();
    await start();
    await move(0, -70);
    assert.ok(last(await sent(page), 'left'));
  };
  await enter();
  await page.keyboard.press('Escape');
  await held(false);
  assert.equal((await sent(page)).at(-1).type, 'release_all');
  assert.deepEqual(await full(), [true, true], 'the first Esc only stops');
  await page.locator('#fullTools').click();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#tools').isVisible(), false);
  await page.keyboard.press('Escape');
  assert.deepEqual(await full(), [false, false]);
  await enter();
  await page.evaluate(() => document.exitFullscreen());  // A long Esc, or a browser that keeps Esc for itself.
  await held(false);
  assert.equal((await sent(page)).at(-1).type, 'release_all');
  assert.deepEqual(await full(), [false, false]);
  await page.evaluate(() => { Element.prototype.requestFullscreen = () => Promise.reject(Error('no')); });
  await enter();
  assert.deepEqual(await full(), [false, true], 'without the browser it still fills the window');
  await page.evaluate(() => stopLive('Live view is off.'));
  await held(false);
  assert.ok(await page.locator('#live').isVisible(), 'a lost picture brings up Live view');
  await page.locator('#toolsClose').click();
  await page.evaluate(() => stopLive('Connection unknown. Live view is off.'));
  assert.equal(await page.locator('#tools').isVisible(), false, 'and does so once');
});

test('the controller look is set by clicks, kept for each setup and never leaves the screen', async t => {
  const {page} = await fullPage(t);
  await page.locator('#full').click();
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
  await page.locator('#gameSetup').selectOption('gta6');
  assert.equal(await page.locator('#lookPlace').inputValue(), 'bottom right');
  await page.locator('#gameSetup').selectOption('any');
  assert.equal(await page.locator('#lookSize').inputValue(), '200');
  await page.reload();
  assert.equal(await page.locator('#lookPlace').inputValue(), 'top left');
  assert.equal(await page.locator('#overlay [data-part="middle"]').getAttribute('hidden'), '');
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage['ps5-remote-layout']);
    saved.looks = {any: {place: 'nowhere', size: 9000, clear: 'x', color: 'red', off: 5}};
    localStorage['ps5-remote-layout'] = JSON.stringify(saved);
  });
  await page.reload();
  assert.deepEqual(await page.evaluate(() => [$('lookPlace').value, $('lookSize').value]), ['bottom right', '200']);
});

test('a quick stick drag always sends where the mouse stopped', async t => {
  const page = await remote(t);
  const pad = page.locator('[data-stick="right"]');
  await pad.hover({position: {x: 60, y: 60}});
  await page.mouse.down();
  await pad.evaluate(el => {
    const {x, y} = el.getBoundingClientRect();
    for (const dx of [80, 100, 119]) el.dispatchEvent(new PointerEvent('pointermove', {pointerId: 1, clientX: x + dx, clientY: y + 60}));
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

const setShortcuts = (page, names) => page.evaluate(names =>
  render({ connected: true, linked: true, power: 'on', shortcuts: names }), names);

test('a shortcut runs with one click, and a second click or Escape stops it', async t => {
  const page = await remote(t);
  assert.equal(await page.locator('#shortcuts').isVisible(), false);
  await page.keyboard.down('q');
  await setShortcuts(page, ['Rifle', 'Map']);
  await sent(page);
  await page.getByRole('button', { name: 'Rifle' }).click();
  assert.deepEqual(await sent(page), [release(2), { type: 'shortcut', name: 'Rifle', seq: 3 }]);
  await page.keyboard.up('q');
  await isNeutral(page);
  await page.getByRole('button', { name: 'Stop Rifle' }).click();
  assert.deepEqual(await sent(page), [release(4)]);
  await page.getByRole('button', { name: 'Map' }).click();
  await page.keyboard.press('Escape');
  assert.deepEqual(await sent(page), [release(5), { type: 'shortcut', name: 'Map', seq: 6 }, release(7)]);
  await page.getByRole('button', { name: 'Map' }).click();
  await page.evaluate(() => sockets[0].onmessage({ data: JSON.stringify(
    { type: 'shortcut', name: 'Rifle', ok: false, error: 'Stopped.' }) }));
  await page.getByRole('button', { name: 'Stop Map' }).waitFor();  // The old report changes nothing.
  await page.evaluate(() => sockets[0].onmessage({ data: JSON.stringify(
    { type: 'shortcut', name: 'Map', ok: true, error: '' }) }));
  assert.equal(await page.locator('#shortcutStatus').textContent(), 'Map: done.');
  assert.equal(await page.locator('#shortcutList .running').count(), 0);
  await page.getByRole('button', { name: 'Map' }).click();
  await setShortcuts(page, []);  // The buttons are gone, but the move may still be running.
  await sent(page);
  await page.keyboard.press('Escape');
  assert.deepEqual((await sent(page)).map(c => c.type), ['release_all']);
});

test('in full screen Pip and shortcuts are in reach, and Escape stops Pip before it leaves', async t => {
  const {page, full, held, start} = await fullPage(t);
  await page.locator('#full').click();
  await showPip(page, 1, 'idle');
  for (const place of ['top left', 'bottom right']) {
    await page.locator('#fullTools').click();
    await page.locator('#lookPlace').selectOption(place);
    await page.locator('#toolsClose').click();
    await page.locator('#helperCall').click();
    assert.ok(await inside(page, '#helper'));
    const pip = await page.locator('#helper').boundingBox();
    for (const id of ['#overlay', '#fullBar']) {
      const box = await page.locator(id).boundingBox();
      assert.ok(pip.x + pip.width <= box.x || box.x + box.width <= pip.x, id + ' stays free');
    }
    if (place === 'top left') await page.locator('#helperCall').click();
  }
  await start();
  assert.equal(await page.locator('#helper').isVisible(), false, 'the mouse is playing');
  await page.keyboard.press('Escape');
  await held(false);
  await page.locator('#helperText').fill('open the map');
  await sent(page);
  await page.keyboard.press('Enter');
  assert.equal((await sent(page)).at(-1).type, 'helper_ask');
  await showPip(page, 2, 'working');
  await page.keyboard.press('Escape');
  assert.deepEqual((await sent(page)).map(c => c.type), ['helper_stop']);
  assert.deepEqual(await full(), [true, true], 'the first Esc only stops Pip');
  await showPip(page, 3, 'idle');
  await setShortcuts(page, ['Map']);
  await page.locator('#fullTools').click();
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  assert.equal((await sent(page)).at(-1).type, 'shortcut');
  await page.evaluate(() => sockets[0].onmessage({ data: JSON.stringify(
    { type: 'shortcut', name: 'Map', ok: true, error: '' }) }));
  await page.locator('#toolsClose').click();
  await page.locator('#fullExit').click();
  assert.ok(await page.locator('header #helperCall').isVisible() && await page.locator('#shortcuts').isVisible());
});

test('Remove mode stays on after a removal, and ends with the game', async t => {
  const page = await remote(t);
  const pressed = () => page.locator('#editShortcuts').getAttribute('aria-pressed');
  await page.evaluate(() => { window.fetch = async () => Response.json({ ok: true, shortcuts: { Map: [] } }); });
  await setShortcuts(page, ['Rifle', 'Map']);
  await page.getByRole('button', { name: 'Remove…' }).click();
  await page.getByRole('button', { name: 'Remove Rifle' }).click();
  await page.waitForFunction(() => document.querySelectorAll('#shortcutList button').length === 1);
  assert.equal(await pressed(), 'true');
  await page.getByRole('button', { name: 'Remove Map' }).waitFor();
  await page.evaluate(() => render({ connected: true, linked: true, power: 'on', title_id: 'OTHER', shortcuts: ['Map'] }));
  assert.equal(await pressed(), 'false');
  assert.deepEqual((await sent(page)).filter(c => c.type === 'shortcut'), []);
});

test('removing a shortcut never runs it, and a vanishing button never turns Enter into Cross', async t => {
  const page = await remote(t);
  await setShortcuts(page, ['<b>Rifle</b>']);
  assert.equal(await page.locator('#shortcuts b').count(), 0);
  await page.getByRole('button', { name: 'Remove…' }).click();
  await sent(page);
  await page.getByRole('button', { name: 'Remove <b>Rifle</b>' }).focus();
  await setShortcuts(page, []);
  await page.keyboard.press('Enter');
  assert.deepEqual((await sent(page)).filter(c => c.type === 'button' || c.type === 'shortcut'), []);
  await page.evaluate(() => { window.posts = []; window.fetch = async (url, options) => {
    if (options?.method === 'POST') posts.push([url, JSON.parse(options.body)]);
    return Response.json({ ok: true, shortcuts: {} });
  }; });
  await setShortcuts(page, ['Rifle']);
  await page.getByRole('button', { name: 'Remove…' }).click();
  await page.getByRole('button', { name: 'Remove Rifle' }).click();
  await page.waitForFunction(() => document.querySelector('#shortcuts').hidden);
  assert.deepEqual(await page.evaluate(() => posts), [['/api/shortcuts', { name: 'Rifle', steps: [], title_id: '' }]]);
  assert.deepEqual((await sent(page)).filter(c => c.type === 'shortcut'), []);
});

test('canceling Talk while speech is still being installed never opens the microphone', async t => {
  const page = await remote(t);
  await page.addInitScript(() => {
    window.started = 0;
    window.SpeechRecognition = class {
      static available = async () => 'downloadable';
      static install = () => new Promise(done => { window.installed = done; });
      processLocally = false;
      start() { started++; }
      abort() {}
    };
    SpeechRecognition.prototype.processLocally = false;
  });
  await page.reload();
  await showPip(page, 1, 'idle');
  await page.getByRole('button', { name: 'Call Pip' }).click();
  await page.locator('#helperMic').click();
  await page.waitForFunction(() => window.installed);
  await page.locator('#helperMic').click();
  await page.evaluate(async () => { installed(true); await new Promise(done => setTimeout(done, 50)); });
  assert.equal(await page.evaluate(() => started), 0);
  assert.match(await page.locator('#helperMic').textContent(), /Talk/);
});

const showPip = (page, version, phase, messages = [], doing = '') => page.evaluate(view =>
  sockets[0].onmessage({ data: JSON.stringify({ type: 'helper', view }) }),
{ version, phase, messages, doing, total: messages.length });

test('Pip says where words and pictures go, and is off until turned on', async t => {
  const page = await remote(t);
  await showPip(page, 1, 'off');
  assert.equal(await page.locator('#helper').isVisible(), false);
  await page.getByRole('button', { name: 'Call Pip' }).click();
  assert.match(await page.locator('#helperIntro').innerText(), /pictures of the PS5 screen go to Anthropic/);
  assert.deepEqual(await sent(page), []);
  await page.getByRole('button', { name: 'Turn on Pip' }).click();
  assert.deepEqual(await sent(page), [{ type: 'helper_on', seq: 1 }]);
});

test('a question from Pip can be answered with one click, and by voice after a spoken request', async t => {
  const page = await remote(t);
  await page.addInitScript(() => {
    window.mics = [];
    window.speechSynthesis.getVoices = () => [];
    window.SpeechRecognition = class {
      static available = async () => 'available';
      static install = async () => true;
      start() { mics.push(this); }
      abort() { this.onend(); }
      hear(text) { this.onresult({ results: [[{ transcript: text }]] }); this.onend(); }
    };
    SpeechRecognition.prototype.processLocally = false;
  });
  await page.reload();
  const question = [{ who: 'pip', text: 'It costs $20. Shall I buy it?' }];
  await showPip(page, 1, 'idle');
  await page.getByRole('button', { name: 'Call Pip' }).click();
  assert.equal(await page.locator('#helperAnswer').isVisible(), false);
  await showPip(page, 2, 'working', question);
  assert.equal(await page.locator('#helperAnswer').isVisible(), false);
  await showPip(page, 3, 'idle', question);
  await sent(page);
  await page.getByRole('button', { name: 'No', exact: true }).click();
  assert.equal((await sent(page)).at(-1).text, 'No');
  assert.equal(await page.evaluate(() => mics.length), 0);  // It listens only after a spoken request.
  await page.locator('#helperMic').click();
  await page.waitForFunction(() => mics.length === 1);
  await page.evaluate(() => mics[0].hear('buy it'));
  await showPip(page, 4, 'working', question);
  await showPip(page, 5, 'idle', question);
  await page.waitForFunction(() => mics.length === 2);
  await sent(page);
  await page.evaluate(() => mics[1].onend());  // Silence.
  await showPip(page, 6, 'idle', question);
  assert.deepEqual((await sent(page)).filter(c => c.type === 'helper_ask'), []);
  assert.equal(await page.evaluate(() => mics.length), 2);
});

test('Pip opens at the newest message', async t => {
  const page = await remote(t);
  await showPip(page, 1, 'idle', Array.from({ length: 25 }, (_, i) => ({ who: 'pip', text: 'Message ' + i })));
  await page.getByRole('button', { name: 'Call Pip' }).click();
  assert.ok(await page.locator('#bubbles').evaluate(el =>
    el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 1));
});

test('asking Pip lets go first, sends no controller keys, and Stop or Escape stops it', async t => {
  const page = await remote(t);
  await showPip(page, 1, 'idle');
  await page.getByRole('button', { name: 'Call Pip' }).click();
  await page.locator('#helperText').fill('');
  await page.keyboard.type('open the map');
  await page.keyboard.press('Enter');
  assert.deepEqual(await sent(page), [release(1), { type: 'helper_ask', text: 'open the map', seq: 2 }]);
  await showPip(page, 2, 'working', [{ who: 'you', text: 'open the map' }, { who: 'pip', text: '<b>On it</b>' }], 'Pressing buttons');
  assert.equal(await page.locator('#bubbles b').count(), 0);
  await page.evaluate(() => { document.querySelector('#bubbles').firstChild.old = true; });
  assert.equal(await page.locator('#helperDoing').textContent(), 'Pressing buttons…');
  await page.keyboard.type('and more');
  await page.keyboard.press('Enter');
  assert.deepEqual(await sent(page), []);  // One job at a time, and the words stay in the box.
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.keyboard.press('Escape');
  assert.deepEqual(await sent(page), [{ type: 'helper_stop', seq: 3 }, { type: 'helper_stop', seq: 4 }]);
  await showPip(page, 3, 'idle', [{ who: 'you', text: 'open the map' }, { who: 'pip', text: '<b>On it</b>' }, { who: 'pip', text: 'Done' }]);
  // Old bubbles stay in place, or a screen reader reads the whole chat again.
  assert.deepEqual(await page.locator('#bubbles').evaluate(el => [el.children.length, el.firstChild.old]), [3, true]);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('#standard [data-b]')].every(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return !document.elementFromPoint(x + width / 2, y + height / 2)?.closest('#helper');
  })));
  await page.locator('#helperText').focus();
  await page.keyboard.press('Enter');  // The hidden Stop button must not leave Enter meaning Cross.
  assert.deepEqual((await sent(page)).filter(c => c.type === 'button'), []);
  await showPip(page, 2, 'working');
  assert.equal(await page.locator('#helperStop').isVisible(), false);  // Late news is ignored.
});
