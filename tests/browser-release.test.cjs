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
  await page.route('http://remote.test/voice.js', route => route.fulfill({
    path: path.join(__dirname, '../web/voice.js'), contentType: 'text/javascript',
  }));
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
        ok: true, connected: true, linked: true, power: 'on', voice_session: 'session-1',
      });
    };
  });
  await page.goto('http://remote.test/');
  return page;
}

const sent = async page => (await page.evaluate(() => commands.splice(0))).map(frame => {
  if (frame.voice_session !== undefined) {
    assert.equal(frame.voice_session, 'session-1');
    delete frame.voice_session;
  }
  return frame;
});
// Exercise the real recognition callbacks without granting microphone access.
async function voicePage(t, status = 'available') {
  const page = await remote(t);
  await page.addInitScript(status => {
    window.support = status;
    window.installs = 0;
    window.sessions = [];
    window.SpeechRecognition = class {
      get processLocally() { return this.local; }
      set processLocally(value) { this.local = value; }
      static async available(options) {
        if (!options.processLocally || options.langs[0] !== 'en-US') throw Error('wrong engine');
        if (support === 'pending') await new Promise(resolve => { window.resolveCheck = resolve; });
        return support;
      }
      static async install() { window.installs++; window.support = 'available'; return true; }
      start() {
        if (!this.processLocally || !this.continuous || this.lang !== 'en-US') throw Error('remote recognition');
        this.history = [];
        sessions.push(this);
        this.onstart();
      }
      abort() { this.aborted = true; this.onend(); }
      say(...texts) {
        const resultIndex = this.history.length;
        for (const transcript of texts) this.history.push(Object.assign([{transcript}], {isFinal:true}));
        this.onresult({resultIndex,results:this.history});
      }
    };
  }, status);
  await page.reload();
  await page.locator('#voicePanel > summary').press('Enter');
  await page.waitForFunction(() => lastState?.connected);
  return page;
}
const say = (page, ...texts) => page.evaluate(texts => sessions.at(-1).say(...texts), texts);
const listen = page => page.locator('#voiceToggle').press('Enter');
const typeVoice = async (page, text) => {
  await page.locator('#voiceText').fill(text);
  await page.locator('#voiceText').press('Enter');
};

test('one-handed mouse setup follows either hand and saves only on request', async t => {
  const page = await remote(t);
  for (const side of ['left','right']) {
    await page.click('[data-layout="' + side + '"]');
    await page.click('#quickMouse');
    const box = await page.locator('#bindings').boundingBox();
    assert.ok(side === 'left' ? box.x < 200 : box.x + box.width > 1080);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'mouseTab');
    await page.click('#bindingRows .preset');
    await page.click(side === 'left' ? '#cancelBindings' : '#saveBindings');
    await page.reload();
    assert.deepEqual(await page.evaluate(() => bindings.mouse), side === 'left'
      ? await page.evaluate(() => defaultBindings().mouse)
      : {primary:'CROSS',middle:'RELEASE_ALL',secondary:'CIRCLE'});
  }
});

test('one-handed voice setup validates phrases and applies the saved preset to speech', async t => {
  const page = await voicePage(t);
  await page.setViewportSize({width:360,height:640});
  await page.click('[data-layout="right"]');
  await page.click('#quickVoice');
  await page.click('#bindingRows .preset');
  assert.ok(await page.evaluate(() => ['bindings','bindingRows'].every(id => {
    const el = document.getElementById(id);
    return el.scrollWidth <= el.clientWidth;
  })));
  await page.click('#cancelBindings');
  await page.click('#quickVoice');
  const cross = page.getByLabel('Phrase for Cross',{exact:true});
  assert.equal(await cross.inputValue(),'');
  await page.click('#bindingRows .preset');
  assert.equal(await cross.inputValue(),'jump');
  await cross.fill('stop');
  await page.click('#saveBindings');
  assert.equal(await cross.getAttribute('aria-invalid'),'true');
  await cross.fill('jump');
  await page.click('#saveBindings');
  await page.reload();
  await page.locator('#voicePanel > summary').click();
  await listen(page);
  await say(page,'Jump');
  await say(page,'Go back');
  await say(page,'Run');
  await say(page,'Stop');
  assert.deepEqual(await sent(page), [
    button('CROSS','tap',1), button('CIRCLE','tap',2),
    {type:'stick',stick:'left',phase:'start',x:0,y:-1,seq:3}, release(4)
  ]);
});

test('voice presses carry their original session and cannot survive a reconnect', async t => {
  const page = await voicePage(t);
  await listen(page);
  await say(page,'Move up');
  await say(page,'Press cross');
  assert.deepEqual(await page.evaluate(() => commands.splice(0).map(c => c.voice_session)), ['session-1','session-1']);
  await page.evaluate(() => render({...lastState, voice_session:'session-2'}));
  await say(page,'Press Right');
  assert.deepEqual((await sent(page)).map(c => c.phase), ['end']);
  assert.equal(await page.evaluate(() => sessions[0].aborted), true);
});

test('typed stop releases manual holds while Assist is pending', async t => {
  const page = await voicePage(t);
  await page.locator('#holdMode').check();
  await page.locator('[data-hold="R2"]').click();
  await requestAssist(page,'waiting');
  await typeVoice(page,'stop');
  assert.deepEqual(await sent(page), [button('R2','press',1),release(2)]);
  assert.equal(await page.locator('#held').textContent(), 'Held: none');
});

test('releasing one of two stick keys only sends a continuation frame', async t => {
  const page = await remote(t);
  await page.locator('#editBindings').click();
  await page.getByRole('combobox',{name:'Left stick up',exact:true}).selectOption('w');
  await page.getByRole('combobox',{name:'Left stick right',exact:true}).selectOption('d');
  await page.locator('#saveBindings').click();
  await page.locator('#useKeys').click();
  await page.keyboard.down('w');
  await page.keyboard.down('d');
  await page.keyboard.up('d');
  await page.keyboard.up('w');
  assert.deepEqual((await sent(page)).map(c => c.phase), ['start','start','move','end']);
});

test('direct voice uses saved phrases with manual movement and never interprets an agent request', async t => {
  const page = await voicePage(t);
  await page.locator('#voiceSettings summary').click();
  for (const phrase of ['stop','press left','cross','pause','jump and turn']) {
    await page.locator('#voicePhrase').fill(phrase);
    await page.locator('#voicePhrase').press('Enter');
    assert.equal(await page.locator('#voiceAliases button').count(), 0);
  }
  await page.locator('#voicePhrase').fill('Jump');
  await page.locator('#voicePhrase').press('Enter');
  await page.reload();
  await page.locator('#voicePanel > summary').click();
  await page.locator('#holdMode').check();
  await page.locator('[data-hold="Right"]').click();
  await listen(page);
  await say(page,'Jump!');
  await say(page,'Press R one.');
  await say(page,'open gta 6');
  await say(page,'press cross and right');
  await say(page,'hold PS');
  await say(page,'turn off');
  assert.deepEqual(await sent(page), [
    {type:'stick',stick:'left',phase:'start',x:1,y:0,seq:1},
    button('CROSS','tap',2),button('R1','tap',3)
  ]);
  assert.equal(await page.locator('#held').textContent(), 'Held: Move Right');
  await say(page,'Stop.');
  await say(page,'Jump');
  assert.deepEqual(await sent(page), [release(4)]);
  assert.match(await page.locator('#voiceState').textContent(), /Paused/);
  await say(page,'Resume controls');
  await say(page,'Jump');
  await say(page,'Microphone off');
  await say(page,'Cross');
  assert.deepEqual(await sent(page), [button('CROSS','tap',5)]);
  assert.equal(await page.evaluate(() => sessions[0].aborted), true);
  await page.locator('#voiceSettings summary').click();
  await page.getByRole('button',{name:'Remove jump'}).click();
  await typeVoice(page,'jump');
  assert.deepEqual(await sent(page), []);
});

test('direct voice holds have a timeout, can be released separately and work without live view', async t => {
  const page = await voicePage(t);
  await page.clock.install();
  await listen(page);
  await say(page,'Move forward');
  await say(page,'hold r 2');
  await say(page,'press cross');
  await say(page,'release r two');
  assert.deepEqual(await sent(page), [
    {type:'stick',stick:'left',phase:'start',x:0,y:-1,seq:1},
    button('R2','press',2),button('CROSS','tap',3),button('R2','release',4)
  ]);
  await page.clock.fastForward(5100);
  assert.deepEqual(await sent(page), [{type:'stick',stick:'left',phase:'end',x:0,y:0,seq:5}]);
  await say(page,'look left');
  await say(page,'look right');
  await say(page,'microphone off');
  assert.deepEqual((await sent(page)).map(c => [c.stick,c.phase,c.x]),[
    ['right','start',-1],['right','end',0],['right','start',1],['right','end',0]
  ]);
  await isNeutral(page);
});

test('direct voice prioritizes a final Stop anywhere in a batch and drops every other action', async t => {
  const page = await voicePage(t);
  await listen(page);
  for (const batch of [['Stop', 'Cross'], ['Right', 'STOP.'], ['Left', 'Pause', 'Resume controls'],
                       ['Release all', 'Right']]) {
    await say(page, 'Hold R2');
    await say(page, ...batch);
    await say(page, 'Press right');
    const [down, ...rest] = await sent(page);
    assert.deepEqual(down, button('R2', 'press', down.seq));
    assert.deepEqual(rest, [release(down.seq + 1)]);
    assert.match(await page.locator('#voiceState').textContent(), /Paused/);
    await isNeutral(page);
    await say(page, 'Resume controls');
  }
  await say(page, 'Hold L1');
  await say(page, 'Cross', 'Microphone off');
  assert.deepEqual((await sent(page)).map(c => c.action), ['press', 'release']);
  assert.equal(await page.evaluate(() => sessions[0].aborted), true);
});

test('direct voice honors newly finalized stops without replaying earlier results', async t => {
  const page = await voicePage(t);
  await listen(page);
  await page.evaluate(() => {
    const mic = sessions[0];
    mic.say('Move forward');
    const pending = Object.assign([{transcript:'Stop'}], {isFinal:false});
    mic.history.push(Object.assign([{transcript:'Cross'}], {isFinal:true}), pending);
    mic.onresult({resultIndex:1,results:mic.history});
    pending.isFinal = true;
    mic.onresult({resultIndex:2,results:mic.history});
    mic.onresult({resultIndex:0,results:mic.history});
    mic.say('Press right');
  });
  assert.deepEqual((await sent(page)).map(c => c.type), ['stick','release_all']);
  assert.match(await page.locator('#voiceState').textContent(), /Paused/);
});

test('direct voice ignores ambiguous, partial, duplicate and batched results', async t => {
  const page = await voicePage(t);
  await listen(page);
  await page.evaluate(() => {
    const mic = sessions[0];
    mic.onresult({resultIndex:0,results:[Object.assign([{transcript:'Cross'}],{isFinal:false})]});
    mic.say('Left');
    mic.onresult({resultIndex:0,results:mic.history});
    mic.say('Circle','Cross');
    mic.history.push(Object.assign([{transcript:'Square'},{transcript:'Cross'}],{isFinal:true}));
    mic.onresult({resultIndex:3,results:mic.history});
    mic.say('Right');
  });
  assert.deepEqual(await sent(page), [button('LEFT','tap',1),button('RIGHT','tap',2)]);
});

test('direct voice setup is opt-in, never falls back to cloud, and typed commands work independently', async t => {
  const page = await voicePage(t,'downloadable');
  await listen(page);
  assert.equal(await page.evaluate(() => installs + sessions.length),0);
  await typeVoice(page,'Press square');
  assert.deepEqual(await sent(page), [button('SQUARE','tap',1)]);
  await page.locator('#voiceInstall').click();
  assert.equal(await page.evaluate(() => installs),1);
  assert.equal(await page.evaluate(() => sessions.length),0);
  await listen(page);
  await page.evaluate(() => sessions[0].onerror({error:'not-allowed'}));
  await say(page,'Press cross');
  assert.match(await page.locator('#voiceNotice').textContent(), /permission denied/);
  assert.deepEqual(await sent(page), []);
});

test('direct voice can cancel setup without starting a delayed microphone', async t => {
  const page = await voicePage(t,'pending');
  await listen(page);
  await page.waitForFunction(() => !!window.resolveCheck);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { window.support = 'available'; window.resolveCheck(); });
  assert.equal(await page.evaluate(() => sessions.length),0);
  assert.deepEqual(await sent(page), []);
});

test('direct voice cannot replay after reset, loss of focus, Assist, editing, or lost connection', async t => {
  const page = await voicePage(t);
  for (const reason of ['blur','reset','assist','edit','disconnect','error','socket']) {
    await listen(page);
    await say(page,'Hold L1');
    const [press] = await sent(page);
    assert.equal(press.action, 'press',reason);
    if (reason === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    if (reason === 'reset') await page.evaluate(seq => sockets[0].reset(seq),press.seq);
    if (reason === 'assist') await requestAssist(page,'waiting');
    if (reason === 'edit') await page.locator('#editBindings').click();
    if (reason === 'disconnect') await page.evaluate(() => render({...lastState,connected:false}));
    if (reason === 'error') await page.evaluate(() => sessions.at(-1).onerror({error:'no-speech'}));
    if (reason === 'socket') await page.evaluate(() => sockets[0].close());
    await say(page,'Press cross');
    assert.equal(await page.evaluate(() => sessions.at(-1).aborted),true,reason);
    assert.equal(await page.locator('#voiceToggle').getAttribute('aria-pressed'),'false',reason);
    const events = await sent(page);
    if (['reset','socket'].includes(reason)) assert.deepEqual(events,[],reason);
    else if (['blur','edit'].includes(reason)) assert.deepEqual(events,[release(press.seq+1)],reason);
    else assert.deepEqual(events,[button('L1','release',press.seq+1)],reason);
    if (reason === 'edit') await page.keyboard.press('Escape');
    if (reason === 'disconnect') await page.evaluate(() => render({...lastState,connected:true}));
    if (reason === 'assist') {
      await typeVoice(page,'Press square');
      assert.deepEqual(await sent(page),[]);
      await requestAssist(page,'ended',2);
    }
    await isNeutral(page);
  }
});

test('direct voice holds share ownership with the keyboard and leave other inputs alone on mic exit', async t => {
  const page = await voicePage(t);
  await listen(page);
  await page.locator('#useKeys').click();
  await page.keyboard.down('q');
  await say(page,'Hold L1');
  await say(page,'Microphone off');
  assert.deepEqual(await sent(page), [button('L1','press',1)]);
  await page.keyboard.up('q');
  assert.deepEqual(await sent(page), [button('L1','release',2)]);
});

test('direct voice fits narrow screens and the emergency release remains reachable', async t => {
  const page = await voicePage(t);
  await page.setViewportSize({width:360,height:640});
  await page.locator('#voiceSettings summary').click();
  await listen(page);
  await say(page,'Move forward');
  await page.evaluate(() => window.scrollTo(0,document.body.scrollHeight));
  assert.ok(await page.locator('#releaseHolds').evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.x + 4,r.y + 10)) &&
      document.documentElement.scrollWidth <= innerWidth;
  }));
  assert.equal(await page.locator('#held').isVisible(), false);
  await page.locator('#releaseHolds').press('Enter');
  await page.keyboard.press('Enter');
  await say(page,'Press Cross');
  assert.deepEqual((await sent(page)).map(c => c.type), ['stick','release_all']);
});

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

async function requestAssist(page, phase = 'active', version = 1) {
  await page.evaluate(({phase,version}) => {
    sockets[0].onmessage({data: JSON.stringify({type:'assist', view:{
      phase, version, title:'Terraria', message:'Checking Games', request_id:'visible-id',
    }})});
  }, {phase,version});
}

test('mapped mouse clicks act only over live video and release on exit or stale picture', async t => {
  const page = await remote(t);
  const picture = page.locator('#screen');
  await page.locator('#editBindings').click();
  await page.locator('#mouseTab').click();
  for (const [name,id] of [['Left click','R2'],['Right click','L2'],['Middle click','RELEASE_ALL']]) {
    await page.getByRole('combobox',{name,exact:true}).selectOption(id);
  }
  await page.locator('#saveBindings').click();
  await page.reload();
  await page.locator('#screenbox').click();
  assert.deepEqual(await sent(page), []);
  await page.evaluate(async () => {
    const original = window.fetch;
    const blob = await new Promise(resolve => document.createElement('canvas').toBlob(resolve,'image/jpeg'));
    window.fetch = (url,options) => url.startsWith('/api/screen.jpg') ? new Response(blob) : original(url,options);
  });
  await page.locator('#live').check();
  await picture.hover();
  await page.mouse.down();
  await page.mouse.down({button:'right'});
  await page.mouse.up({button:'right'});
  await page.mouse.move(5,5);
  await page.mouse.up();
  assert.deepEqual(await sent(page), [button('R2','press',1),button('L2','press',2),
    button('L2','release',3),button('R2','release',4)]);
  await picture.hover();
  await page.mouse.down();
  await page.mouse.down({button:'middle'});
  await page.mouse.up({button:'middle'});
  await page.mouse.up();
  assert.deepEqual(await sent(page), [button('R2','press',5),release(6)]);
  await page.mouse.down();
  await page.evaluate(() => hidePicture('stale'));
  await page.mouse.up();
  assert.deepEqual(await sent(page), [button('R2','press',7),button('R2','release',8)]);
});

test('remapping never hides active Stop and a late source cannot survive a socket reset', async t => {
  const page = await remote(t);
  await page.evaluate(() => { window.voice = createControlSource(); sockets[0].reset(0); });
  assert.equal(await page.evaluate(() => voice('CROSS','tap')),false);
  await page.locator('#editBindings').click();
  await requestAssist(page);
  assert.equal(await page.locator('#bindings').isVisible(),false);
  await page.locator('#editBindings').click();
  assert.equal(await page.locator('#bindings').isVisible(),false);
  await page.keyboard.press('Enter');
  assert.deepEqual(await sent(page), [{type:'assist_stop',request_id:'visible-id',seq:1}]);
});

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
