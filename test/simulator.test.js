import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulator } from '../src/simulator.js';

const fakeClient = { send() {} };
const movement = { hmdLinVel: 1, hmdAngVel: 1, controllerLinVel: 1, controllerAngVel: 1, rotationSpeed: 1 };
const make = () => new Simulator({ client: fakeClient, movement, header: 'mndrmt3', tickHz: 60 });

test('holding forward moves the head along -Z at 1 m/s', () => {
  const sim = make();
  sim.setInput(1, 'hmd', 'forward', true);
  for (let i = 0; i < 100; i++) sim.step(10);
  assert.ok(Math.abs(sim.data.head.center.position.z - 0) < 1e-6); // 1.0 - 1 s * 1 m/s
  sim.setInput(1, 'hmd', 'forward', false);
  sim.step(10);
  assert.ok(Math.abs(sim.data.head.center.position.z) < 1e-6);
});

test('controllers follow the head', () => {
  const sim = make();
  sim.setInput(1, 'hmd', 'up', true);
  for (let i = 0; i < 50; i++) sim.step(10);
  assert.ok(Math.abs(sim.data.left.pose.position.y - (1.7 + 0.5 - 0.3)) < 1e-6);
});

test('thumbstick emulation routes HMD walk into the selected stick', () => {
  const sim = make();
  sim.setStickMode('left');
  sim.setInput(1, 'hmd', 'forward', true);
  sim.step(16);
  assert.deepEqual(sim.data.left.thumbstick, { x: 0, y: 1 });
  assert.equal(sim.data.head.center.position.z, 1);
});

test('buttons are released when their client goes away', () => {
  const sim = make();
  sim.setButton(7, 'right', 'trigger', true);
  sim.setInput(7, 'left', 'yawLeft', true);
  sim.step(16);
  assert.equal(sim.data.right.triggerClick, true);
  assert.equal(sim.data.right.trigger, 1);
  sim.releaseClient(7);
  sim.step(16);
  assert.equal(sim.data.right.triggerClick, false);
  assert.equal(sim.mov.left.held.size, 0);
});

test('a REL touchpad drives the same speed as the hold buttons and mixes with them', () => {
  const sim = make();
  sim.setAxis(1, 'hmd', 'move', 0, 1); // pad top = forward
  for (let i = 0; i < 100; i++) sim.step(10);
  assert.ok(Math.abs(sim.data.head.center.position.z - 0) < 1e-6);
  sim.setInput(2, 'hmd', 'forward', true); // button + pad is still capped at full speed
  assert.equal(sim.mov.hmd.modifiers().walk, -1);
  sim.setAxis(1, 'hmd', 'move', 0, 0);
  sim.setInput(2, 'hmd', 'forward', false);
  assert.equal(sim.mov.hmd.modifiers().walk, 0);
});

test('unknown touchpad axes are ignored', () => {
  const sim = make();
  sim.setAxis(1, 'hmd', 'depth', 0, 1); // depth only exists on controllers
  sim.setAxis(1, 'hmd', 'toString', 1, 1);
  assert.equal(sim.mov.hmd.analog.size, 0);
});

test('ABS pose is eased to its clamped target without velocity spikes', () => {
  const sim = make();
  sim.setPose('right', { x: 5, yaw: 90 }); // x is clamped to 0.6
  let maxSpeed = 0;
  for (let i = 0; i < 200; i++) {
    sim.step(16);
    maxSpeed = Math.max(maxSpeed, Math.abs(sim.data.right.linearVelocity.x));
  }
  assert.ok(Math.abs(sim.rel.right.position.x - 0.6) < 1e-6);
  assert.ok(Math.abs(sim.snapshot().rel.right.yaw - 90) < 0.1);
  assert.ok(maxSpeed <= 3 + 1e-6, `peak ${maxSpeed} m/s`);
  assert.equal(sim.absTarget.right, undefined);
});

test('analog trigger: highest value wins, click has hysteresis', () => {
  const sim = make();
  sim.setAnalogButton(1, 'left', 'trigger', 0.95);
  sim.step(16);
  assert.equal(sim.data.left.trigger, 0.95);
  assert.equal(sim.data.left.triggerClick, true);
  sim.setAnalogButton(1, 'left', 'trigger', 0.87);
  sim.step(16);
  assert.equal(sim.data.left.triggerClick, true); // still above 0.85
  sim.setAnalogButton(1, 'left', 'trigger', 0.8);
  sim.step(16);
  assert.equal(sim.data.left.triggerClick, false);
  sim.setButton(2, 'left', 'trigger', true); // On button = full press
  sim.setAnalogButton(1, 'left', 'squeeze', 0.4);
  sim.step(16);
  assert.equal(sim.data.left.trigger, 1);
  assert.equal(sim.data.left.squeeze, 0.4);
});

test('touchpad inputs are released when their client goes away', () => {
  const sim = make();
  sim.setAxis(3, 'left', 'rotate', 1, 0);
  sim.setAxis(3, 'right', 'stick', 0.5, 0);
  sim.setAnalogButton(3, 'right', 'squeeze', 1);
  sim.step(16);
  assert.equal(sim.data.right.thumbstick.x, 0.5);
  sim.releaseClient(3);
  sim.step(16);
  assert.equal(sim.mov.left.analog.size, 0);
  assert.equal(sim.data.right.thumbstick.x, 0);
  assert.equal(sim.data.right.squeeze, 0);
});

test('reset of one target leaves the others alone', () => {
  const sim = make();
  sim.setAxis(1, 'hmd', 'height', 0, 1);
  sim.setAxis(1, 'left', 'depth', 0, 1);
  for (let i = 0; i < 20; i++) sim.step(10);
  sim.setAxis(1, 'hmd', 'height', 0, 0);
  sim.setAxis(1, 'left', 'depth', 0, 0);
  sim.reset('left');
  assert.deepEqual(sim.rel.left.position, { x: -0.3, y: -0.3, z: -0.4 });
  assert.ok(sim.data.head.center.position.y > 1.7);
});
