import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { MonadoClient } from '../src/monadoClient.js';

/** Resolve with the first status event that matches. */
const statusWhere = (client, pred) => new Promise((resolve) => {
  const on = (st) => {
    if (!pred(st)) return;
    client.off('status', on);
    resolve(st);
  };
  client.on('status', on);
});

test('reports stalled while Monado does not read, and recovers when it does', async () => {
  let peer;
  const server = net.createServer((s) => {
    peer = s;
    s.pause(); // like a second client waiting for Monado's single remote driver slot
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new MonadoClient({ autoReconnect: false, stallMs: 100 });
  try {
    const connected = statusWhere(client, (st) => st.state === 'connected');
    client.connect('127.0.0.1', server.address().port);
    await connected;
    const chunk = Buffer.alloc(256 * 1024);
    const stalledP = statusWhere(client, (st) => st.stalled);
    const timer = setInterval(() => client.send(chunk), 5);
    const stalled = await stalledP;
    assert.equal(stalled.stalled, true);
    assert.equal(stalled.state, 'connected');
    clearInterval(timer);

    const okP = statusWhere(client, (st) => !st.stalled);
    peer.resume(); // Monado starts reading: the socket drains
    const ok = await okP;
    assert.equal(ok.stalled, false);
  } finally {
    client.disconnect();
    peer?.destroy();
    server.close();
  }
});
