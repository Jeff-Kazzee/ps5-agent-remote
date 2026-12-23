// Setups: what every click, wheel roll and key does, as plain settings that players can change and share.
// The page loads this first. The built-in setups and the player's own have the same form and pass the
// same check, so a player's setup can do everything ours can. A setup is only ever settings, never code.

const BUTTONS = {
  CROSS: "✕ Cross", CIRCLE: "○ Circle", SQUARE: "□ Square", TRIANGLE: "△ Triangle",
  L1: "L1", R1: "R1", L2: "L2", R2: "R2", L3: "L3", R3: "R3",
  UP: "D-pad up", DOWN: "D-pad down", LEFT: "D-pad left", RIGHT: "D-pad right",
  OPTIONS: "Options", SHARE: "Create", TOUCHPAD: "Touchpad", PS: "PS",
};
const STICKS = {};
for (const side of ["left", "right"]) {
  for (const [way, x, y] of [["up", 0, -1], ["down", 0, 1], ["left", -1, 0], ["right", 1, 0]]) {
    STICKS[(side + "_" + way).toUpperCase()] = {side, x, y, name: `${side === "left" ? "Left" : "Right"} stick ${way}`};
  }
}
const isButton = what => typeof what === "string" && Object.hasOwn(BUTTONS, what);
const isStick = what => typeof what === "string" && Object.hasOwn(STICKS, what);
const partName = what => isButton(what) ? BUTTONS[what] : STICKS[what].name;

// Keys by the name the browser gives them, in lower case. Esc and Tab are missing on purpose:
// Esc always stops everything, and Tab always moves around the page. F13 to F24 are for pedals and switches.
const KEY_NAMES = {" ": "Space", enter: "Enter", backspace: "Backspace", delete: "Delete", insert: "Insert",
  home: "Home", end: "End", pageup: "Page Up", pagedown: "Page Down",
  arrowup: "↑", arrowdown: "↓", arrowleft: "←", arrowright: "→"};
for (const key of "abcdefghijklmnopqrstuvwxyz0123456789-=[];',./`\\") KEY_NAMES[key] = key.toUpperCase();
for (const n of [1, 2, 4, 8, 9, 10, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]) KEY_NAMES["f" + n] = "F" + n;

// What Mouse play can be doing, and what a click or roll can do there besides pressing something.
const MODES = {
  foot: {name: "On foot", special: ["stop", "look", "fight", "sprint"]},
  act: {name: "Acting or fighting", special: ["fight", "last"]},
  aim: {name: "Aiming", special: ["fight"]},
  drive: {name: "Driving", special: ["stop", "look"]},
};
// The wheel that a right-click opens has these pages, with eight spots each, clockwise from the top.
const PAGES = {foot: "First wheel", car: "First wheel while driving", more: "More", buttons: "Other buttons", rest: "Last page"};
const SPOTS = ["Top", "Top right", "Right", "Bottom right", "Bottom", "Bottom left", "Left", "Top left"];
const RING = {
  free: "Free mouse", pause: "Pause", menus: "Menus", look: "Look around", fight: "Fight or act", gun: "Aim",
  driving: "Driving on and off", ride: "Get in or out", roam: "Move any way", hotwire: "Hotwire",
  more: "More", buttons: "Other buttons", rest: "Last page", back: "Back to the first wheel",
};
const SLOTS = {left: "Left-click", middle: "Click the wheel", up: "Roll up", down: "Roll down"};
const HOW = {
  tap: "Press once", hold: "Hold while I hold", switch: "Click on, click off",
  time: "Hold for a time", steps: "Press one after another",
};

// Every number a setup can hold: lowest, highest and normal. Distances are mouse pixels from the
// center, times are milliseconds, and the rest are pushes from 0 to 1. A last true means
// whole numbers only. dead must stay below the shortest distance.
const SLIDERS = {lookSpeed: [1, 10, 5]};
const FEEL = {
  dead: [0, 25, 12], walkFull: [30, 300, 70], walkFrom: [0, 1, 0.4],
  // Pulling back stops the walk. Backing up takes a new pull, once the hand has paused for stopMs.
  stopMs: [0, 1000, 250], lookMs: [500, 10000, 1500],
  steerFull: [40, 400, 120], pedalFull: [30, 300, 70], steerFrom: [0, 1, 0.3], steerCurve: [0.5, 4, 1.1], pedalFrom: [0, 1, 0.3],
  steerRestMs: [0, 2000, 250], steerBackMs: [100, 10000, 1000], handbrakeMs: [0, 5000, 1000],
  // Some games ask for one press to run and another to sprint. Letting the stick rest drops back to a walk.
  sprintPresses: [1, 3, 1, true], sprintGapMs: [100, 1000, 250], walkRestMs: [0, 1000, 250],
  aimSpeed: [0.1, 2, 0.5],
};
const LIMITS = {file: 65536, name: 40, text: 200, actions: 24, parts: 6, wheels: 6, seconds: 5};
const DEFAULT_KEYS = {
  UP: "arrowup", DOWN: "arrowdown", LEFT: "arrowleft", RIGHT: "arrowright", CROSS: "enter", CIRCLE: "backspace",
  TRIANGLE: "t", SQUARE: "s", PS: "p", OPTIONS: "o", SHARE: "c", L1: "q", R1: "e", L2: "1", R2: "3",
};

// What a setup gets when it leaves out the mouse or the wheel.
const PLAIN_MOUSE = {foot: {left: "stop", middle: "look", down: "sprint"}, act: {left: "last", middle: "fight"},
  aim: {left: "R2", middle: "fight"}, drive: {left: "stop", middle: "look"}};
const PLAIN_RING = {
  foot: ["TRIANGLE", "R1", "CIRCLE", "pause", "CROSS", "free", "SQUARE", "more"],
  car: [],
  more: ["driving", "gun", "look", "roam", "menus", "L1", "buttons", "back"],
  buttons: ["UP", "R2", "RIGHT", "R3", "DOWN", "L2", "LEFT", "rest"],
  rest: ["L3", "", "TOUCHPAD", "", "SHARE", "", "PS", "back"],
};

// The one check that every setup passes: built in, saved in this browser, or opened from a file.
// It copies only what it knows, so nothing else in a file gets through. It throws an Error whose
// message the player can read.
function checkSetup(data) {
  const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const fail = message => { throw new Error(message); };
  const section = (v, what) => v === undefined ? {} : isObject(v) ? v : fail(`Its ${what} can't be read.`);
  const list = (v, most, what) => v === undefined ? [] : !Array.isArray(v) || !v.every(isObject) ? fail(`Its ${what} can't be read.`)
    : v.length > most ? fail(`It has more than ${most} ${what}.`) : v;
  const words = (v, most, what) => {
    if (v === undefined) return "";
    if (typeof v !== "string") fail(`Its ${what} isn't text.`);
    // Invisible characters can disguise a name.
    const text = v.replace(/[\p{C}\s]+/gu, " ").trim();
    return text.length > most ? fail(`Its ${what} is longer than ${most} characters.`) : text;
  };
  const number = (v, [low, high, normal, whole], what) => v === undefined ? normal
    : typeof v === "number" && v >= low && v <= high && (!whole || Number.isInteger(v)) ? v
    : fail(`Its ${what} must be a ${whole ? "whole " : ""}number from ${low} to ${high}.`);
  const numbers = (from, ranges) => Object.fromEntries(Object.entries(ranges).map(([key, range]) => [key, number(from[key], range, key)]));
  const one = (v, allowed, what) => v === undefined || v === "" ? "" : allowed(v) ? v : fail(`Its ${what} has a choice this app doesn't know.`);
  const button = (v, what) => one(v, isButton, what);
  const used = new Set();
  const key = (v, what) => {
    const name = one(v, k => typeof k === "string" && Object.hasOwn(KEY_NAMES, k), what);
    if (used.has(name)) fail(`It uses the ${KEY_NAMES[name]} key twice.`);
    if (name) used.add(name);
    return name;
  };

  if (!isObject(data) || !Number.isInteger(data.ps5RemoteSetup)) fail("This isn't a setup file.");
  if (data.ps5RemoteSetup !== 1) fail("This setup was made with a newer version of the app.");
  const out = {
    ps5RemoteSetup: 1,
    name: words(data.name, LIMITS.name, "name") || "My setup",
    game: words(data.game, LIMITS.name, "game"),
    uses: words(data.uses, LIMITS.text, "list of what you need"),
    limits: words(data.limits, LIMITS.text, "note"),
    tried: data.tried === true,
    sliders: numbers(section(data.sliders, "speeds"), SLIDERS),
    feel: numbers(section(data.feel, "mouse settings"), FEEL),
  };
  // Camera speeds in degrees a second, and the right stick push that gives each.
  const camera = data.camera === undefined ? [[1, .25], [30, .5], [90, .8], [180, 1]] : data.camera;
  if (!Array.isArray(camera) || !camera.length || camera.length > 20 || !camera.every((point, i) =>
    Array.isArray(point) && point.length === 2 && point.every(Number.isFinite) && point[0] > (i ? camera[i - 1][0] : 0) &&
    point[0] <= 1000 && point[1] >= 0 && point[1] <= 1)) fail("Its camera speeds can't be read.");
  out.camera = camera.map(point => [...point]);
  // Buttons the page keeps down or presses by itself. Leaving one out leaves out that control.
  for (const name of ["sprint", "aim", "attack", "gas", "brake", "handbrake", "vehicle"]) out[name] = button(data[name], name + " button");
  const ids = new Set();
  out.actions = list(data.actions, LIMITS.actions, "buttons").map(action => {
    if (typeof action.id !== "string" || !/^a\d{1,4}$/.test(action.id) || ids.has(action.id)) fail("Its buttons can't be read.");
    ids.add(action.id);
    const how = one(action.how, v => typeof v === "string" && Object.hasOwn(HOW, v), "buttons") || "tap";
    if (action.parts !== undefined && !Array.isArray(action.parts)) fail("Its buttons can't be read.");
    const parts = action.parts || [];
    if (parts.length > LIMITS.parts) fail(`One of its buttons does more than ${LIMITS.parts} things.`);
    if (!parts.every(part => isButton(part) || isStick(part))) fail("One of its buttons presses something this app doesn't know.");
    return {
      id: action.id, name: words(action.name, LIMITS.name, "button name") || "Button", how, parts: [...parts],
      // How long "time" holds, and the shortest that "hold" does.
      seconds: number(action.seconds, [0.1, LIMITS.seconds, how === "time" ? 1 : 0.1], "button time"),
      key: key(action.key, "buttons"), show: action.show !== false,
    };
  });
  // Pick wheels stay open while the page holds a button. next and previous step through one slot.
  out.wheels = list(data.wheels, LIMITS.wheels, "pick wheels").map(wheel => {
    if (typeof wheel.id !== "string" || !/^w\d{1,4}$/.test(wheel.id) || ids.has(wheel.id)) fail("Its pick wheels can't be read.");
    ids.add(wheel.id);
    return {
      id: wheel.id, name: words(wheel.name, LIMITS.name, "wheel name") || "Wheel",
      hold: button(wheel.hold, "pick wheels") || fail("One of its pick wheels has no button."),
      next: button(wheel.next, "pick wheels"), previous: button(wheel.previous, "pick wheels"),
    };
  });
  const does = special => v => special.includes(v) || isButton(v) || isStick(v) || ids.has(v);
  const mouse = section(data.mouse, "mouse controls");
  out.mouse = Object.fromEntries(Object.entries(MODES).map(([mode, {special}]) => {
    const chosen = section(mouse[mode] ?? PLAIN_MOUSE[mode], "mouse controls");
    return [mode, Object.fromEntries(Object.keys(SLOTS).map(slot => [slot, one(chosen[slot], does(special), "mouse controls")]))];
  }));
  const ring = data.ring === undefined ? PLAIN_RING : section(data.ring, "wheel menu");
  out.ring = Object.fromEntries(Object.keys(PAGES).map(page => {
    const spots = ring[page] ?? [];
    if (!Array.isArray(spots) || spots.length > SPOTS.length) fail("Its wheel menu can't be read.");
    return [page, SPOTS.map((_, i) => one(spots[i], does(Object.keys(RING)), "wheel menu"))];
  }));
  // With one mouse and no keyboard, this is the only way to get the pointer back.
  for (const page of ["foot", "car"]) {
    const spots = out.ring[page];
    if (spots.includes("free") || (page === "car" && !spots.some(Boolean))) continue;
    spots[spots[5] && spots.includes("") ? spots.indexOf("") : 5] = "free";
  }
  const keys = data.keys === undefined ? DEFAULT_KEYS : section(data.keys, "keys");
  out.keys = {};
  for (const what in keys) {
    if (!isButton(what) && !isStick(what)) fail("Its keys press something this app doesn't know.");
    const name = key(keys[what], "keys");
    if (name) out.keys[what] = name;
  }
  return out;
}

// With something to do there, a click that starts a fight acts, and only Aim aims.
const canAct = ({mouse}) => Object.values(mouse.act).some(what => what && what !== "fight");

const BUILT_IN = {
  // What most games agree on. Games differ, so its camera speeds are a middle guess that Look speed can correct.
  any: {
    ps5RemoteSetup: 1, name: "Any game",
    sprint: "L3", aim: "L2", attack: "SQUARE", gas: "R2", brake: "L2",
    actions: [
      {id: "a1", name: "jump", parts: ["CROSS"], show: false},
      {id: "a2", name: "fire", how: "hold", seconds: 0.4, parts: ["R2"], show: false},
      {id: "a3", name: "dodge", parts: ["CIRCLE"], show: false},
    ],
    // Games disagree about the attack button, so a click repeats the last one picked from the wheel.
    mouse: {
      foot: {left: "stop", middle: "fight", up: "a1", down: "sprint"},
      act: {left: "last", middle: "fight", up: "a1", down: "a3"},
      aim: {left: "a2", middle: "fight", up: "TRIANGLE", down: "SQUARE"},
      drive: {left: "stop", middle: "look"},
    },
  },
  gta6: {
    ps5RemoteSetup: 1, name: "GTA 6", game: "Grand Theft Auto VI", uses: "One mouse with a wheel",
    // The game asks for one press to run and another to sprint.
    sliders: {lookSpeed: 6}, feel: {sprintPresses: 2},
    // Measured on a real PS5. The game ignores small pushes and speeds up sharply near the end.
    camera: [[1, .36], [2, .41], [6, .48], [10, .55], [19, .62], [58, .8], [170, 1]],
    sprint: "L3", aim: "L2", gas: "R2", brake: "L2", vehicle: "TRIANGLE",
    // A click stops with the handbrake. The brake pedal would speed up a car that is already going backwards.
    handbrake: "R1",
    actions: [
      {id: "a1", name: "jump", parts: ["CROSS"], show: false},
      {id: "a2", name: "fire", how: "hold", seconds: 0.4, parts: ["R2"], show: false},
      {id: "a3", name: "swap gun", parts: ["TRIANGLE"], show: false},
      {id: "a4", name: "cover", parts: ["R1"], show: false},
      {id: "a5", name: "punch", parts: ["SQUARE"], show: false},
      {id: "a6", name: "block", how: "time", seconds: 1, parts: ["CROSS"], show: false},
      {id: "a7", name: "dodge", parts: ["CROSS"], show: false},
      {id: "a8", name: "use △", parts: ["TRIANGLE"], show: false},
      {id: "a9", name: "focus", parts: ["L3", "R3"], show: false},
      {id: "a10", name: "L1+R1", parts: ["L1", "R1"], show: false},
    ],
    mouse: {
      foot: {left: "stop", middle: "fight", up: "a1", down: "sprint"},
      // Fists never hold the aim button. With it down, the game offers to provoke people instead of punching.
      act: {left: "a5", middle: "fight", up: "a6", down: "a7"},
      aim: {left: "a2", middle: "fight", up: "a3", down: "a4"},
      drive: {left: "stop", middle: "look"},
    },
    ring: {
      foot: ["ride", "a8", "w1", "fight", "pause", "free", "gun", "more"],
      car: ["ride", "hotwire", "w1", "w2", "pause", "free", "look", "more"],
      more: ["driving", "look", "a9", "w3", "menus", "w4", "a10", "back"],
    },
    wheels: [
      {id: "w1", name: "Weapons", hold: "L1", next: "R2", previous: "L2"},
      {id: "w2", name: "Radio", hold: "LEFT"}, {id: "w3", name: "Partner", hold: "RIGHT"}, {id: "w4", name: "Places", hold: "DOWN"},
    ],
  },
};

// setups holds each one ready to play, and raw the checked settings behind it.
const setups = {}, raw = {};
function addSetup(id, data) {
  raw[id] = checkSetup(data);
  const keyMap = new Map(Object.entries(raw[id].keys).map(([what, key]) => [key, what]));
  for (const action of raw[id].actions) if (action.key) keyMap.set(action.key, action.id);
  setups[id] = {...raw[id], ...raw[id].feel, keyMap};
}
for (const id in BUILT_IN) addSetup(id, BUILT_IN[id]);

// The player's own setups stay in this browser. Each save changes one, so two tabs can't undo each other,
// and one that can't be read is left alone instead of thrown away.
const setupsKey = "ps5-remote-setups";
function savedSetups() {
  try {
    const saved = JSON.parse(localStorage.getItem(setupsKey));
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}
for (const [id, data] of Object.entries(savedSetups())) {
  if (/^my[a-z0-9]+$/.test(id)) try { addSetup(id, data); } catch {}
}
function storeSetup(id, data) {
  if (data) addSetup(id, data);
  else { delete setups[id]; delete raw[id]; }
  try {
    const saved = savedSetups();
    if (data) saved[id] = raw[id];
    else delete saved[id];
    localStorage.setItem(setupsKey, JSON.stringify(saved));
    return true;
  } catch { return false; }
}

// Doing what a setup says. One action can press several buttons and push both sticks. Each part is
// counted, so two actions that share a button both have to let go. Everything an action holds shows as held.
const doing = new Map();   // The actions going on now.
const claims = new Map();  // How many actions want each part.
const ours = new Set();    // Buttons an action put down, not Click to hold.
const tilted = {left: false, right: false};
function tilt(side) {
  if (dragging[side]) return;  // The hand on the stick has it until it lets go.
  let x = 0, y = 0;
  for (const part of claims.keys()) {
    if (isStick(part) && STICKS[part].side === side) { x += STICKS[part].x; y += STICKS[part].y; }
  }
  const far = Math.max(1, Math.hypot(x, y)), on = Boolean(x || y);
  if (on || tilted[side]) send({type: "stick", stick: side, phase: !on ? "end" : tilted[side] ? "move" : "start", x: x / far, y: y / far});
  if (on && side === "left") movement = null;
  tilted[side] = on;
  delete pushed[side];  // Mouse play sends its own again once this ends.
  if (!on && (picking || cursor) && wished[side]) pushStick(side, ...wished[side]);
}
function claim(part) {
  claims.set(part, (claims.get(part) || 0) + 1);
  if (claims.get(part) > 1) return;
  if (isStick(part)) tilt(STICKS[part].side);
  else if (!heldButtons.has(part)) {
    btn(part, "press");
    heldButtons.add(part);
    ours.add(part);
  }
}
function unclaim(part) {
  if (!claims.has(part)) return;
  claims.set(part, claims.get(part) - 1);
  if (claims.get(part)) return;
  claims.delete(part);
  if (isStick(part)) tilt(STICKS[part].side);
  else if (ours.delete(part) && heldButtons.delete(part)) {
    if (!isDown(part) && !holdUntil[part]) btn(part, "release");
    delete pushed[part];
  }
}
// A key, pedal or on-screen button holds it too, and lets go of it later.
const isDown = button => Boolean(document.querySelector(`[data-b="${button}"].down`));
// Another control takes this stick over, so actions stop pushing it.
function takeStick(side) {
  const onSide = part => isStick(part) && STICKS[part].side === side;
  for (const [what, run] of doing) if (run.parts.every(onSide)) { clearTimeout(run.timer); doing.delete(what); }
  for (const run of doing.values()) {
    run.held = run.held.filter(part => !onSide(part));
    run.lost.add(side);
  }
  for (const part of claims.keys()) if (onSide(part)) claims.delete(part);
  tilted[side] = false;
  delete pushed[side];
}
// Forget without sending, for when everything has been released already.
function forgetActions() {
  for (const run of doing.values()) clearTimeout(run.timer);
  doing.clear();
  claims.clear();
  ours.clear();
  tilted.left = tilted.right = false;
}
function later(run, ms, then) { run.timer = setTimeout(() => { then(); showHolds(); }, ms); }
// Let go in the order it was pressed. A pick wheel needs its button to go before the stick.
function finish(what, run) {
  run.finishing = true;
  unclaim(run.held.shift());
  if (run.held.length) later(run, 100, () => finish(what, run));
  else if (run.again) later(run, 50, () => { doing.delete(what); act(what, run.again); });  // The game must see it let go.
  else doing.delete(what);
}
// Let go of a held click at once. What the player switched on stays on.
function drop(what) {
  if (doing.get(what)?.how === "hold") stopAction(what);
}
function stopAction(what) {
  const run = doing.get(what);
  clearTimeout(run.timer);
  run.held.forEach(unclaim);
  doing.delete(what);
  showHolds();
}
const stopActions = () => [...doing.keys()].forEach(stopAction);
function letGo(what, run) {
  run.ending = true;
  if (!run.ready || run.finishing) return;
  clearTimeout(run.timer);
  // Too short a press can be missed by the game.
  const left = run.readyAt + run.shortest - performance.now();
  if (left > 0) later(run, left, () => finish(what, run));
  else finish(what, run);
}
function begin(what, action, ends) {
  const run = {how: action.how, parts: action.parts, held: [], lost: new Set(), shortest: 1000 * (["hold", "time"].includes(action.how) && action.seconds || 0.1), ending: ends};
  doing.set(what, run);
  const press = i => {
    const part = run.parts[i];
    if (!isStick(part) || !run.lost.has(STICKS[part].side)) {
      claim(part);
      run.held.push(part);
    }
    if (action.how === "steps") {
      later(run, 100, () => {
        unclaim(run.held.pop());
        if (i + 1 < run.parts.length) later(run, 150, () => press(i + 1));
        else doing.delete(what);
      });
    } else if (i + 1 < run.parts.length) later(run, 60, () => press(i + 1));  // The game must see L1 before what it changes.
    else {
      run.ready = true;
      run.readyAt = performance.now();
      if (run.ending) letGo(what, run);
    }
  };
  press(0);
}
// what is a button, a stick direction or the id of an action. phase is press, release or tap.
function act(what, phase) {
  const action = isButton(what) || isStick(what) ? {how: "hold", parts: [what]} : setup.actions.find(({id}) => id === what);
  if (!action?.parts.length) return;
  const {how, parts} = action, run = doing.get(what);
  if (phase === "release") {
    if (run?.again) run.again = "tap";
    else if (run && how === "hold") letGo(what, run);
  } else if (run) {
    if (how === "switch") letGo(what, run);
    else if (how === "time" && run.ready && !run.finishing) {  // Again means longer.
      run.readyAt = performance.now();
      letGo(what, run);
    // Still letting go, so start over after that. A quick second click is a second press, but a longer shot goes on.
    } else if (how === "hold" && (run.finishing || (run.ending && !(action.seconds > 0.1)))) run.again = phase;
    else if (how === "hold" && phase === "press") {
      run.ending = false;
      if (run.ready) {
        clearTimeout(run.timer);
        run.readyAt = performance.now();
      }
    }
  } else if (parts.length === 1 && isButton(parts[0]) && !pushed[parts[0]] && !isDown(parts[0]) &&
      (how === "tap" || (how === "hold" && phase === "tap" && !(action.seconds > 0.1)))) {
    btn(parts[0], "tap");
  } else begin(what, action, how === "tap" || how === "time" || (how === "hold" && phase === "tap"));
  showHolds();
}
const heldSticks = () => [...claims.keys()].filter(isStick).map(partName);

// Plain words for what a click, roll or key does.
const named = (what, settings) => isButton(what) || isStick(what) ? partName(what)
  : [...settings.actions, ...settings.wheels].find(({id}) => id === what)?.name || "";
function doesWhat(what, settings, mode) {
  if (what === "stop") return mode === "drive" && !settings.handbrake ? "let go" : "stop";
  if (what === "look") return "look around";
  if (what === "last") return named(clickButton || settings.attack, settings);
  if (what === "fight") return mode === "aim" || mode === "act" ? "done" : aiming() ? "aim"
    : !canAct(settings) ? "" : Object.values(settings.mouse.act).includes("last") ? "act" : "fight";
  if (what === "sprint") {
    const wheel = !sprinting && settings.wheels[0]?.name;
    return !settings.sprint ? wheel || "" : sprinting ? "walk" : wheel ? `sprint, or ${wheel} when still` : "sprint";
  }
  return named(what, settings);
}
function playHint(mode) {
  const [left, middle, up, down] = ["left", "middle", "up", "down"].map(slot => doesWhat(setup.mouse[mode][slot], setup, mode));
  const wheel = [up && "up: " + up, down && "down: " + down, middle && "click: " + middle].filter(Boolean).join(", ");
  return (left && `Click: ${left}. `) + (wheel ? `Wheel ${wheel}. ` : "") + "Right-click: menu.";
}
function describe({how, parts, seconds}) {
  if (!parts.length) return "Choose what it presses.";
  const names = parts.map(partName), all = names.join(" + ");
  if (how === "steps") return `One click presses ${names.join(", then ")}.`;
  if (how === "switch") return `One click turns on ${all}. The next click lets go.`;
  if (how === "time") return `One click holds ${all} for ${seconds} second${seconds === 1 ? "" : "s"}, then lets go.`;
  if (how === "hold") return `Holds ${all} for as long as you hold it${seconds > 0.1 ? `, and at least ${seconds} seconds` : ""}.`;
  return `One click presses ${all}${parts.length > 1 ? " together" : ""}, then lets go.`;
}

// The player's own buttons, under the picture.
function showMine() {
  $("mine").replaceChildren(...setup.actions.filter(action => action.show && action.parts.length).map(action => {
    const el = document.createElement("button"), {id, how} = action;
    el.dataset.mine = id;
    el.textContent = action.name;
    el.title = describe(action);
    const up = e => {
      if (activePointers.get(up) !== e.pointerId) return;
      activePointers.delete(up);
      act(id, "release");
    };
    el.addEventListener("pointerdown", e => {
      pendingHold = canSend() && e.button === 0 ? el : null;
      if (how !== "hold" || !pendingHold || activePointers.has(up)) return;
      activePointers.set(up, e.pointerId);
      act(id, "press");
    });
    for (const type of ["pointerup", "pointerleave", "pointercancel"]) el.addEventListener(type, up);
    el.addEventListener("click", e => {
      if (!canSend() || (e.detail && (how === "hold" || pendingHold !== el))) return;
      pendingHold = null;
      act(id, e.detail ? "press" : how === "hold" ? "tap" : "press");
    });
    return el;
  }));
  markMine();
}
function markMine() {
  for (const el of $("mine").children) {
    const on = doing.has(el.dataset.mine);
    el.classList.toggle("on", on);
    if (setup.actions.find(({id}) => id === el.dataset.mine)?.how === "switch") el.setAttribute("aria-pressed", String(on));
  }
}
function showKeys() {
  $("keyGuide").replaceChildren("Keys: ", ...[...setup.keyMap].flatMap(([key, what]) => {
    const el = document.createElement("kbd");
    el.textContent = KEY_NAMES[key];
    return [el, ` ${doesWhat(what, setup)} · `];
  }), Object.assign(document.createElement("kbd"), {textContent: "Esc"}), " Release all");
}
function listSetups() {
  const group = (label, ids) => {
    const el = document.createElement("optgroup");
    el.label = label;
    el.append(...ids.map(id => new Option(raw[id].name, id)));
    return el;
  };
  const mine = Object.keys(raw).filter(id => !BUILT_IN[id]);
  $("gameSetup").replaceChildren(new Option(raw.any.name, "any"), group("Recommended for one game", ["gta6"]),
    ...(mine.length ? [group("Made by you", mine)] : []));
}

// The editor. Every change is saved at once and can be undone. Lists, buttons and text boxes only, so
// it works with one mouse and no dragging, with only a keyboard, and with voice software that clicks by name.
let editTab = "buttons", undos = [];
const chosen = () => $("gameSetup").value;
const newId = () => "my" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
// The settings as they are now, with the sliders where the player left them.
function current(id) {
  const data = structuredClone(raw[id]);
  for (const key in SLIDERS) if (tuned[id]?.[key] !== undefined) data.sliders[key] = +tuned[id][key];
  return data;
}
function choose(id) {
  releaseLocalInputs();
  listSetups();
  chooseSetup(id);
  saveLayout();
}
// Change, add or remove one setup, then show it. field names what was touched, so choosing three
// times in one list is one step to undo.
function put(id, data, field, note = "Saved.", typed = false) {
  if (!field || undos.at(-1)?.field !== field) {
    undos.push({id, field, before: raw[id] && current(id), chosen: chosen()});
  }
  delete tuned[id];
  const saved = storeSetup(id, data);
  choose(data ? id : "any");
  drawEditor(saved ? note : "This browser couldn't save it. It lasts until you close the page, so save it to a file.", typed);
}
// restart: another choice in the same list replaces the last one, with everything that one added.
function change(field, edit, typed, restart, note) {
  const id = chosen(), last = undos.at(-1);
  const data = restart && last?.field === id + field ? structuredClone(last.before) : current(id);
  edit(data);
  put(id, data, field && id + field, note, typed);
}
function undo() {
  const last = undos.pop();
  if (!last) return;
  delete tuned[last.id];
  storeSetup(last.id, last.before);
  choose(last.chosen);
  drawEditor("Undone.");
}
function nameFor(name) {
  const taken = new Set(Object.values(raw).map(data => data.name));
  let next = name;
  for (let n = 2; taken.has(next); n++) next = name.slice(0, LIMITS.name - 4) + " " + n;
  return next;
}

function make(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
}
const press = (id, textContent, onclick) => make("button", {id, textContent, onclick});
// options are [value, name] pairs, or {group, items} with more of them.
function pick(id, label, options, value, onpick) {
  const option = ([v, name, disabled]) => Object.assign(new Option(name, v), {disabled: Boolean(disabled)});
  const select = make("select", {id}, ...options.map(o => o.group ? make("optgroup", {label: o.group}, ...o.items.map(option)) : option(o)));
  select.value = value;
  select.addEventListener("change", () => onpick(select.value));
  return make("label", {}, label, select);
}
function write(id, label, value, maxLength, onwrite, placeholder = "") {
  const input = make("input", {id, value, maxLength, placeholder, autocomplete: "off"});
  input.addEventListener("change", () => onwrite(input.value));
  return make("label", {}, label, input);
}
function slide(id, label, [min, max], value, onslide) {
  const input = make("input", {id, type: "range", min, max, value});
  input.addEventListener("change", () => onslide(+input.value));
  return make("label", {}, label, input);
}
function checkbox(id, label, checked, ontick) {
  const input = make("input", {id, type: "checkbox", checked});
  input.addEventListener("change", () => ontick(input.checked));
  return make("label", {className: "tick"}, input, label);
}
const buttonChoices = () => ({group: "Buttons", items: Object.entries(BUTTONS)});
const stickChoices = () => ({group: "Sticks", items: Object.keys(STICKS).map(what => [what, partName(what)])});
// A key that something else uses can't be picked, so moving through the list never takes it away.
function keyChoices(data, now) {
  const users = new Map(Object.entries(data.keys).map(([what, key]) => [key, partName(what)]));
  for (const action of data.actions) if (action.key) users.set(action.key, action.name);
  return [["", "No key"], ...Object.entries(KEY_NAMES).map(([key, name]) =>
    key !== now && users.has(key) ? [key, `${name} (used by ${users.get(key)})`, true] : [key, name])];
}

// Nothing may still ask for what was deleted.
function forget(data, id) {
  for (const spots of [...Object.values(data.mouse), ...Object.values(data.ring)]) for (const i in spots) if (spots[i] === id) spots[i] = "";
}
const ownChoices = data => [["My buttons", data.actions], ["Pick wheels", data.wheels]].filter(([, items]) => items.length)
  .map(([group, items]) => ({group, items: items.map(({id, name}) => [id, name])}));

const TABS = {
  buttons: {name: "My buttons", draw(data) {
    const rows = data.actions.map((action, n) => {
      const id = "do-" + action.id, edit = (field, one, typed) => change(id + field, next => one(next.actions[n]), typed);
      const times = [...new Set([0.5, 1, 2, 5, ...(action.how === "time" ? [action.seconds] : [])])].sort((a, b) => a - b);
      const hows = Object.entries(HOW).flatMap(([how, name]) => how === "time"
        ? times.map(s => ["time " + s, `Hold for ${s} second${s === 1 ? "" : "s"}`]) : [[how, name]]);
      const parts = action.parts.length < LIMITS.parts ? [...action.parts, ""] : action.parts;
      return make("fieldset", {}, make("legend", {textContent: action.name}),
        write(id + "-name", "Name", action.name, LIMITS.name, v => edit("-name", a => { a.name = v; }, true)),
        pick(id + "-how", "How it works", hows, action.how === "time" ? "time " + action.seconds : action.how, v => edit("-how", a => {
          const [how, seconds] = v.split(" ");
          a.how = how;
          if (seconds) a.seconds = +seconds;
          else delete a.seconds;
        })),
        ...parts.map((part, i) => pick(id + "-part" + i, i ? "and" : "Press",
          [["", i < action.parts.length ? "Remove" : "Nothing" + (i ? " more" : "")], buttonChoices(), stickChoices()], part,
          v => edit("-part" + i, a => { a.parts[i] = v; a.parts = a.parts.filter(Boolean); }))),
        pick(id + "-key", "Key", keyChoices(data, action.key), action.key, v => edit("-key", a => { a.key = v; })),
        checkbox(id + "-show", "Show a button under the picture", action.show, v => edit("-show", a => { a.show = v; })),
        make("p", {textContent: describe(action)}),
        press(id + "-delete", "Delete " + action.name, () => change("", next => {
          next.actions.splice(n, 1);
          forget(next, action.id);
        })));
    });
    return [
      make("p", {textContent: "One button can do the work of two hands. It can hold L1, push a stick and press Cross with a single click, "
        + "or stay on until you click again. You can also put it on a key here, or on a click under Mouse."}),
      ...rows,
      ...(data.actions.length < LIMITS.actions ? [press("addAction", "Add a button", () => change("", next => {
        let n = 1;
        while (next.actions.some(a => a.id === "a" + n)) n++;
        next.actions.push({id: "a" + n, name: "Button " + n});
      }))] : []),
    ];
  }},
  mouse: {name: "Mouse", draw(data) {
    const specials = {
      stop: mode => mode === "drive" ? "Straighten and stop" : "Stop", look: () => "Look around",
      fight: mode => mode === "foot" ? "Start acting or aiming" : "Stop " + (mode === "aim" ? "aiming" : "acting"),
      sprint: () => "Sprint" + (data.wheels.length ? `, or open ${data.wheels[0].name} when still` : " on and off"),
      last: () => "Press the last button picked from the wheel",
    };
    const modes = Object.keys(MODES).filter(mode => mode === "drive" ? data.gas : mode === "aim" ? data.aim : true);
    const nothing = [["", "Nothing"], buttonChoices()];
    return [
      make("p", {textContent: "This is for Mouse play, where the mouse walks, looks and drives. Right-click always opens the wheel menu, "
        + "and Esc always stops everything."}),
      ...modes.map(mode => make("fieldset", {}, make("legend", {textContent: MODES[mode].name}), ...Object.entries(SLOTS).map(([slot, name]) =>
        pick(`on-${mode}-${slot}`, name, [["", "Nothing"],
          {group: "Mouse play", items: MODES[mode].special.map(what => [what, specials[what](mode)])},
          ...ownChoices(data),
          buttonChoices(), stickChoices()], data.mouse[mode][slot], v => change(`on-${mode}-${slot}`, next => {
          next.mouse[mode][slot] = v;
          // Choosing something that still needs a button gives it the usual one.
          if (v === "last") next.attack ||= "SQUARE";
          if (v === "sprint") next.sprint ||= "L3";
        }, false, true))))),
      make("fieldset", {}, make("legend", {textContent: "Held or pressed for you"}),
        pick("page-aim", "Aim holds", nothing, data.aim, v => change("page-aim", next => { next.aim = v; })),
        pick("page-attack", "Click presses, until you pick another", nothing, data.attack, v => change("page-attack", next => { next.attack = v; })),
        pick("page-sprint", "Sprint presses", nothing, data.sprint, v => change("page-sprint", next => { next.sprint = v; })),
        pick("page-presses", "How many times", [[1, "Once"], [2, "Twice"], [3, "Three times"]], data.feel.sprintPresses,
          v => change("page-presses", next => { next.feel.sprintPresses = +v; })),
        pick("page-gas", "Gas, for driving", nothing, data.gas, v => change("page-gas", next => { next.gas = v; })),
        pick("page-brake", "Brake and reverse", nothing, data.brake, v => change("page-brake", next => { next.brake = v; })),
        pick("page-vehicle", "Get in or out", nothing, data.vehicle, v => change("page-vehicle", next => { next.vehicle = v; })),
        pick("page-handbrake", "Handbrake", nothing, data.handbrake, v => change("page-handbrake", next => { next.handbrake = v; }))),
      make("fieldset", {}, make("legend", {textContent: "How far the mouse moves"}),
        slide("far-walk", "For full walking speed", FEEL.walkFull, data.feel.walkFull, v => change("far-walk", next => { next.feel.walkFull = v; })),
        slide("far-steer", "For full steering", FEEL.steerFull, data.feel.steerFull, v => change("far-steer", next => { next.feel.steerFull = v; }))),
      make("fieldset", {}, make("legend", {textContent: "Camera speed"}),
        make("p", {textContent: "Every game turns its camera at its own speed. This check takes about a minute and only needs clicks. "
          + "First open the game, stand somewhere safe and turn on Live view."}),
        press("checkCamera", "Check the camera speed", startCheck)),
      ...data.wheels.map((wheel, n) => make("fieldset", {}, make("legend", {textContent: "Pick wheel: " + wheel.name}),
        write(`wheel${n}-name`, "Name", wheel.name, LIMITS.name, v => change(`wheel${n}-name`, next => { next.wheels[n].name = v; }, true)),
        pick(`wheel${n}-hold`, "Stays open with", [buttonChoices()], wheel.hold, v => change(`wheel${n}-hold`, next => { next.wheels[n].hold = v; })),
        pick(`wheel${n}-next`, "Roll down", nothing, wheel.next, v => change(`wheel${n}-next`, next => { next.wheels[n].next = v; })),
        pick(`wheel${n}-previous`, "Roll up", nothing, wheel.previous, v => change(`wheel${n}-previous`, next => { next.wheels[n].previous = v; })),
        press(`wheel${n}-delete`, "Delete " + wheel.name, () => change("", next => { next.wheels.splice(n, 1); forget(next, wheel.id); })))),
      ...(data.wheels.length < LIMITS.wheels ? [press("addWheel", "Add a pick wheel",
        () => change("", next => {
        let n = 1;
        while (next.wheels.some(w => w.id === "w" + n)) n++;
        next.wheels.push({id: "w" + n, name: "Wheel " + n, hold: "L1"});
      }))] : []),
    ];
  }},
  ring: {name: "Wheel menu", draw(data) {
    return [
      make("p", {textContent: "This is the wheel that a right-click opens in Mouse play. Move toward a spot and click, or roll to it and click. "
        + "The first spot is ready when it opens, so put what you use most at the top. "
        + "Free mouse gives the pointer back, so it always has a spot. To move it, choose it in another one."}),
      ...Object.entries(PAGES).map(([page, name]) => make("fieldset", {}, make("legend", {textContent: name}),
        ...(page === "car" && !data.ring.car.some(Boolean) ? [make("p", {textContent: "Empty, so driving uses the first wheel."})] : []),
        ...SPOTS.map((spot, i) => {
          const now = data.ring[page][i], keep = now === "free" && (page === "foot" || page === "car");
          return pick(`ring-${page}-${i}`, spot, keep ? [["free", "Free mouse"]] : [["", "Nothing"],
            {group: "Mouse play", items: Object.entries(RING)},
            ...ownChoices(data), buttonChoices(), stickChoices()], now, v => change(`ring-${page}-${i}`, next => {
            const spots = next.ring[page];
            if (v === "free" && (page === "foot" || page === "car") && spots.includes(v)) spots[spots.indexOf(v)] = spots[i];
            spots[i] = v;
            if (v === "gun") next.aim ||= "L2";
            if (v === "ride") next.vehicle ||= "TRIANGLE";
            if (v === "ride" || v === "driving") next.gas ||= "R2";
          }, false, true));
        }))),
    ];
  }},
  keys: {name: "Keys", draw(data) {
    return [
      make("p", {textContent: "Switches and pedals that act as a keyboard work here too. Click an empty part of the page before you play with keys. "
        + "Esc always stops everything, so it isn't in the list."}),
      make("fieldset", {}, make("legend", {textContent: "PS5 controls"}), ...[...Object.keys(BUTTONS), ...Object.keys(STICKS)].map(what =>
        pick("key-" + what, partName(what), keyChoices(data, data.keys[what]), data.keys[what] || "", v => change("key-" + what, next => {
          if (v) next.keys[what] = v;
          else delete next.keys[what];
        })))),
      ...(data.actions.length ? [make("fieldset", {}, make("legend", {textContent: "My buttons"}), ...data.actions.map((action, n) =>
        pick("key-" + action.id, action.name, keyChoices(data, action.key), action.key,
          v => change("key-" + action.id, next => { next.actions[n].key = v; }))))] : []),
    ];
  }},
  share: {name: "Save and share", draw(data) {
    const about = (field, label, most, placeholder) =>
      write("about-" + field, label, data[field], most, v => change("about-" + field, next => { next[field] = v; }, true), placeholder);
    return [
      make("fieldset", {}, make("legend", {textContent: "About this setup"}),
        about("name", "Name", LIMITS.name, ""), about("game", "Game", LIMITS.name, "Any"),
        about("uses", "What you need", LIMITS.text, "One mouse"), about("limits", "What it can't do yet", LIMITS.text, ""),
        checkbox("about-tried", "I have played with it on a real PS5", data.tried, v => change("about-tried", next => { next.tried = v; }))),
      make("p", {textContent: "Save it to a file to keep a copy or give it to someone. They choose Open a file here and can change anything. "
        + "The file holds only the settings and words you see here. It has no PS5 name, account or sign-in."}),
      ...(playsAlone(data) ? [make("p", {textContent: PLAYS_ALONE})] : []),
      press("saveFile", "Save to a file", saveFile),
      make("details", {}, make("summary", {textContent: "See everything in the file"}), make("pre", {textContent: JSON.stringify(data, null, 2)})),
      make("fieldset", {}, make("legend", {textContent: "This setup"}),
        press("copySetup", "Make another copy", () => copySetup()),
        press("deleteSetup", "Delete " + data.name, () => put(chosen(), undefined, "", `Deleted ${raw[chosen()].name}. Undo brings it back.`))),
    ];
  }},
};
const PLAYS_ALONE = "It has buttons that play a short move by themselves. Some online games don't allow that, so check the game's rules.";
const playsAlone = data => data.actions.some(({how, parts}) => how === "steps" || (["tap", "time"].includes(how) && parts.length > 1));

function copySetup() {
  const data = current(chosen()), name = data.name;
  put(newId(), {...data, tried: false, name: nameFor("My " + name.replace(/^My /, "").slice(0, LIMITS.name - 7))}, "",
    `This is your own copy of ${name}. Change anything.`);
}
function saveFile() {
  const data = current(chosen());
  const link = make("a", {
    href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], {type: "application/json"})),
    download: (data.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "setup") + ".json",
  });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  $("editNote").textContent = `Saved ${link.download}. Look in your downloads.`;
}
async function openFile(file) {
  let data;
  try {
    if (file.size > LIMITS.file) throw new Error("It is too big to be a setup.");
    let content;
    try { content = JSON.parse(await file.text()); } catch { throw new Error("This isn't a setup file."); }
    data = checkSetup(content);
  } catch (error) {
    $("editNote").textContent = `Couldn't open ${file.name}. ${error.message} Nothing changed.`;
    return;
  }
  data.name = nameFor(data.name);
  editTab = "share";
  put(newId(), data, "", `Opened ${data.name}. Undo goes back to what you had.${playsAlone(data) ? " " + PLAYS_ALONE : ""}`);
}
// The camera check. It finds the smallest push that turns this game's camera, then times one full turn at
// three pushes. Both clicks of a turn come equally late, so a slow hand gives the same answer as a fast one.
let checking = null;
const CHECK_STEPS = 4;
function startCheck() {
  if (!canSend() || !pictureShown()) {
    $("editNote").textContent = "Turn on Live view first, with the game on the picture.";
    return;
  }
  $("editor").close();
  if (!$("mousePlay").checked) $("mousePlay").click();
  setMenus(false);
  checking = {step: 0, push: 0, from: 0, turning: false, seenAt: 0, points: []};
  showPlay();
}
function checkWords() {
  const {step, turning, seenAt} = checking, count = `Step ${step + 1} of ${CHECK_STEPS}. `;
  if (!turning) {
    return ["Click to start", count + (step ? "Find something easy to spot. You will click each time it passes the middle."
      : "The push starts very small and grows. Click as soon as the picture turns.")];
  }
  if (!step) return ["Click when it turns", count + "Nothing moves at first. Wait for it."];
  return seenAt ? ["Click when it comes back", count + "Wait for the same thing to pass the middle again."]
    : ["Click when it passes the middle", count + "Pick anything easy to spot, and click when it is in the middle."];
}
function nextCheck() {
  const now = performance.now(), {step} = checking;
  if (!checking.turning) {
    // Full speed first, then two steps down toward the smallest push.
    if (step) checking.push = +(checking.from + (1 - checking.from) * (CHECK_STEPS - step) / (CHECK_STEPS - 1)).toFixed(2);
    Object.assign(checking, {turning: true, startedAt: now, seenAt: 0});
    turnCheck();
  } else if (!step) {
    checking.from = checking.push;
    endStep();
  } else if (!checking.seenAt) checking.seenAt = now;
  else if (now - checking.seenAt > 700) {  // Sooner is a double click.
    checking.points.unshift([+(360000 / (now - checking.seenAt)).toFixed(1), checking.push]);
    endStep();
  }
  if (checking) showPlay();
}
function endStep() {
  pushStick("right", 0, 0);
  checking.turning = false;
  checking.step++;
  if (checking.step === CHECK_STEPS) endCheck();
}
function turnCheck() {
  const run = checking;
  if (!run?.turning) return;
  if (!canPlay()) return stopPlaying();
  const seconds = (performance.now() - run.startedAt) / 1000;
  if (!run.step) run.push = +(0.05 + 0.03 * seconds).toFixed(2);
  if (!run.step && run.push > 0.8) return endCheck("The camera didn't turn.");
  if (run.step && seconds > 120) {  // Some games hardly turn at a small push. The faster turns are enough.
    if (!run.points.length) return endCheck("There was no second click.");
    endStep();
    return checking && showPlay();
  }
  pushStick("right", run.push, 0);
  setTimeout(turnCheck, 50);
}
function endCheck(problem) {
  const {from, points} = checking, camera = [[1, from], ...points];
  // A missed turn or an early click gives a slower turn for a harder push.
  if (!camera.every(([speed, push], i) => !i || (speed > camera[i - 1][0] && push > camera[i - 1][1]))) problem ||= "The turns didn't fit together.";
  stopPlaying();
  $("editor").showModal();
  if (problem) drawEditor(problem + " Nothing changed. You can try again.");
  else change("", next => { next.camera = camera; }, false, false, "The camera now matches this game. Undo goes back.");
}

// Put new content in place, but leave the list being used where it is. Replacing it would lose what
// a keyboard user has typed so far to find a choice.
function refresh(box, fresh, using) {
  const now = [...box.childNodes], i = now.findIndex(node => node.contains(using)), twin = fresh[i];
  if (twin?.nodeName !== now[i]?.nodeName || (now[i] === using && (twin.id !== using.id || twin.value !== using.value))) {
    return box.replaceChildren(...fresh);
  }
  if (now[i] !== using) refresh(now[i], [...twin.childNodes], using);
  now.forEach((node, n) => { if (n !== i) node.remove(); });
  now[i].before(...fresh.slice(0, i));
  now[i].after(...fresh.slice(i + 1));
}
// A text box reports its change while the click that left it is still going on. Replacing the page then
// would swallow that click, so only the words change. Typing never adds or removes anything else.
function reword(old, fresh) {
  if (old.nodeType === Node.TEXT_NODE) { if (old.data !== fresh.data) old.data = fresh.data; }
  else if (old.matches("input:not([type])")) old.value = fresh.value;
  else old.childNodes.forEach((node, i) => reword(node, fresh.childNodes[i]));
}
function drawEditor(note = "", typed = false) {
  const id = chosen(), own = !BUILT_IN[id], body = $("editBody");
  const focused = $("editor").contains(document.activeElement) ? document.activeElement.id : "", top = body.scrollTop;
  $("editTitle").textContent = raw[id].name;
  $("editUndo").disabled = !undos.length;
  $("editTabs").hidden = !own;
  for (const el of $("editTabs").children) el.setAttribute("aria-pressed", String(el.dataset.tab === editTab));
  const fresh = own ? TABS[editTab].draw(current(id)) : [
    make("p", {textContent: "This setup comes with the app. Make your own copy, then change what every click, key and button does. "
      + "Please do: nobody knows better than you what works for you."}),
    press("copySetup", "Make my own copy", () => copySetup()),
  ];
  $("editNote").textContent = note;
  if (typed) return body.childNodes.forEach((node, i) => reword(node, fresh[i]));
  const using = body.contains(document.activeElement) && document.activeElement.matches("select, input") && document.activeElement;
  if (using) refresh(body, fresh, using);
  else body.replaceChildren(...fresh);
  if (!$("editor").open) return;
  body.scrollTop = top;
  if (using && using === document.activeElement) return;
  // What had the focus may be gone or drawn again.
  const next = focused && $(focused);
  (next && !next.disabled ? next : $("editTabs").querySelector('[aria-pressed="true"]:not([hidden] *)') || $("editDone")).focus({preventScroll: true});
}
function startSetups() {
  listSetups();
  for (const [tab, {name}] of Object.entries(TABS)) {
    const el = press("tab-" + tab, name, () => { editTab = tab; drawEditor(); $("editBody").scrollTop = 0; });
    el.dataset.tab = tab;
    $("editTabs").append(el);
  }
  $("customize").addEventListener("click", () => {
    if (assistView?.phase === "active") return;  // The editor would cover Stop.
    releaseLocalInputs(true);
    undos = [];
    $("editor").showModal();
    drawEditor();
    $("editBody").scrollTop = 0;
  });
  $("editUndo").addEventListener("click", undo);
  $("editDone").addEventListener("click", () => $("editor").close());
  $("openFile").addEventListener("click", () => $("setupFile").click());
  $("setupFile").addEventListener("change", async () => {
    const [file] = $("setupFile").files;
    if (file) await openFile(file);
    $("setupFile").value = "";  // So the same file can be opened again.
  });
}
