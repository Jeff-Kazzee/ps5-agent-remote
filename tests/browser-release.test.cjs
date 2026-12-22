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
    for (const setup of ['#steer', '#mouseLook']) {
      await page.locator(setup).check();
      await page.evaluate(() => scrollTo(0, 0));
      for (const control of await page.locator('[data-b]:visible, [data-stick], [data-hold], #live, #releaseHolds').all()) {
        const box = await control.boundingBox();
        assert.ok(box.y >= 0 && box.y + box.height <= 788, setup + await control.evaluate(el => el.outerHTML));
      }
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

async function steeringPage(t) {
  const page = await videoPage(t);
  await page.setViewportSize({width: 1366, height: 1000});
  await page.locator('[data-layout="right"]').click();
  await sent(page);
  await page.locator('#steer').check();
  await page.waitForTimeout(100);
  // x and y run from -1 to 1 across the picture.
  const point = async (x, y) => {
    const box = await page.locator('#screenbox').boundingBox();
    await page.mouse.move(box.x + box.width * (x + 1) / 2, box.y + box.height * (y + 1) / 2);
    await page.waitForTimeout(60);  // Pointing is sent on the next screen refresh.
  };
  const click = async () => { await page.mouse.down(); await page.mouse.up(); };
  return {page, point, click};
}
const plain = messages => messages.map(({seq, ...rest}) => rest);
const walk = on => ({type: 'stick', stick: 'left', phase: on ? 'start' : 'end', x: 0, y: on ? -1 : 0});

test('one mouse walks and turns at once on the picture', async t => {
  const {page, point, click} = await steeringPage(t);
  assert.deepEqual(await sent(page), [], 'turning it on moves nothing');
  await point(0, 0);
  await click();
  assert.deepEqual(plain(await sent(page)), [walk(true)]);
  assert.equal(await page.locator('#held').textContent(), 'Held: Move Up');
  assert.ok(await page.locator('#holdBar').isVisible());
  await point(0.5, 0.2);
  const [gentle] = await sent(page);
  assert.equal(gentle.phase, 'start');
  assert.ok(gentle.stick === 'right' && gentle.x > 0.3 && gentle.x < 0.6 && gentle.y === 0);
  await point(0.97, 0);
  const fast = (await sent(page)).at(-1);
  assert.deepEqual([fast.phase, fast.x, fast.y], ['move', 1, 0]);
  await point(-0.6, -0.8);
  const corner = (await sent(page)).at(-1);
  assert.ok(corner.x < 0 && corner.y < 0 && Math.hypot(corner.x, corner.y) <= 1.0001);
  await point(0, 0);  // The newest position must win, or the camera keeps turning.
  assert.deepEqual(plain(await sent(page)).at(-1), {type: 'stick', stick: 'right', phase: 'end', x: 0, y: 0});
  await point(-0.6, 0);
  await sent(page);
  await page.locator('#compact [data-b="CROSS"]').click();
  const crossing = plain(await sent(page));
  assert.deepEqual(crossing.at(-3), {type: 'stick', stick: 'right', phase: 'end', x: 0, y: 0});
  assert.deepEqual(crossing.slice(-2).map(m => m.button + ' ' + m.action), ['CROSS press', 'CROSS release']);
  assert.equal(await page.locator('#held').textContent(), 'Held: Move Up');
  await point(0, 0);
  await sent(page);
  await click();
  assert.deepEqual(plain(await sent(page)), [walk(false)]);
});

test('picture steering stops on Escape, takeover and a lost picture, and waits to resume', async t => {
  const {page, point, click} = await steeringPage(t);
  for (const reason of ['escape', 'reset', 'live']) {
    await point(0, 0);
    await click();
    await point(0.8, 0);
    await sent(page);
    if (reason === 'escape') await page.keyboard.press('Escape');
    if (reason === 'reset') await page.evaluate(() => sockets.at(-1).reset(inputSeq));
    if (reason === 'live') await page.evaluate(() => stopLive('No picture'));
    assert.equal(await page.locator('#held').textContent(), 'Held: none', reason);
    assert.deepEqual(plain(await sent(page)), reason === 'reset' ? [] : [{type: 'release_all'}], reason);
    await point(0.7, 0);  // Still over the picture.
    assert.deepEqual(await sent(page), [], reason);
    await point(1.5, 1.5);
    await point(0.7, 0);  // Only a click starts it again.
    assert.deepEqual(await sent(page), [], reason);
  }
  await click();
  assert.deepEqual(await sent(page), [], 'no picture, no input');
});

test('an Assist request and a stalled video each stop the walk and the turn', async t => {
  const {page, point, click} = await steeringPage(t);
  const start = async () => {
    await point(0, 0);
    await click();
    await point(0.8, 0);
    await sent(page);
  };
  await start();
  await page.evaluate(() => sockets.at(-1).onmessage({data: JSON.stringify({
    type: 'assist', view: {phase: 'waiting', version: 1, request_id: 'a', title: 'Terraria', message: ''}})}));
  assert.deepEqual(plain(await sent(page)), [{type: 'stick', stick: 'right', phase: 'end', x: 0, y: 0}, walk(false)]);
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  await page.evaluate(() => renderAssist({phase: 'idle', version: 2, title: '', message: ''}));
  await start();
  await page.evaluate(() => { clearInterval(feeding); decoder.error(new Error('broken')); });
  assert.deepEqual(plain(await sent(page)), [{type: 'release_all'}]);
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
});

test('standing still, the camera stops following once the mouse leaves', async t => {
  const {page, point, click} = await steeringPage(t);
  await point(0, 0);
  await click();
  await click();
  await sent(page);
  await point(0.8, 0);
  assert.equal((await sent(page)).at(-1).stick, 'right');
  await point(1.5, 0);
  assert.equal((await sent(page)).at(-1).phase, 'end');
  await point(0.8, 0);
  await point(0.6, 0);
  assert.deepEqual(await sent(page), []);
  // Esc works even while the pointer rests in the center box.
  await point(0, 0);
  await click();
  await click();
  await sent(page);
  await page.keyboard.press('Escape');
  assert.deepEqual(plain(await sent(page)), [{type: 'release_all'}]);
  await point(0.8, 0);
  assert.deepEqual(await sent(page), []);
  // So does stopping the walk with the left stick instead of the picture.
  await click();
  await page.locator('#compact [data-stick="left"]').click();
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  await sent(page);
  await point(0.8, 0);
  await point(0.6, 0);
  assert.deepEqual(await sent(page), []);
});

test('on a touchscreen a tap walks and a drag turns, and neither leaves the camera turning', async t => {
  const {page} = await steeringPage(t);
  const box = await page.locator('#screenbox').boundingBox();
  const touch = await page.context().newCDPSession(page);
  const x = box.x + box.width * 0.9, y = box.y + box.height / 2;
  for (let i = 0; i < 2; i++) {  // Standing still, every drag turns, not just the first.
    await touch.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x: x - 100, y}]});
    await touch.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: x - 40, y}]});
    await touch.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x, y}]});
    await page.waitForTimeout(60);
    await touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    await page.waitForTimeout(60);
    const drag = await sent(page);
    assert.ok(drag.every(m => m.stick === 'right'), JSON.stringify(drag));
    assert.deepEqual([drag[0]?.phase, drag.at(-1)?.phase], ['start', 'end']);
  }
  await touch.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x, y}]});
  await touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
  await page.locator('#held', {hasText: 'Move Up'}).waitFor();
  await page.waitForTimeout(60);
  assert.deepEqual(plain(await sent(page)), [walk(true)]);
});

test('picture steering is off by default, stays out of Assist, and saves only the choice', async t => {
  const page = await videoPage(t);
  assert.equal(await page.locator('#steer').isChecked(), false);
  await sent(page);
  await page.locator('#screenbox').click({position: {x: 20, y: 20}});
  assert.deepEqual(await sent(page), []);
  await page.locator('#steer').check();
  await page.locator('#screenbox').hover({position: {x: 20, y: 20}});
  await page.locator('#screenbox').hover({position: {x: 40, y: 20}});
  await page.waitForTimeout(60);
  assert.deepEqual(await sent(page), [], 'crossing the picture cannot take over from an agent');
  for (const phase of ['waiting', 'active']) {
    await page.evaluate(phase => { assistView = {phase, version: 1}; }, phase);
    await page.locator('#screenbox').click({position: {x: 20, y: 20}});
    await page.waitForTimeout(60);
    assert.deepEqual(await sent(page), [], phase);
  }
  await page.reload();
  assert.ok(await page.locator('#steer').isChecked());
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
  assert.deepEqual(await sent(page), []);
  await page.locator('[data-layout="left"]').click();
  await page.locator('#resetLayout').click();
  assert.equal(await page.locator('#steer').isChecked(), false);
});

async function mouseLookPage(t) {
  const page = await videoPage(t);
  await page.setViewportSize({width: 1366, height: 1000});
  await page.locator('[data-layout="right"]').click();
  await page.locator('#mouseLook').check();
  await sent(page);
  const held = want => page.waitForFunction(want => !!document.pointerLockElement === want, want);
  // Real movement is relative while the browser holds the pointer.
  const move = (x, y) => page.evaluate(([x, y]) => $('screenbox').dispatchEvent(
    new MouseEvent('mousemove', {movementX: x, movementY: y})), [x, y]);
  const look = async () => {
    await page.locator('#screenbox').click({position: {x: 60, y: 60}});
    await held(true);
  };
  return {page, held, move, look};
}

test('mouse look turns while the mouse moves, then rests, and left-click walks', async t => {
  const {page, held, move, look} = await mouseLookPage(t);
  await look();
  assert.deepEqual(await sent(page), [], 'the first click only takes the mouse');
  await move(40, 0);
  await page.waitForTimeout(900);
  const turn = await sent(page);
  assert.deepEqual([turn[0].stick, turn[0].phase, turn.at(-1).phase], ['right', 'start', 'end']);
  assert.ok(turn.slice(0, -1).every(m => m.x > 0.35 && m.x <= 1 && m.y === 0), JSON.stringify(turn));
  await move(-9000, 9000);  // A wild flick must not leave the camera spinning.
  await page.waitForTimeout(1500);
  const flick = await sent(page);
  assert.ok(flick[0].x < 0 && flick[0].y > 0 && Math.hypot(flick[0].x, flick[0].y) <= 1.0001);
  assert.equal(flick.at(-1).phase, 'end');
  await page.mouse.down(); await page.mouse.up();
  await move(40, 0);
  await page.waitForTimeout(60);
  const both = await sent(page);
  assert.deepEqual(plain(both)[0], walk(true));
  assert.ok(both.some(m => m.stick === 'right'));
  await page.mouse.click(600, 400, {button: 'right'});
  await held(false);
  assert.equal(await page.locator('#held').textContent(), 'Held: Move Up', 'walking continues with the mouse free');
  await sent(page);
  await page.locator('#compact [data-b="CROSS"]').click();
  assert.deepEqual((await sent(page)).map(m => m.action), ['press', 'release']);
});

test('mouse look walk buttons pick a direction and take the mouse', async t => {
  const {page, held} = await mouseLookPage(t);
  await page.locator('[data-walk="Left"]').click();
  await held(true);
  assert.deepEqual(plain(await sent(page)), [{type: 'stick', stick: 'left', phase: 'start', x: -1, y: 0}]);
  assert.equal(await page.locator('[data-walk="Left"]').getAttribute('aria-pressed'), 'true');
  await page.mouse.down(); await page.mouse.up();
  assert.deepEqual(plain(await sent(page)), [walk(false)]);
});

test('Esc, a takeover, a lost picture and Assist all stop mouse look', async t => {
  const {page, held, move, look} = await mouseLookPage(t);
  const stops = {
    browserEsc: () => page.evaluate(() => document.exitPointerLock()),  // Chrome keeps this Esc from the page.
    esc: () => page.keyboard.press('Escape'),
    takeover: () => page.evaluate(() => sockets.at(-1).reset(inputSeq)),
    picture: () => page.evaluate(() => hidePicture('Waiting for a fresh picture…')),
  };
  for (const [name, stop] of Object.entries(stops)) {
    await look();
    await page.mouse.down(); await page.mouse.up();
    await move(200, 0);
    await page.waitForTimeout(40);
    await stop();
    await held(false);
    await page.waitForTimeout(60);
    assert.equal(await page.locator('#held').textContent(), 'Held: none', name);
    if (name !== 'takeover') assert.equal((await sent(page)).at(-1).type, 'release_all', name);
    await sent(page);
    await move(200, 0);
    await page.waitForTimeout(60);
    assert.deepEqual(await sent(page), [], name);
    if (name === 'picture') await page.evaluate(() => { $('video').classList.remove('hidden'); $('screenmsg').classList.add('hidden'); });
    await page.waitForTimeout(100);
  }
  await look();
  await page.evaluate(() => renderAssist({phase: 'waiting', version: 99, title: 'Game', message: ''}));
  await held(false);
  await sent(page);
  await page.locator('#screenbox').click({position: {x: 60, y: 60}});
  await page.waitForTimeout(60);
  assert.equal(await page.evaluate(() => document.pointerLockElement), null);
  assert.deepEqual(await sent(page), []);
});

test('mouse look and picture steering replace each other, and the choice is saved', async t => {
  const {page} = await mouseLookPage(t);
  await page.locator('#lookSpeed').fill('8');
  await page.reload();
  assert.ok(await page.locator('#mouseLook').isChecked());
  assert.equal(await page.locator('#lookSpeed').inputValue(), '8');
  await page.locator('#steer').check();
  assert.equal(await page.locator('#mouseLook').isChecked(), false);
  await page.locator('#mouseLook').check();
  assert.equal(await page.locator('#steer').isChecked(), false);
  await page.locator('#resetLayout').click();
  assert.equal(await page.locator('#mouseLook').isChecked(), false);
  assert.equal(await page.locator('#lookSpeed').inputValue(), '5');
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
