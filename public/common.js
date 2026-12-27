// Shared by both control pages: WebSocket to the Node server and the Monado connection bar.

export const $ = (sel) => document.querySelector(sel);
export const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) e.append(c);
  return e;
};

let ws;
let state = null;

/**
 * Open the WebSocket (reconnecting every second) and call onState for every state message.
 * onClose runs whenever the connection drops: the server has released everything this page held.
 */
export function connect(onState, onClose = () => {}) {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => {
    $('#wsWarn').hidden = true;
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'state') return;
    state = msg;
    onState(msg);
  };
  ws.onclose = () => {
    $('#wsWarn').hidden = false;
    onClose();
    setTimeout(() => connect(onState, onClose), 1000);
  };
}

export function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** Wire the host / port / auto-reconnect / Connect controls of the header. */
export function initConnectionBar() {
  $('#connectBtn').addEventListener('click', () => {
    const c = state?.connection;
    if (c && (c.state !== 'disconnected' || c.wanted)) send({ type: 'disconnect' });
    else send({ type: 'connect', host: $('#host').value, port: Number($('#port').value), autoReconnect: $('#autoReconnect').checked });
  });
  for (const id of ['host', 'port']) $(`#${id}`).addEventListener('input', (e) => { e.target.dataset.touched = '1'; });
}

export function renderConnection(s) {
  const c = s.connection;
  $('#led').className = `led ${c.stalled ? 'stalled' : c.state}`;
  $('#stallWarn').hidden = !c.stalled;
  $('#connText').textContent = c.state === 'connected' && c.stalled
    ? `connected to ${c.host}:${c.port}, but Monado isn't reading — ${c.framesDropped} frames dropped`
    : c.state === 'connected'
    ? `connected to ${c.host}:${c.port} — ${c.framesSent} frames sent${c.framesDropped ? `, ${c.framesDropped} dropped` : ''}`
    : c.state === 'connecting' || c.wanted
      ? `connecting to ${c.host}:${c.port}…${c.error ? ` (${c.error})` : ''}`
      : `disconnected${c.error ? ` (${c.error})` : ''}`;
  $('#connectBtn').textContent = c.state === 'disconnected' && !c.wanted ? 'Connect' : 'Disconnect';

  for (const [id, v] of [['host', s.target.host], ['port', s.target.port]]) {
    const input = $(`#${id}`);
    if (document.activeElement !== input && !input.dataset.touched) input.value = v;
  }
  $('#autoReconnect').checked = s.target.autoReconnect;
}

export const fmt = (v) => (v >= 0 ? ' ' : '') + v.toFixed(3);
const fmtA = (v) => v.toFixed(1).padStart(6);

export function poseText(p) {
  return `pos  x${fmt(p.position.x)}  y${fmt(p.position.y)}  z${fmt(p.position.z)}\n` +
    `rot  yaw${fmtA(p.yaw)}°  pitch${fmtA(p.pitch)}°  roll${fmtA(p.roll)}°`;
}
