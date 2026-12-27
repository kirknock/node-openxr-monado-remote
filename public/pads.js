// Touchpad page: drag pads and bars to move the HMD and controllers.
// REL: distance from the centre is a speed (joystick), release stops. ABS: the pad maps onto ABS_RANGES and
// dragging places the pose. Layout: left controller | HMD | right controller (mirrored).

import { $, el, connect, send, initConnectionBar, renderConnection, poseText } from './common.js';

/** ABS mapping of each surface: pad axis -> [pose key, inverted]. Inverted when "up"/"right" lowers the value. */
const ABS_MAP = {
  hmd: {
    move: { x: ['x'], y: ['z', true] }, // up = forward = -Z
    height: { y: ['y'] },
    rotate: { x: ['yaw', true], y: ['pitch'] }, // right = negative yaw
    roll: { x: ['roll', true] },
  },
  hand: {
    move: { x: ['x'], y: ['y'] },
    depth: { y: ['z', true] },
    rotate: { x: ['yaw', true], y: ['pitch'] },
    roll: { x: ['roll', true] },
  },
};
const MODE_KEY = 'nodexr-pads-modes';

let state = null;
/** column target -> components with release(force) and render(state) */
const columns = { left: [], hmd: [], right: [] };
const modes = loadModes();

// ---------------------------------------------------------------- Sending (coalesced per animation frame)

const queued = new Map();
const lastSent = new Map();
let raf = 0;

function sendSoon(key, msg) {
  queued.set(key, msg);
  if (!raf) raf = requestAnimationFrame(flush);
}

/** Releases go out at once: rAF does not run in a hidden tab. */
function sendNow(key, msg) {
  queued.set(key, msg);
  flush();
}

function flush() {
  cancelAnimationFrame(raf);
  raf = 0;
  for (const [key, msg] of queued) {
    const json = JSON.stringify(msg);
    if (lastSent.get(key) === json) continue;
    lastSent.set(key, json);
    send(msg);
  }
  queued.clear();
}

function loadModes() {
  try {
    return JSON.parse(localStorage.getItem(MODE_KEY)) || {};
  } catch {
    return {};
  }
}

function saveModes() {
  try {
    localStorage.setItem(MODE_KEY, JSON.stringify(modes));
  } catch {
    // private mode: modes just are not remembered
  }
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
/** pad coordinate u in [-1, 1] <-> pose value in range */
const toValue = (u, [lo, hi], inv) => lo + ((inv ? -u : u) + 1) / 2 * (hi - lo);
const toUnit = (v, [lo, hi], inv) => clamp((2 * (v - lo)) / (hi - lo) - 1, -1, 1) * (inv ? -1 : 1);

// ---------------------------------------------------------------- Components

/**
 * Hold button: pressed while the pointer is down on it.
 * @param {() => boolean} [instead] called on press; returning true handles the press instead of holding
 */
function holdButton(column, label, msg, instead = () => false) {
  const b = el('button', { type: 'button', className: 'tp-btn', textContent: label });
  let down = false;
  const set = (pressed) => {
    if (pressed === down) return;
    down = pressed;
    b.classList.toggle('active', pressed);
    send({ ...msg, pressed });
  };
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (instead()) return;
    set(true);
    try {
      b.setPointerCapture(e.pointerId);
    } catch {
      // pointer already gone
    }
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => set(false));
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  columns[column].push({ release: () => set(false) });
  return b;
}

/** Start dragging on pointerdown and report normalised positions until the pointer is released. */
function draggable(node, { onMove, onEnd }) {
  let pointer = null;
  const pos = (e) => {
    const r = node.getBoundingClientRect();
    return {
      x: clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1),
      y: clamp(1 - ((e.clientY - r.top) / r.height) * 2, -1, 1),
    };
  };
  node.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.tp-chip') || pointer !== null) return;
    e.preventDefault();
    pointer = e.pointerId;
    try {
      node.setPointerCapture(e.pointerId);
    } catch {
      // pointer already gone
    }
    node.classList.add('dragging');
    onMove(pos(e));
  });
  node.addEventListener('pointermove', (e) => {
    if (e.pointerId === pointer) onMove(pos(e));
  });
  const end = (e) => {
    if (e.pointerId !== pointer) return;
    pointer = null;
    node.classList.remove('dragging');
    flush(); // the last position goes out now, not on the next frame (which a hidden tab never gets)
    onEnd();
  };
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) node.addEventListener(ev, end);
  node.addEventListener('contextmenu', (e) => e.preventDefault());
  return { dragging: () => pointer !== null };
}

/**
 * Pad (2D), vertical bar or horizontal bar driving one touchpad axis of a target.
 * @param {object} o
 * @param {'hmd'|'left'|'right'} o.target
 * @param {string} o.control axis name, see simulator.js AXES
 * @param {'pad'|'vbar'|'hbar'|'stick'} o.shape
 * @param {string} [o.label]
 */
function surface({ target, control, shape, label }) {
  const axes = { pad: 'xy', stick: 'xy', vbar: 'y', hbar: 'x' }[shape];
  const map = ABS_MAP[target === 'hmd' ? 'hmd' : 'hand'][control];
  const modeKey = `${target}:${control}`;
  const node = el('div', { className: `tp-surface tp-${shape}` });
  const dot = el('div', { className: 'tp-dot' });
  node.append(dot);
  if (label) node.append(el('span', { className: 'tp-label', textContent: label }));

  const mode = () => (map ? modes[modeKey] || 'rel' : 'rel');
  let chip = null;
  if (map) {
    chip = el('button', { type: 'button', className: 'tp-chip' });
    const showMode = () => {
      chip.textContent = mode().toUpperCase();
      chip.classList.toggle('abs', mode() === 'abs');
      chip.title = mode() === 'abs' ? 'ABS: drag to place the pose' : 'REL: drag to move, release to stop';
    };
    chip.addEventListener('click', () => {
      release();
      modes[modeKey] = mode() === 'abs' ? 'rel' : 'abs';
      saveModes();
      showMode();
      render(state);
    });
    showMode();
    node.append(chip);
  }

  const place = (u) => {
    node.style.setProperty('--x', `${((u.x + 1) / 2) * 100}%`);
    node.style.setProperty('--y', `${((1 - u.y) / 2) * 100}%`);
  };
  const axisKey = `axis:${modeKey}`;
  const release = () => sendNow(axisKey, { type: 'axis', target, control, x: 0, y: 0 });

  const drag = draggable(node, {
    onMove(p) {
      const u = { x: axes.includes('x') ? p.x : 0, y: axes.includes('y') ? p.y : 0 };
      place(u);
      if (mode() === 'rel') {
        sendSoon(axisKey, { type: 'axis', target, control, x: round(u.x), y: round(u.y) });
        return;
      }
      const ranges = state?.absRanges?.[target === 'hmd' ? 'hmd' : 'controller'];
      if (!ranges) return;
      const values = {};
      for (const [axis, [key, inv]] of Object.entries(map)) values[key] = round(toValue(u[axis], ranges[key], inv));
      sendSoon(`pose:${modeKey}`, { type: 'pose', target, values });
    },
    onEnd() {
      if (mode() === 'rel') {
        place({ x: 0, y: 0 });
        release();
      }
    },
  });

  function render(s) {
    if (drag.dragging()) return;
    if (mode() === 'rel' || !s) {
      place({ x: 0, y: 0 });
      return;
    }
    const ranges = s.absRanges[target === 'hmd' ? 'hmd' : 'controller'];
    const pose = target === 'hmd' ? s.head : s.rel[target];
    const u = { x: 0, y: 0 };
    for (const [axis, [key, inv]] of Object.entries(map)) {
      u[axis] = toUnit(key in pose.position ? pose.position[key] : pose[key], ranges[key], inv);
    }
    place(u);
  }

  columns[target].push({ release: () => drag.dragging() || mode() === 'rel' ? release() : undefined, render });
  render(state);
  return node;
}

/** Trigger / squeeze: On (hold = 1.0), a bar to drag the value, Lock to keep it after release. */
function analogBar(hand, control, caption) {
  const bar = el('div', { className: 'tp-surface tp-abar' }, el('div', { className: 'tp-fill' }));
  if (control === 'trigger') bar.append(el('div', { className: 'tp-threshold', title: 'click at 90%' }));
  const lock = el('button', { type: 'button', className: 'tp-btn', textContent: 'Lock' });
  const key = `analog:${hand}:${control}`;
  let locked = false;
  let value = 0;
  const fill = (v) => bar.style.setProperty('--v', String(v));
  // without Lock, On is held like any button; with Lock, a press toggles between full value and 0
  const on = holdButton(hand, 'On', { type: 'button', hand, button: control }, () => {
    if (locked) setValue(value >= 1 ? 0 : 1, true);
    return locked;
  });
  const setValue = (v, now) => {
    value = v;
    fill(v);
    on.classList.toggle('latched', locked && v >= 1);
    (now ? sendNow : sendSoon)(key, { type: 'analog', hand, control, value: round(v) });
  };
  const setLocked = (state) => {
    locked = state;
    lock.classList.toggle('locked', state);
    if (!state) setValue(0, true);
  };
  lock.addEventListener('click', () => setLocked(!locked));

  const drag = draggable(bar, {
    onMove: (p) => setValue((p.y + 1) / 2, false),
    onEnd: () => {
      if (!locked) setValue(0, true);
    },
  });

  columns[hand].push({
    release(force) {
      if (force) setLocked(false);
      else if (!locked && value) setValue(0, true);
    },
    render(s) {
      if (!drag.dragging() && s) fill(s[hand][control]);
    },
  });
  return el('div', { className: 'tp-analog' },
    on, bar, lock, el('span', { className: 'tp-cap', textContent: caption }));
}

/** Vertical bar between two hold buttons (HMD height, controller depth). */
function barGroup(target, control, [topLabel, topAction], [bottomLabel, bottomAction], caption) {
  return el('div', { className: 'tp-vgroup' },
    holdButton(target, topLabel, { type: 'input', target, action: topAction }),
    surface({ target, control, shape: 'vbar' }),
    holdButton(target, bottomLabel, { type: 'input', target, action: bottomAction }),
    caption ? el('span', { className: 'tp-cap', textContent: caption }) : null);
}

function rollRow(target) {
  return el('div', { className: 'tp-roll' },
    holdButton(target, '◀', { type: 'input', target, action: 'rollLeft' }),
    surface({ target, control: 'roll', shape: 'hbar', label: 'Roll' }),
    holdButton(target, '▶', { type: 'input', target, action: 'rollRight' }));
}

function footer(target, releaseLabel) {
  const reset = el('button', { type: 'button', className: 'tp-btn', textContent: 'Reset' });
  reset.addEventListener('click', () => send({ type: 'reset', target }));
  const rel = el('button', { type: 'button', className: 'tp-btn', textContent: releaseLabel });
  rel.addEventListener('click', () => (target === 'hmd' ? releaseAll() : releaseColumn(target, true)));
  return row(reset, rel);
}

const row = (...children) => el('div', { className: 'tp-row' }, ...children);
/** A row that takes a share of the column height (tp-top / tp-grow, see style.css). */
const growRow = (cls, ...children) => el('div', { className: `tp-row ${cls}` }, ...children);

function controllerColumn(hand) {
  const btn = (label, button) => holdButton(hand, label, { type: 'button', hand, button });
  return el('section', { className: `card tp-col ${hand}${hand === 'right' ? ' mirror' : ''}` },
    el('h2', { textContent: hand === 'left' ? 'Left controller' : 'Right controller' }),
    growRow('tp-top',
      row(analogBar(hand, 'trigger', 'Trigger'), analogBar(hand, 'squeeze', 'Squeeze')),
      el('div', { className: 'tp-stickbox' },
        // the wrapper is a size container, so the stick stays round whatever room is left
        el('div', { className: 'tp-stickwrap' }, surface({ target: hand, control: 'stick', shape: 'stick' })),
        row(btn('A / X', 'a'), btn('B / Y', 'b')),
        row(btn('Menu', 'system'), btn('Stick', 'stickClick'))),
    ),
    // stacked, or side by side on wide landscape screens (style.css)
    el('div', { className: 'tp-pads' },
      growRow('tp-grow', surface({ target: hand, control: 'move', shape: 'pad', label: 'Move X / Y' }),
        barGroup(hand, 'depth', ['Fwd', 'forward'], ['Back', 'back'])),
      growRow('tp-grow', surface({ target: hand, control: 'rotate', shape: 'pad', label: 'Yaw / pitch' }),
        el('div', { className: 'tp-vgroup tp-spacer' }))),
    rollRow(hand),
    el('pre', { className: 'readout', id: `readout-${hand}` }),
    footer(hand, 'Release'),
  );
}

function hmdColumn() {
  return el('section', { className: 'card tp-col hmd' },
    el('h2', { textContent: 'HMD' }),
    growRow('tp-grow', barGroup('hmd', 'height', ['Up', 'up'], ['Down', 'down'], 'Height'),
      el('div', { className: 'tp-stack' },
        surface({ target: 'hmd', control: 'move', shape: 'pad', label: 'Move X / Z' }),
        surface({ target: 'hmd', control: 'rotate', shape: 'pad', label: 'Yaw / pitch' }))),
    rollRow('hmd'),
    el('pre', { className: 'readout', id: 'readout-hmd' }),
    footer('hmd', 'Release all'),
  );
}

function releaseColumn(target, force) {
  for (const c of columns[target]) c.release(force);
}

function releaseAll() {
  for (const target of Object.keys(columns)) releaseColumn(target, true);
  send({ type: 'releaseAll' });
}

// ---------------------------------------------------------------- Rendering

function render(s) {
  state = s;
  renderConnection(s);
  for (const list of Object.values(columns)) for (const c of list) c.render?.(s);
  $('#readout-hmd').textContent = poseText(s.head);
  for (const hand of ['left', 'right']) {
    const h = s[hand];
    $(`#readout-${hand}`).textContent = `${poseText(h)}\n` +
      `trigger ${h.trigger.toFixed(2)}${h.triggerClick ? ' (click)' : ''}  squeeze ${h.squeeze.toFixed(2)}`;
  }
}

const round = (v) => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------- Init

$('#cols').append(controllerColumn('left'), hmdColumn(), controllerColumn('right'));
initConnectionBar();
// never leave a drag or hold stuck when the page loses focus (locked triggers stay locked)
window.addEventListener('blur', () => {
  for (const target of Object.keys(columns)) releaseColumn(target, false);
});
connect(render, () => lastSent.clear());
