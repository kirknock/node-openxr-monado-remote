// Frame loop: turns held inputs into poses/buttons and streams them to Monado
// (port of the main loop in remote-mndset main.cpp).

import { Movement, ACTIONS } from './movement.js';
import { createRemoteData, encode, headerBytes, PACKET_SIZE } from './protocol.js';
import { identityQuat, poseMult, clonePose, angularVelocity, quatToYXZ, quatFromYXZ } from './math.js';

export const HANDS = ['left', 'right'];
export const TARGETS = ['hmd', 'left', 'right'];
export const STICK_MODES = ['off', 'left', 'right'];
export const BUTTONS = [
  'trigger', 'squeeze', 'a', 'b', 'system', 'stickClick',
  'stickUp', 'stickDown', 'stickLeft', 'stickRight',
];
/** Touchpad axes per target (touchpad page); x/y in [-1, 1], y is +1 at the top of the pad. */
export const AXES = {
  hmd: ['move', 'height', 'rotate', 'roll'],
  left: ['move', 'depth', 'rotate', 'roll', 'stick'],
  right: ['move', 'depth', 'rotate', 'roll', 'stick'],
};
/** Controller inputs with an analog value in [0, 1]. */
export const ANALOG_BUTTONS = ['trigger', 'squeeze'];
/**
 * Ranges for absolute (ABS) pose control in metres and degrees. The HMD is placed in the room,
 * controllers relative to the head.
 */
export const ABS_RANGES = {
  hmd: { x: [-2, 2], y: [0.5, 2.2], z: [-1, 3], yaw: [-180, 180], pitch: [-80, 80], roll: [-180, 180] },
  controller: { x: [-0.6, 0.6], y: [-0.6, 0.6], z: [-0.9, 0], yaw: [-180, 180], pitch: [-80, 80], roll: [-180, 180] },
};

const POSITION_KEYS = ['x', 'y', 'z'];
const ANGLE_KEYS = ['yaw', 'pitch', 'roll'];
const DEG = Math.PI / 180;
// ABS targets are eased towards instead of jumped to, so Monado never sees a teleport-sized velocity
const ABS_SMOOTH_MS = 40;
const ABS_MAX_LIN = 3 / 1000; // metres per ms
const ABS_MAX_ANG = (360 * DEG) / 1000; // radians per ms
// trigger click with hysteresis so it does not flicker around the threshold
const CLICK_ON = 0.9;
const CLICK_OFF = 0.85;

/** Touchpad axis -> movement modifiers (same signs as the hold buttons, see movement.js ACTIONS). */
const AXIS_MODIFIERS = {
  move: (x, y, target) => (target === 'hmd' ? { sidestep: x, walk: -y } : { sidestep: x, altitude: y }),
  height: (x, y) => ({ altitude: y }),
  depth: (x, y) => ({ walk: -y }),
  rotate: (x, y) => ({ yaw: -x, pitch: y }),
  roll: (x) => ({ roll: -x }),
};

// Starting poses from main.cpp. X+ right, Y+ up, Z+ towards the camera.
const HEAD_START = { orientation: identityQuat(), position: { x: 0, y: 1.7, z: 1.0 } };
const REL_START = {
  left: { orientation: identityQuat(), position: { x: -0.3, y: -0.3, z: -0.4 } },
  right: { orientation: identityQuat(), position: { x: 0.3, y: -0.3, z: -0.4 } },
};

export class Simulator {
  /**
   * @param {object} opts
   * @param {import('./monadoClient.js').MonadoClient} opts.client
   * @param {object} opts.movement movement section of the config
   * @param {string} opts.header packet header string
   * @param {number} opts.tickHz
   */
  constructor({ client, movement, header, tickHz }) {
    this.client = client;
    this.header = headerBytes(header);
    this.tickMs = 1000 / tickHz;
    this.out = Buffer.alloc(PACKET_SIZE);
    this.mov = { hmd: new Movement(), left: new Movement(), right: new Movement() };
    this.stickMode = 'off';
    /** key "target:action" or "hand:button" -> client ids holding it */
    this.holders = new Map();
    /** key "hand:trigger|squeeze|stick" -> client id -> value from the touchpad page */
    this.analog = new Map();
    this.applyMovementConfig(movement);
    this.reset();
  }

  applyMovementConfig(m) {
    this.mov.hmd.updateConfig(m.hmdLinVel, m.hmdAngVel, m.rotationSpeed);
    this.mov.left.updateConfig(m.controllerLinVel, m.controllerAngVel, m.rotationSpeed);
    this.mov.right.updateConfig(m.controllerLinVel, m.controllerAngVel, m.rotationSpeed);
  }

  /** Reset one target (hmd/left/right) to its starting pose, or everything without an argument. */
  reset(target) {
    if (target === 'hmd') {
      this.data.head.center = clonePose(HEAD_START);
    } else if (HANDS.includes(target)) {
      this.rel[target] = clonePose(REL_START[target]);
    } else {
      this.data = createRemoteData();
      this.data.head.center = clonePose(HEAD_START);
      this.rel = { left: clonePose(REL_START.left), right: clonePose(REL_START.right) };
      /** pending ABS targets per target: {x, y, z (m), yaw, pitch, roll (deg)} subsets */
      this.absTarget = {};
    }
    if (target) delete this.absTarget[target];
    for (const hand of HANDS) {
      this.data[hand].active = true;
      this.data[hand].pose = poseMult(this.data.head.center, this.rel[hand]);
    }
  }

  start() {
    this.last = performance.now();
    this.timer = setInterval(() => {
      const now = performance.now();
      const dt = Math.min(now - this.last, 100); // avoid jumps after a stall
      this.last = now;
      this.step(dt);
      this.client.send(encode(this.data, this.header, this.out));
    }, this.tickMs);
  }

  stop() {
    clearInterval(this.timer);
  }

  setStickMode(mode) {
    if (STICK_MODES.includes(mode)) this.stickMode = mode;
  }

  /** Movement action (forward, yawLeft, ...) on hmd/left/right. */
  setInput(clientId, target, action, pressed) {
    if (!TARGETS.includes(target) || !Object.hasOwn(ACTIONS, action)) return;
    const key = `${target}:${action}`;
    this.#hold(key, clientId, pressed);
    this.mov[target].setAction(action, this.holders.has(key));
  }

  /** Controller button (trigger, a, b, ...) on left/right. */
  setButton(clientId, hand, button, pressed) {
    if (!HANDS.includes(hand) || !BUTTONS.includes(button)) return;
    this.#hold(`${hand}:${button}`, clientId, pressed);
  }

  /** Touchpad axis (REL mode): x/y in [-1, 1] act like a joystick, 0/0 releases it. */
  setAxis(clientId, target, control, x, y) {
    if (!TARGETS.includes(target) || !AXES[target].includes(control)) return;
    const active = x !== 0 || y !== 0;
    if (control === 'stick') this.#setAnalog(`${target}:stick`, clientId, active ? { x, y } : null);
    else this.mov[target].setAnalog(`${clientId}:${control}`, active ? AXIS_MODIFIERS[control](x, y, target) : null);
  }

  /** Analog trigger/squeeze value in [0, 1] from one client; 0 releases it. */
  setAnalogButton(clientId, hand, control, value) {
    if (!HANDS.includes(hand) || !ANALOG_BUTTONS.includes(control)) return;
    this.#setAnalog(`${hand}:${control}`, clientId, value > 0 ? value : null);
  }

  /**
   * ABS mode: move (part of) a pose to the given values, clamped to ABS_RANGES. The HMD pose is in the room,
   * controller poses are relative to the head. Angles in degrees.
   */
  setPose(target, values) {
    if (!TARGETS.includes(target)) return;
    const ranges = ABS_RANGES[target === 'hmd' ? 'hmd' : 'controller'];
    const goal = this.absTarget[target] || {};
    for (const key of [...POSITION_KEYS, ...ANGLE_KEYS]) {
      const v = values[key];
      if (typeof v === 'number' && Number.isFinite(v)) goal[key] = Math.max(ranges[key][0], Math.min(ranges[key][1], v));
    }
    if (Object.keys(goal).length) this.absTarget[target] = goal;
  }

  isHeld(key) {
    return this.holders.has(key);
  }

  /** Release everything a client held (e.g. on WebSocket close). */
  releaseClient(clientId) {
    for (const [key, set] of [...this.holders]) {
      if (!set.delete(clientId) || set.size) continue;
      this.holders.delete(key);
      const [target, action] = key.split(':');
      if (TARGETS.includes(target) && Object.hasOwn(ACTIONS, action)) this.mov[target].setAction(action, false);
    }
    for (const mov of Object.values(this.mov)) mov.releaseAnalog(clientId);
    for (const [key, values] of [...this.analog]) {
      values.delete(clientId);
      if (!values.size) this.analog.delete(key);
    }
  }

  #hold(key, clientId, pressed) {
    let set = this.holders.get(key);
    if (pressed) {
      if (!set) this.holders.set(key, (set = new Set()));
      set.add(clientId);
    } else if (set) {
      set.delete(clientId);
      if (!set.size) this.holders.delete(key);
    }
  }

  #setAnalog(key, clientId, value) {
    let values = this.analog.get(key);
    if (value === null) {
      values?.delete(clientId);
      if (values && !values.size) this.analog.delete(key);
      return;
    }
    if (!values) this.analog.set(key, (values = new Map()));
    values.set(clientId, value);
  }

  #analogValues(key) {
    return [...(this.analog.get(key)?.values() ?? [])];
  }

  /** Ease pose towards its pending ABS target (mutates pose). */
  #approach(target, pose, dtMs) {
    const goal = this.absTarget[target];
    if (!goal) return;
    const k = 1 - Math.exp(-dtMs / ABS_SMOOTH_MS);
    let done = true;
    const ease = (cur, to, maxPerMs, wrap) => {
      let diff = to - cur;
      if (wrap) diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      if (Math.abs(diff) < 1e-4) return cur + diff;
      done = false;
      const max = maxPerMs * dtMs;
      return cur + Math.max(-max, Math.min(max, diff * k));
    };
    const p = { ...pose.position };
    for (const key of POSITION_KEYS) if (key in goal) p[key] = ease(p[key], goal[key], ABS_MAX_LIN, false);
    pose.position = p;
    if (ANGLE_KEYS.some((key) => key in goal)) {
      const ypr = quatToYXZ(pose.orientation);
      ANGLE_KEYS.forEach((key, i) => {
        if (key in goal) ypr[i] = ease(ypr[i], goal[key] * DEG, ABS_MAX_ANG, true);
      });
      pose.orientation = quatFromYXZ(...ypr);
    }
    if (done) delete this.absTarget[target];
  }

  /** Advance the simulation by dtMs milliseconds. */
  step(dtMs) {
    const d = this.data;
    // head; walk/sidestep are routed to a thumbstick when emulation is on
    this.mov.hmd.updatePose(d.head.center, dtMs, this.stickMode === 'off');
    this.#approach('hmd', d.head.center, dtMs);

    for (const hand of HANDS) {
      const c = d[hand];
      const old = clonePose(c.pose);
      // controllers follow the head, their own movement is relative to it
      this.mov[hand].updatePose(this.rel[hand], dtMs);
      this.#approach(hand, this.rel[hand], dtMs);
      c.pose = poseMult(d.head.center, this.rel[hand]);
      const dt = dtMs / 1000;
      if (dt > 0) {
        c.linearVelocity = {
          x: (c.pose.position.x - old.position.x) / dt,
          y: (c.pose.position.y - old.position.y) / dt,
          z: (c.pose.position.z - old.position.z) / dt,
        };
        c.angularVelocity = angularVelocity(old.orientation, c.pose.orientation, dt);
      }

      const held = (b) => this.isHeld(`${hand}:${b}`);
      const analog = (b) => Math.max(held(b) ? 1 : 0, ...this.#analogValues(`${hand}:${b}`));
      c.trigger = analog('trigger');
      c.triggerClick = c.trigger >= CLICK_ON || (c.triggerClick && c.trigger >= CLICK_OFF);
      c.triggerTouch = c.trigger > 0;
      c.squeeze = analog('squeeze');
      c.aClick = c.aTouch = held('a');
      c.bClick = c.bTouch = held('b');
      c.systemClick = c.systemTouch = held('system');

      let stick = {
        x: (held('stickRight') ? 1 : 0) - (held('stickLeft') ? 1 : 0),
        y: (held('stickUp') ? 1 : 0) - (held('stickDown') ? 1 : 0),
      };
      for (const v of this.#analogValues(`${hand}:stick`)) stick = { x: stick.x + v.x, y: stick.y + v.y };
      stick = { x: clampUnit(stick.x), y: clampUnit(stick.y) };
      if (this.stickMode === hand) {
        const emu = this.mov.hmd.stickValue();
        if (emu.x || emu.y) stick = emu;
      }
      c.thumbstick = stick;
      c.thumbstickClick = held('stickClick');
      c.thumbstickTouch = c.thumbstickClick || stick.x !== 0 || stick.y !== 0;
    }
  }

  /** Compact state for the web page. */
  snapshot() {
    const pose = (p) => {
      const [yaw, pitch, roll] = quatToYXZ(p.orientation).map((r) => round((r * 180) / Math.PI, 1));
      const { x, y, z } = p.position;
      return { position: { x: round(x, 3), y: round(y, 3), z: round(z, 3) }, yaw, pitch, roll };
    };
    const ctrl = (c) => ({
      ...pose(c.pose),
      trigger: round(c.trigger, 3),
      triggerClick: c.triggerClick,
      squeeze: round(c.squeeze, 3),
      a: c.aClick,
      b: c.bClick,
      system: c.systemClick,
      stickClick: c.thumbstickClick,
      thumbstick: { x: round(c.thumbstick.x, 3), y: round(c.thumbstick.y, 3) },
    });
    return {
      stickMode: this.stickMode,
      head: pose(this.data.head.center),
      left: ctrl(this.data.left),
      right: ctrl(this.data.right),
      rel: { left: pose(this.rel.left), right: pose(this.rel.right) },
      held: [...this.holders.keys()],
    };
  }
}

const round = (v, n) => Math.round(v * 10 ** n) / 10 ** n;
const clampUnit = (v) => Math.max(-1, Math.min(1, v));
