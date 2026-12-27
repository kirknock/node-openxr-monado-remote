// Control page: hold-to-press buttons that replace remote-mndset's keyboard / mouse bindings.

import { $, el, connect, send, initConnectionBar, renderConnection, fmt, poseText } from './common.js';

const PANELS = [
  { id: 'hmd', title: 'HMD', mod: '', note: 'no modifier' },
  { id: 'left', title: 'Left controller', mod: 'LShift+', note: 'LShift' },
  { id: 'right', title: 'Right controller', mod: 'LAlt+', note: 'LAlt' },
];

// [action, label, original key]; null = empty grid cell
const MOVE_PAD = [
  null, ['forward', 'Forward', 'W'], null,
  ['left', 'Left', 'A'], null, ['right', 'Right', 'D'],
  null, ['back', 'Back', 'S'], null,
];
const MOVE_ROW = [['up', 'Up', 'Space'], ['down', 'Down', 'Ctrl']];
const ROT_PAD = [
  null, ['pitchUp', 'Pitch up', 'Mouse ↑'], null,
  ['yawLeft', 'Yaw left', 'Mouse ←'], null, ['yawRight', 'Yaw right', 'Mouse →'],
  null, ['pitchDown', 'Pitch down', 'Mouse ↓'], null,
];
const ROT_ROW = [['rollLeft', 'Roll left', 'Q'], ['rollRight', 'Roll right', 'E']];

// [button, label, original binding (per hand)]
const CTRL_BUTTONS = [
  ['trigger', 'Trigger', { left: 'LMB', right: 'RMB' }],
  ['squeeze', 'Squeeze / Grip', null],
  ['a', 'A / X', { left: 'LShift+Mouse 4', right: 'LAlt+Mouse 4' }],
  ['b', 'B / Y', { left: 'LShift+Mouse 5', right: 'LAlt+Mouse 5' }],
  ['system', 'Menu / System', null],
  ['stickClick', 'Stick click', null],
];
const STICK_PAD = [
  null, ['stickUp', '▲', 'stick up'], null,
  ['stickLeft', '◀', 'stick left'], null, ['stickRight', '▶', 'stick right'],
  null, ['stickDown', '▼', 'stick down'], null,
];

const SLIDERS = [
  ['hmdLinVel', 'HMD linear velocity', 0, 10, 0.1],
  ['hmdAngVel', 'HMD angular velocity', 0, 10, 0.1],
  ['controllerLinVel', 'Controllers linear velocity', 0, 10, 0.1],
  ['controllerAngVel', 'Controllers angular velocity', 0, 10, 0.1],
  ['rotationSpeed', 'Yaw / pitch button speed (mouse sensitivity)', 0, 5, 0.05],
];

/** key -> {el, msg} for every hold button */
const buttons = new Map();
/** keys currently pressed by this page */
const localPressed = new Set();

// ---------------------------------------------------------------- Hold buttons

function press(key, pressed) {
  const b = buttons.get(key);
  if (!b) return;
  if (pressed === localPressed.has(key)) return;
  if (pressed) localPressed.add(key);
  else localPressed.delete(key);
  b.el.classList.toggle('active', pressed);
  send({ ...b.msg, pressed });
}

function holdButton(key, msg, label, hint) {
  const b = el('button', { className: 'hold', type: 'button' }, el('span', { textContent: label }),
    hint ? el('span', { className: 'k', textContent: hint }) : null);
  b.dataset.key = key;
  buttons.set(key, { el: b, msg, label });

  const latched = () => $('#latch').checked || b.closest('.card')?.querySelector('.latch input')?.checked;
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (latched()) {
      press(key, !localPressed.has(key));
      return;
    }
    press(key, true);
    try {
      b.setPointerCapture(e.pointerId); // keep receiving pointerup even if the finger slides off
    } catch {
      // pointer already gone
    }
  });
  const up = () => {
    if (!latched()) press(key, false);
  };
  b.addEventListener('pointerup', up);
  b.addEventListener('pointercancel', up);
  b.addEventListener('lostpointercapture', up);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  return b;
}

function grid(className, items, make) {
  return el('div', { className }, ...items.map((it) => (it ? make(it) : el('div', { className: 'spacer' }))));
}

function buildPanels() {
  const root = $('#panels');
  for (const p of PANELS) {
    const move = ([action, label, key]) =>
      holdButton(`${p.id}:${action}`, { type: 'input', target: p.id, action }, label, p.mod + key);

    const card = el('section', { className: `card ${p.id}` },
      el('h2', {}, p.title, el('small', { textContent: `(${p.note})` }),
        el('label', { className: 'check latch' }, el('input', { type: 'checkbox' }), 'latch')),
      el('div', { className: 'cluster' }, el('h3', { textContent: 'Move' }),
        grid('pad', MOVE_PAD, move), el('div', { className: 'row', style: 'margin-top:6px' }, ...MOVE_ROW.map(move))),
      el('div', { className: 'cluster' }, el('h3', { textContent: 'Rotate' }),
        grid('pad', ROT_PAD, move), el('div', { className: 'row', style: 'margin-top:6px' }, ...ROT_ROW.map(move))),
    );

    if (p.id !== 'hmd') {
      const btn = ([button, label, keys]) =>
        holdButton(`${p.id}:${button}`, { type: 'button', hand: p.id, button }, label, keys ? keys[p.id] : '');
      card.append(
        el('div', { className: 'cluster' }, el('h3', { textContent: 'Buttons' }), grid('row', CTRL_BUTTONS, btn)),
        el('div', { className: 'cluster' }, el('h3', { textContent: 'Thumbstick' }), grid('pad', STICK_PAD, btn)),
      );
    }
    card.append(el('pre', { className: 'readout', id: `readout-${p.id}` }));
    // unlatching a panel releases what it toggled on (unless the global latch still holds it)
    card.querySelector('.latch input').addEventListener('change', (e) => {
      if (e.target.checked || $('#latch').checked) return;
      for (const key of [...localPressed]) if (buttons.get(key).el.closest('.card') === card) press(key, false);
    });
    root.append(card);
  }
}

// ---------------------------------------------------------------- Top bar & settings

function buildControls() {
  initConnectionBar();
  for (const b of document.querySelectorAll('#stickMode button')) {
    b.addEventListener('click', () => send({ type: 'stickMode', mode: b.dataset.mode }));
  }
  $('#resetBtn').addEventListener('click', () => send({ type: 'reset' }));
  $('#releaseAll').addEventListener('click', releaseAllLocal);
  $('#latch').addEventListener('change', () => !$('#latch').checked && releaseAllLocal());

  let timer;
  const pending = {};
  for (const [key, label, min, max, step] of SLIDERS) {
    const input = el('input', { type: 'range', min, max, step, id: `s-${key}` });
    const out = el('output', { id: `o-${key}` });
    input.addEventListener('input', () => {
      out.textContent = Number(input.value).toFixed(2);
      pending[key] = Number(input.value);
      clearTimeout(timer);
      timer = setTimeout(() => {
        send({ type: 'settings', values: { ...pending } });
        for (const k of Object.keys(pending)) delete pending[k];
      }, 150);
    });
    $('#sliders').append(el('label', {}, el('span', { textContent: label }), out, input));
  }
}

function releaseAllLocal() {
  for (const key of [...localPressed]) press(key, false);
  send({ type: 'releaseAll' });
}

// ---------------------------------------------------------------- Rendering

function render(s) {
  renderConnection(s);

  for (const b of document.querySelectorAll('#stickMode button')) b.classList.toggle('on', b.dataset.mode === s.stickMode);
  $('#stickHint').textContent = s.stickMode === 'off'
    ? 'HMD Forward/Back/Left/Right move the head in the room.'
    : `HMD Forward/Back/Left/Right drive the ${s.stickMode} controller thumbstick (artificial locomotion); the head does not translate.`;
  for (const a of ['forward', 'back', 'left', 'right']) {
    buttons.get(`hmd:${a}`)?.el.querySelector('.k')
      ?.replaceChildren(s.stickMode === 'off' ? { forward: 'W', back: 'S', left: 'A', right: 'D' }[a] : `→ ${s.stickMode} stick`);
  }

  const held = new Set(s.held);
  for (const [key, b] of buttons) {
    b.el.classList.toggle('active', localPressed.has(key) || held.has(key));
    b.el.classList.toggle('remote', held.has(key) && !localPressed.has(key));
  }

  $('#readout-hmd').textContent = poseText(s.head);
  for (const hand of ['left', 'right']) {
    const h = s[hand];
    const pressedList = ['trigger', 'squeeze', 'a', 'b', 'system', 'stickClick'].filter((k) => (typeof h[k] === 'number' ? h[k] > 0 : h[k]));
    $(`#readout-${hand}`).textContent = `${poseText(h)}\n` +
      `stick x${fmt(h.thumbstick.x)}  y${fmt(h.thumbstick.y)}\n` +
      `pressed: ${pressedList.join(', ') || '—'}`;
  }

  for (const [key] of SLIDERS) {
    const input = $(`#s-${key}`);
    if (document.activeElement !== input) {
      input.value = s.movement[key];
      $(`#o-${key}`).textContent = Number(s.movement[key]).toFixed(2);
    }
  }
}

// ---------------------------------------------------------------- Init

buildPanels();
buildControls();
// Never leave a held (non-latched) input stuck when the page loses focus
window.addEventListener('blur', () => {
  if ($('#latch').checked) return;
  for (const key of [...localPressed]) {
    if (!buttons.get(key).el.closest('.card')?.querySelector('.latch input')?.checked) press(key, false);
  }
});
connect(render, () => localPressed.clear());
