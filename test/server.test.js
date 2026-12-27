import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../src/server.js';

async function withServer(fn, httpHost = '127.0.0.1') {
  const settingsFile = path.join(os.tmpdir(), `nmwr-test-${process.pid}.json`);
  const app = startServer({ httpHost, httpPort: 0, settingsFile });
  await app.ready;
  try {
    await fn(app.server.address().port, app);
  } finally {
    await app.close();
    fs.rmSync(settingsFile, { force: true });
  }
}

const wsOpen = (port, headers) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
  ws.once('message', () => resolve(ws));
  ws.once('error', reject);
});

test('malformed URL escapes get 400 instead of crashing', () => withServer(async (port) => {
  assert.equal((await fetch(`http://127.0.0.1:${port}/%`)).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${port}/a%00b`)).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
}));

test('junk and prototype-key messages are ignored', () => withServer(async (port, app) => {
  const ws = await wsOpen(port);
  for (const m of ['null', '1', '"x"', JSON.stringify({ type: 'input', target: 'hmd', action: 'toString', pressed: true }),
    JSON.stringify({ type: 'settings', values: { constructor: 3 } })]) ws.send(m);
  await new Promise((r) => setTimeout(r, 100)); // let a few simulation ticks run
  assert.equal(Object.hasOwn(app.config.movement, 'constructor'), false);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  ws.close();
}));

test('WebSocket from a foreign origin is rejected', () => withServer(async (port) => {
  await assert.rejects(wsOpen(port, { Origin: 'http://evil.example' }));
  (await wsOpen(port, { Origin: `http://127.0.0.1:${port}` })).close();
}));

test('listens on IPv4 and IPv6 when no host is given', () => withServer(async (port, app) => {
  const { address } = app.server.address();
  assert.ok(address === '::' || address === '0.0.0.0', address);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  if (address === '::') assert.equal((await fetch(`http://[::1]:${port}/`)).status, 200);
}, ''));
