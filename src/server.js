// HTTP server for the control page + WebSocket API, owns the Monado connection and the frame loop.
// Started by bin/cli.js (or programmatically via startServer()).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadConfig, saveSettings } from './config.js';
import { MonadoClient } from './monadoClient.js';
import { Simulator, TARGETS, HANDS, BUTTONS, STICK_MODES, ANALOG_BUTTONS, ABS_RANGES } from './simulator.js';
import { ACTIONS } from './movement.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATE_INTERVAL_MS = 66; // ~15 Hz UI updates
const SAVE_DELAY_MS = 500; // coalesce settings writes while sliders move
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

/**
 * Start the HTTP + WebSocket server, the Monado connection and the frame loop.
 * @param {object} [options] overrides, see loadConfig()
 * @returns {{config: object, server: http.Server, ready: Promise<void>, close: () => Promise<void>}}
 */
export function startServer(options = {}) {
  const config = loadConfig(options);
  const client = new MonadoClient({ autoReconnect: config.monado.autoReconnect });
  const sim = new Simulator({
    client,
    movement: config.movement,
    header: config.monado.header,
    tickHz: config.tickHz,
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/pads.html') {
      // the touchpad page used to live here before it became the start page
      res.writeHead(301, { Location: `/${url.search}` }).end();
      return;
    }
    let rel;
    try {
      rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    } catch {
      rel = null; // malformed %-escape
    }
    if (rel === null || rel.includes('\0')) {
      res.writeHead(400).end();
      return;
    }
    const file = path.resolve(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(file, (err, body) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(body);
    });
  });

  // Browsers let any page open a WebSocket to any host, so only accept the control page's own origin.
  // Clients without an Origin header (not a browser) are allowed.
  const wss = new WebSocketServer({ server, path: '/ws', verifyClient: ({ origin, req }) => sameOrigin(origin, req) });
  let nextClientId = 1;

  function fullState() {
    return {
      type: 'state',
      connection: client.status(),
      target: { host: config.monado.host, port: config.monado.port, autoReconnect: client.autoReconnect },
      movement: config.movement,
      clients: wss.clients.size,
      absRanges: ABS_RANGES,
      ...sim.snapshot(),
    };
  }

  function broadcast() {
    if (!wss.clients.size) return;
    const msg = JSON.stringify(fullState());
    for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.send(msg);
  }

  let saveTimer = null;
  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveSettings(config), SAVE_DELAY_MS);
  }

  function handleMessage(id, msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'input':
        if (TARGETS.includes(msg.target) && Object.hasOwn(ACTIONS, msg.action)) sim.setInput(id, msg.target, msg.action, !!msg.pressed);
        break;
      case 'button':
        if (HANDS.includes(msg.hand) && BUTTONS.includes(msg.button)) sim.setButton(id, msg.hand, msg.button, !!msg.pressed);
        break;
      // touchpad page: sent up to once per animation frame, the periodic broadcast carries the result
      case 'axis': {
        const x = unit(msg.x);
        const y = unit(msg.y);
        if (TARGETS.includes(msg.target) && x !== null && y !== null) sim.setAxis(id, msg.target, msg.control, x, y);
        return;
      }
      case 'pose':
        if (TARGETS.includes(msg.target) && msg.values && typeof msg.values === 'object') sim.setPose(msg.target, msg.values);
        return;
      case 'analog': {
        const v = unit(msg.value);
        if (HANDS.includes(msg.hand) && ANALOG_BUTTONS.includes(msg.control) && v !== null) {
          sim.setAnalogButton(id, msg.hand, msg.control, Math.max(0, v));
        }
        return;
      }
      case 'releaseAll':
        sim.releaseClient(id);
        break;
      case 'stickMode':
        if (STICK_MODES.includes(msg.mode)) sim.setStickMode(msg.mode);
        break;
      case 'connect': {
        const host = String(msg.host || config.monado.host).trim();
        const port = Number(msg.port || config.monado.port);
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) break;
        config.monado.host = host;
        config.monado.port = port;
        if (typeof msg.autoReconnect === 'boolean') config.monado.autoReconnect = client.autoReconnect = msg.autoReconnect;
        saveSoon();
        client.connect(host, port);
        break;
      }
      case 'disconnect':
        client.disconnect();
        break;
      case 'reset':
        sim.reset(TARGETS.includes(msg.target) ? msg.target : undefined);
        break;
      case 'settings': {
        for (const [k, v] of Object.entries(msg.values || {})) {
          const n = Number(v);
          if (Object.hasOwn(config.movement, k) && Number.isFinite(n) && n >= 0 && n <= 10) config.movement[k] = n;
        }
        sim.applyMovementConfig(config.movement);
        saveSoon();
        break;
      }
      default:
        return;
    }
    broadcast();
  }

  wss.on('connection', (ws) => {
    const id = nextClientId++;
    ws.send(JSON.stringify(fullState()));
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      handleMessage(id, msg);
    });
    ws.on('close', () => {
      sim.releaseClient(id); // never leave movement stuck when a page goes away
      broadcast();
    });
  });

  client.on('status', broadcast);

  const stateTimer = setInterval(broadcast, STATE_INTERVAL_MS);
  sim.start();

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    // no host = every interface: dual-stack "::" when IPv6 is available, "0.0.0.0" otherwise
    server.listen(config.http.port, config.http.host || undefined, () => {
      const { address, port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      for (const a of pageAddresses(address)) console.log(`Control page: http://${a.includes(':') ? `[${a}]` : a}:${port}/`);
      console.log(`Monado target: ${config.monado.host}:${config.monado.port} (header "${config.monado.header}")`);
      console.log(`Settings file: ${config.settingsFile}`);
      if (config.monado.autoConnect) client.connect(config.monado.host, config.monado.port);
      resolve();
    });
  });

  function close() {
    clearInterval(stateTimer);
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveSettings(config);
    }
    sim.stop();
    client.disconnect();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { config, server, ready, close };
}

/** Addresses to print for the bound address: every interface address when bound to a wildcard. */
function pageAddresses(bound) {
  if (bound !== '0.0.0.0' && bound !== '::') return [bound];
  return Object.values(os.networkInterfaces()).flat()
    // link-local IPv6 needs a zone id in the URL, skip it
    .filter((a) => a && (a.family === 'IPv4' || (bound === '::' && !a.address.startsWith('fe80:'))))
    .map((a) => a.address);
}

/** A number clamped to [-1, 1] (missing counts as 0), or null when it is not a finite number. */
function unit(v = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : null;
}

/** True when a browser Origin header names the host the request was sent to. */
function sameOrigin(origin, req) {
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}
