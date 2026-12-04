const http = require('node:http');
const { exec } = require('node:child_process');
const { WebSocket, WebSocketServer } = require('ws');
const { normalizeState } = require('./atem-state');
const { createLatestStateCoalescer } = require('./state-coalescer');
const { HyperDeckMonitor } = require('./hyperdeck-monitor');
let Atem;

function loadAtem() {
  if (Atem) return Atem;
  let module;
  try {
    module = require('atem-connection');
  } catch (error) {
    throw new Error(`Unable to load packaged ATEM runtime: ${error.message || error}`);
  }
  const AtemClass = module.Atem || module.default?.Atem || module.default;
  if (typeof AtemClass !== 'function') {
    throw new Error('ATEM connection module loaded, but its Atem constructor was not available.');
  }
  Atem = AtemClass;
  return Atem;
}

const HOST = '127.0.0.1';
const PORT = Number(process.env.SHOWDESK_PORT || 47821);
const VIEWER_HOST = process.env.SHOWDESK_VIEWER_HOST || '0.0.0.0';
const VIEWER_PORT = Number(process.env.SHOWDESK_VIEWER_PORT || 47822);
const CONNECT_TIMEOUT_MS = 8000;
const STATE_TIMEOUT_MS = 8000;
let atem = null;
let currentIp = null;
let lastState = null;
let hasConnected = false;
let hostReferenceAttention = { attached: false, name: '', categories: [] };
const clients = new Set();
const viewerClients = new Set();
const viewerRelayCache = new Map();
const hyperDeckMonitor = new HyperDeckMonitor();
let hostHyperdeckMonitoringEnabled = false;
function viewerHyperdeckSnapshot() {
  const allowed = ['id', 'name', 'status', 'model', 'deviceName', 'softwareVersion', 'protocolVersion', 'deviceInfo', 'transport', 'transportUpdatedAt', 'slotsUpdatedAt', 'frontDisplayTimecode', 'recordingElapsedMs', 'slots'];
  return hyperDeckMonitor.snapshot().map(deck => Object.fromEntries(allowed.filter(key => deck[key] !== undefined).map(key => [key, deck[key]])));
}
function broadcastHyperdeckState(data = hyperDeckMonitor.snapshot()) {
  broadcast({ type: 'hyperdecks', data });
  broadcastViewers({ type: 'hyperdecks', data: viewerHyperdeckSnapshot() });
}
function broadcastHyperdeckAvailability() {
  const message = { type: 'hyperdeckAvailability', enabled: hostHyperdeckMonitoringEnabled };
  broadcast(message);
  broadcastViewers(message);
}
hyperDeckMonitor.on('state', data => broadcastHyperdeckState(data));
let viewerUpstream = null;
let viewerUpstreamGeneration = 0;
let hostHyperdeckViewerControlEnabled = false;
let remoteHyperdeckControlEnabled = false;
let viewerCommandSequence = 0;
const pendingViewerCommands = new Map();
function broadcastHyperdeckControlAvailability() {
  const enabled = viewerUpstream ? remoteHyperdeckControlEnabled : hostHyperdeckMonitoringEnabled && hostHyperdeckViewerControlEnabled;
  const message = { type: 'hyperdeckControlAvailability', enabled };
  broadcast(message);
  broadcastViewers(message);
}
function failPendingViewerCommands(reason) {
  for (const [id, pending] of pendingViewerCommands) {
    clearTimeout(pending.timer);
    if (pending.client.readyState === 1) pending.client.send(JSON.stringify({ replyTo: pending.requestId, ok: false, error: reason }));
    pendingViewerCommands.delete(id);
  }
}
function forwardViewerHyperdeckCommand(client, message, reply) {
  if (!remoteHyperdeckControlEnabled || viewerUpstream?.readyState !== WebSocket.OPEN) {
    return reply(false, null, 'The ShowDesk Host has not enabled Viewer HyperDeck control.');
  }
  const upstreamId = `viewer-hyperdeck-${Date.now()}-${++viewerCommandSequence}`;
  const timer = setTimeout(() => {
    const pending = pendingViewerCommands.get(upstreamId);
    if (!pending) return;
    pendingViewerCommands.delete(upstreamId);
    reply(false, null, 'The ShowDesk Host did not respond to the HyperDeck request.');
  }, 12000);
  pendingViewerCommands.set(upstreamId, { client, requestId: message.id, reply, timer });
  viewerUpstream.send(JSON.stringify({ id: upstreamId, type: 'hyperdeckCommand', deckId: message.deckId, request: message.request }));
}
const stateBroadcast = createLatestStateCoalescer(({ instance, state }) => {
  if (atem !== instance || !hasConnected) return;
  const normalized = normalizeState(state);
  if (normalized) {
    const message = { type: 'state', data: normalized };
    broadcast(message);
    broadcastViewers(message);
  }
}, 100);

function viewerSnapshot() {
  if (!hasConnected || !lastState) return null;
  const normalized = normalizeState(lastState);
  if (!normalized) return null;
  return { type: 'snapshot', data: { ...discovery(lastState), ...normalized } };
}
function broadcastViewers(message) {
  const payload = JSON.stringify(message);
  for (const ws of viewerClients) if (ws.readyState === 1) ws.send(payload);
}
function normalizeReferenceAttention(value) {
  if (!value || typeof value !== 'object') return { attached: false, name: '', categories: [] };
  const categories = Array.isArray(value.categories) ? value.categories.slice(0, 8).map(category => ({
    category: String(category.category || '').slice(0, 48),
    label: String(category.label || '').slice(0, 80),
    status: String(category.status || '').slice(0, 32),
    summary: String(category.summary || '').slice(0, 100),
    note: String(category.note || '').slice(0, 160),
    details: Array.isArray(category.details) ? category.details.slice(0, 40).map(item => ({
      name: String(item.name || '').slice(0, 100),
      kind: String(item.kind || '').slice(0, 32),
      message: String(item.message || '').slice(0, 180)
    })) : []
  })) : [];
  return { attached: Boolean(value.attached), name: String(value.name || '').slice(0, 120), categories };
}
function broadcastViewerCount() {
  broadcast({ type: 'viewerCount', count: viewerClients.size });
}

const { asset, ASSETS } = require('./static-assets');

function discovery(state) {
  const normalized = normalizeState(state) || { inputs: [], aux: [], mixEffects: [], downstreamKeyers: [] };
  return {
    name: normalized.productIdentifier || 'ATEM Switcher', ip: currentIp,
    inputs: normalized.inputs.length, outputs: normalized.topology?.capabilityAuxBuses ?? normalized.aux.length,
    mes: normalized.mixEffects.length,
    keys: normalized.mixEffects.reduce((n, me) => n + me.upstreamKeyers.length, 0) + normalized.downstreamKeyers.length,
    inputList: normalized.inputs, ...normalized
  };
}
function broadcast(message) {
  const payload = JSON.stringify(message);
  for (const ws of clients) if (ws.readyState === 1) ws.send(payload);
}
function relayToOtherClients(source, message) {
  const payload = JSON.stringify(message);
  for (const ws of clients) if (ws !== source && ws.readyState === 1) ws.send(payload);
}
function broadcastHealthHeartbeat() {
  const message = { type: 'health', at: Date.now(), atemConnected: hasConnected };
  broadcast(message);
  broadcastViewers(message);
}
setInterval(broadcastHealthHeartbeat, 5000).unref();
function timeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
  ]).finally(() => clearTimeout(timer));
}
async function disconnectInstance(instance) {
  if (!instance) return;
  try { await Promise.race([instance.disconnect(), new Promise(resolve => setTimeout(resolve, 1000))]); } catch {}
}
async function disconnectAtem() {
  const instance = atem;
  const wasConnected = hasConnected;
  stateBroadcast.clear();
  atem = null; currentIp = null; lastState = null; hasConnected = false;
  await disconnectInstance(instance);
  if (wasConnected) {
    broadcast({ type: 'connection', status: 'disconnected', reason: 'ATEM disconnected intentionally' });
    broadcastViewers({ type: 'connection', status: 'waiting', reason: 'Host is not connected to an ATEM' });
  }
}
async function disconnectViewerHost() {
  ++viewerUpstreamGeneration;
  const ws = viewerUpstream;
  viewerUpstream = null;
  remoteHyperdeckControlEnabled = false;
  broadcastHyperdeckControlAvailability();
  failPendingViewerCommands('Viewer disconnected before the HyperDeck request completed.');
  if (ws) { try { ws.close(); } catch {} }
  return { disconnected: true };
}
async function connectAtem(ip) {
  await disconnectAtem();
  const AtemClass = loadAtem();
  const instance = new AtemClass();
  atem = instance; currentIp = ip; hasConnected = false;

  instance.on('stateChanged', (state) => {
    if (atem !== instance) return;
    lastState = state;
    stateBroadcast.schedule({ instance, state });
  });
  instance.on('disconnected', () => {
    if (atem !== instance) return;
    const wasConnected = hasConnected;
    stateBroadcast.clear();
    atem = null; currentIp = null; lastState = null; hasConnected = false;
    if (wasConnected) {
      const message = { type: 'connection', status: 'disconnected', reason: 'ATEM connection lost' };
      broadcast(message);
      broadcastViewers(message);
    }
  });
  instance.on('error', (error) => console.error('[ATEM]', error));

  // Some ATEM models/library versions can populate usable state before the
  // high-level "connected" event arrives. Discovery should wait for usable
  // topology/state, not one particular event ordering.
  let stateResolve;
  let stateReject;
  const usableState = new Promise((resolve, reject) => {
    stateResolve = resolve;
    stateReject = reject;
  });
  const hasUsableState = state => !!state && (
    Object.keys(state.inputs || {}).length > 0 ||
    (state.video?.mixEffects || []).filter(Boolean).length > 0 ||
    (state.video?.auxilliaries || []).length > 0 ||
    !!state.info?.productIdentifier
  );
  const onDiscoveryState = state => { if (hasUsableState(state)) stateResolve(state); };
  const onConnected = () => { if (hasUsableState(instance.state)) stateResolve(instance.state); };
  const onInitDisconnect = () => stateReject(new Error(`ATEM at ${ip} disconnected before discovery completed.`));
  instance.on('stateChanged', onDiscoveryState);
  instance.once('connected', onConnected);
  instance.once('disconnected', onInitDisconnect);

  try {
    await timeout(instance.connect(ip), CONNECT_TIMEOUT_MS, `Connection to ATEM at ${ip} timed out after ${CONNECT_TIMEOUT_MS / 1000} seconds.`);
    const discoveredState = hasUsableState(instance.state)
      ? instance.state
      : await timeout(usableState, STATE_TIMEOUT_MS, `ATEM at ${ip} responded, but usable switcher state was not received within ${STATE_TIMEOUT_MS / 1000} seconds.`);
    instance.removeListener('stateChanged', onDiscoveryState);
    instance.removeListener('disconnected', onInitDisconnect);
    if (!discoveredState) throw new Error(`ATEM at ${ip} initialized without switcher state.`);
    if (atem !== instance) throw new Error('ATEM connection attempt was cancelled.');
    hasConnected = true;
    lastState = discoveredState;
    const discovered = discovery(discoveredState);
    broadcastViewers({ type: 'snapshot', data: discovered });
    return discovered;
  } catch (error) {
    instance.removeListener('stateChanged', onDiscoveryState);
    instance.removeListener('disconnected', onInitDisconnect);
    if (atem === instance) {
      atem = null; currentIp = null; lastState = null; hasConnected = false;
    }
    await disconnectInstance(instance);
    throw error;
  }
}

async function checkViewerHostHealth(target) {
  const host = target.includes(':') ? target.split(':')[0] : target;
  const port = target.includes(':') ? Number(target.split(':').pop()) : VIEWER_PORT;
  return new Promise((resolve, reject) => {
    const req = http.get({ host, port, path: '/health', timeout: 3500 }, res => {
      let body='';res.setEncoding('utf8');res.on('data',chunk=>body+=chunk);res.on('end',()=>{
        if(res.statusCode!==200)return reject(new Error(`ShowDesk Host responded on port ${port}, but its Viewer health check returned HTTP ${res.statusCode}.`));
        try { const data=JSON.parse(body); if(data.service!=='ShowDesk Viewer')throw new Error('Unexpected service'); resolve(data); }
        catch { reject(new Error(`A service answered at ${host}:${port}, but it was not the ShowDesk Viewer service.`)); }
      });
    });
    req.on('timeout',()=>req.destroy(new Error('timeout')));
    req.on('error',error=>reject(new Error(`ShowDesk Host could not be reached at ${host}:${port}. Check that Host mode is open, both computers are on the same LAN, and the firewall allows ShowDesk. (${error.message||error})`)));
  });
}

async function connectViewerHost(host) {
  const generation = ++viewerUpstreamGeneration;
  const previous = viewerUpstream; viewerUpstream = null;
  if (previous) { try { previous.close(); } catch {} }
  failPendingViewerCommands('Viewer connection changed before the HyperDeck request completed.');
  remoteHyperdeckControlEnabled = false;
  broadcastHyperdeckControlAvailability();
  const target = String(host || '').trim().replace(/^wss?:\/\//, '').replace(/\/$/, '');
  if (!target) throw new Error('ShowDesk Host address is required.');
  await checkViewerHostHealth(target);
  broadcast({ type: 'connection', status: 'viewer-host-found', host: target });
  const url = `ws://${target.includes(':') ? target : target + ':' + VIEWER_PORT}/viewer`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url); viewerUpstream = ws; let settled = false;
    const isCurrent = () => generation === viewerUpstreamGeneration && viewerUpstream === ws;
    const timer = setTimeout(() => { if (!settled && isCurrent()) { settled = true; viewerUpstream = null; remoteHyperdeckControlEnabled = false; broadcastHyperdeckControlAvailability(); failPendingViewerCommands('ShowDesk Host did not respond before the HyperDeck request completed.'); try { ws.close(); } catch {} reject(new Error('ShowDesk Host did not respond in time.')); } }, 10000);
    ws.on('message', raw => {
      if (!isCurrent()) return;
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.replyTo && pendingViewerCommands.has(msg.replyTo)) {
        const pending = pendingViewerCommands.get(msg.replyTo);
        clearTimeout(pending.timer);
        pendingViewerCommands.delete(msg.replyTo);
        if (pending.client.readyState === 1) pending.client.send(JSON.stringify({ replyTo: pending.requestId, ok: msg.ok === true, data: msg.data, error: msg.error }));
        return;
      }
      if (msg.type === 'snapshot') { broadcast({ type: 'connection', status: 'viewer-connected', data: msg.data }); if (!settled) { settled = true; clearTimeout(timer); resolve({ status: 'connected', data: msg.data }); } return; }
      if (msg.type === 'state') { broadcast(msg); return; }
      if (msg.type === 'hyperdecks' || msg.type === 'hyperdeckAvailability') { broadcast(msg); return; }
      if (msg.type === 'hyperdeckControlAvailability') { remoteHyperdeckControlEnabled = msg.enabled === true; broadcastHyperdeckControlAvailability(); return; }
      if (msg.type === 'connection') { broadcast(msg); if (!settled && msg.status === 'waiting') { settled = true; clearTimeout(timer); resolve({ status: 'waiting', reason: msg.reason || 'Host is waiting for an ATEM.' }); } }
    });
    ws.on('error', error => { if (!settled && isCurrent()) { settled = true; clearTimeout(timer); viewerUpstream = null; remoteHyperdeckControlEnabled = false; broadcastHyperdeckControlAvailability(); failPendingViewerCommands('ShowDesk Host connection failed before the HyperDeck request completed.'); reject(new Error(`Unable to reach ShowDesk Host at ${target}: ${error.message || error}`)); } });
    ws.on('close', () => { if (!isCurrent()) return; viewerUpstream = null; remoteHyperdeckControlEnabled = false; broadcastHyperdeckControlAvailability(); failPendingViewerCommands('ShowDesk Host connection lost before the HyperDeck request completed.'); if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`Unable to reach ShowDesk Host at ${target}.`)); } else broadcast({ type: 'connection', status: 'disconnected', reason: 'ShowDesk Host connection lost' }); });
  });
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  const item = ASSETS[pathname];
  if (!item) { res.writeHead(404); return res.end('Not found'); }
  try {
    res.writeHead(200, { 'Content-Type': item[1], 'Cache-Control': 'no-store' });
    res.end(asset(item[0]));
  } catch {
    res.writeHead(500); res.end('ShowDesk asset error');
  }
});
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  clients.add(ws);
  if (hasConnected && lastState) {
    const normalized = normalizeState(lastState);
    if (normalized) {
      ws.send(JSON.stringify({ type: 'connection', status: 'host-connected', ip: currentIp, data: { ...discovery(lastState), ...normalized } }));
      ws.send(JSON.stringify({ type: 'state', data: normalized }));
    }
  }
  ws.send(JSON.stringify({ type: 'hyperdecks', data: hyperDeckMonitor.snapshot() }));
  ws.send(JSON.stringify({ type: 'hyperdeckAvailability', enabled: hostHyperdeckMonitoringEnabled }));
  ws.send(JSON.stringify({ type: 'hyperdeckControlAvailability', enabled: hostHyperdeckMonitoringEnabled && hostHyperdeckViewerControlEnabled }));
  for (const message of viewerRelayCache.values()) ws.send(JSON.stringify(message));
  ws.on('close', () => clients.delete(ws));
  ws.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const reply = (ok, data, error) => { if (ws.readyState === 1) ws.send(JSON.stringify({ replyTo: msg.id, ok, data, error })); };
    try {
      if (msg.type === 'viewerRelay') {
        const data = msg.data;
        if (!data || !['state', 'connection', 'health', 'hyperdecks', 'hyperdeckAvailability', 'hyperdeckControlAvailability', 'viewerCount', 'referenceAttention'].includes(data.type)) return;
        const shared = { ...data, sharedViewer: true };
        viewerRelayCache.set(data.type, shared);
        relayToOtherClients(ws, shared);
        return;
      }
      if (msg.type === 'referenceAttention') {
        hostReferenceAttention = normalizeReferenceAttention(msg.data);
        broadcastViewers({ type: 'referenceAttention', data: hostReferenceAttention });
        return reply(true, { published: true });
      }
      if (msg.type === 'connect') { viewerRelayCache.clear(); return reply(true, await connectAtem(msg.ip)); }
      if (msg.type === 'configureHyperdecks') {
        hostHyperdeckMonitoringEnabled = msg.enabled === true;
        hostHyperdeckViewerControlEnabled = msg.viewerControlEnabled === true;
        broadcastHyperdeckAvailability();
        broadcastHyperdeckControlAvailability();
        const devices = hyperDeckMonitor.configure(hostHyperdeckMonitoringEnabled ? (msg.devices || []) : []);
        broadcastHyperdeckState();
        return reply(true, { devices });
      }
      if (msg.type === 'hyperdeckCommand') {
        if (hostHyperdeckMonitoringEnabled) return reply(true, await hyperDeckMonitor.executeUserCommand(msg.deckId, msg.request));
        if (viewerUpstream) return forwardViewerHyperdeckCommand(ws, msg, reply);
        throw new Error('Connect to a ShowDesk Host and enable Viewer HyperDeck control in the Host’s Settings.');
      }
      if (msg.type === 'connectViewerHost') return reply(true, await connectViewerHost(msg.host));
      if (msg.type === 'disconnectViewerHost') return reply(true, await disconnectViewerHost());
      if (msg.type === 'disconnect') { await disconnectAtem(); return reply(true, { disconnected: true }); }
      reply(false, null, 'Unknown request');
    } catch (error) {
      console.error('[ShowDesk]', error);
      reply(false, null, error.message || String(error));
    }
  });
});
// Viewer service is intentionally separate from the local control service.
const viewerServer = http.createServer((req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ service: 'ShowDesk Viewer', connected: hasConnected, model: lastState ? discovery(lastState).name : null }));
  }
  const item = ASSETS[pathname === '/' ? '/mobile' : pathname];
  if (!item) { res.writeHead(404); return res.end('Not found'); }
  try {
    res.writeHead(200, {
      'Content-Type': item[1],
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    });
    res.end(asset(item[0]));
  } catch {
    res.writeHead(500); res.end('ShowDesk Viewer asset error');
  }
});
const viewerWss = new WebSocketServer({ server: viewerServer, path: '/viewer' });
viewerWss.on('connection', ws => {
  viewerClients.add(ws);
  broadcastViewerCount();
  ws.send(JSON.stringify({ type: 'hyperdeckAvailability', enabled: hostHyperdeckMonitoringEnabled }));
  ws.send(JSON.stringify({ type: 'hyperdeckControlAvailability', enabled: hostHyperdeckMonitoringEnabled && hostHyperdeckViewerControlEnabled }));
  ws.send(JSON.stringify({ type: 'hyperdecks', data: viewerHyperdeckSnapshot() }));
  const snapshot = viewerSnapshot();
  if (snapshot) ws.send(JSON.stringify(snapshot));
  else ws.send(JSON.stringify({ type: 'connection', status: 'waiting', reason: 'Host is not connected to an ATEM' }));
  ws.send(JSON.stringify({ type: 'referenceAttention', data: hostReferenceAttention }));
  ws.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type !== 'hyperdeckCommand') return;
    const reply = (ok, data, error) => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ replyTo: msg.id, ok, data, error }));
    };
    try {
      if (!hostHyperdeckMonitoringEnabled || !hostHyperdeckViewerControlEnabled) throw new Error('The ShowDesk Host has not enabled Viewer HyperDeck control.');
      reply(true, await hyperDeckMonitor.executeUserCommand(msg.deckId, msg.request));
    } catch (error) {
      reply(false, null, error.message || String(error));
    }
  });
  ws.on('close', () => { viewerClients.delete(ws); broadcastViewerCount(); });
});
viewerServer.listen(VIEWER_PORT, VIEWER_HOST, () => {
  console.log(`ShowDesk read-only viewer service listening on ${VIEWER_HOST}:${VIEWER_PORT}`);
});

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}`;
  console.log(`ShowDesk running at ${url}`);
  if (process.env.SHOWDESK_NO_OPEN !== '1') {
    const cmd = process.platform === 'darwin' ? `open "${url}"` : process.platform === 'win32' ? `start "" "${url}"` : `xdg-open "${url}"`;
    exec(cmd, () => {});
  }
});
process.on('SIGINT', async () => { hyperDeckMonitor.close(); await disconnectAtem(); process.exit(0); });
process.on('SIGTERM', async () => { hyperDeckMonitor.close(); await disconnectAtem(); process.exit(0); });
