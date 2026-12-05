'use strict';

/*
 * Goodblox web server + relay matching web/js/multiplayer.js.
 * Render: Build command "npm install", Start command "npm start".
 */

const express = require('express');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const multer = require('multer');
const admin = require('firebase-admin');

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 3000;
const WEB_DIR = path.join(__dirname, 'web');

const ROOM_CAPACITY = 16; // The current multiplayer.js UI clamps rooms to 16.
const MAX_PAYLOAD = 64 * 1024;
// Bound queued WebSocket data so slow clients do not accumulate stale movement.
const MAX_STATE_BACKLOG = 96 * 1024;
const MAX_NAME = 40;
const MAX_PLACE = 80;
const MAX_ROOMS = 500;

// Firebase Admin is optional for local relay-only development. Set
// FIREBASE_SERVICE_ACCOUNT to the JSON service-account secret in Render.
let firebaseReady = false;
let firestore = null;
let bucket = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const credential = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!admin.apps.length) admin.initializeApp({
      credential: admin.credential.cert(credential),
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET || 'goodblox-7f743.firebasestorage.app'
    });
    firestore = admin.firestore();
    bucket = admin.storage().bucket();
    firebaseReady = true;
  }
} catch (error) {
  console.error('[firebase] initialization failed:', error.message);
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 32 * 1024 * 1024, files: 1 } });
const rooms = new Map();       // room id -> room
const clients = new Map();     // ws -> player

function clean(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function send(ws, data) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(data));
  return true;
}

function sendLatestState(ws, data) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  // State is superseded by the next snapshot. Drop it when the socket is behind
  // rather than delivering a long queue of obsolete positions.
  if (ws.bufferedAmount > MAX_STATE_BACKLOG) return false;
  ws.send(data);
  return true;
}

function roster(room) {
  return Array.from(room.players.values(), player => ({
    id: player.id,
    name: player.name,
    host: player.id === room.hostId
  }));
}

function broadcastRoster(room) {
  const message = { t: 'roster', players: roster(room) };
  for (const player of room.players.values()) send(player.ws, message);
}

function removeRoom(room) {
  rooms.delete(room.id);
  for (const player of room.players.values()) {
    clients.delete(player.ws);
    if (player.ws.readyState === WebSocket.OPEN) {
      send(player.ws, { t: 'hostLeft' });
      player.ws.close(1000, 'Room empty');
    }
  }
  room.players.clear();
}

function leave(ws) {
  const player = clients.get(ws);
  if (!player) return;

  clients.delete(ws);
  const room = player.room;
  room.players.delete(player.id);

  // Empty rooms are removed. A non-empty room survives if its host leaves.
  if (room.players.size === 0) {
    rooms.delete(room.id);
    return;
  }

  if (player.id === room.hostId) {
    // Map insertion order elects the oldest remaining connected player.
    const nextHost = room.players.values().next().value;
    if (!nextHost) {
      rooms.delete(room.id);
      return;
    }
    room.hostId = nextHost.id;
    const players = roster(room);
    for (const member of room.players.values()) {
      send(member.ws, { t: 'hostChanged', host: room.hostId, players });
    }
  } else {
    broadcastRoster(room);
  }
}

function fail(ws, code, message) {
  send(ws, { t: 'error', code, message });
  if (ws.readyState === WebSocket.OPEN) {
    ws.close(1008, code);
  }
}

function createRoom(ws, params) {
  const place = clean(params.get('place'), MAX_PLACE);
  const name = clean(params.get('name') || 'Player', MAX_NAME) || 'Player';

  if (!place) return fail(ws, 'INVALID_PLACE', 'A place name is required.');
  if (rooms.size >= MAX_ROOMS) return fail(ws, 'SERVER_FULL', 'The room directory is full.');

  const room = {
    id: crypto.randomUUID(),
    place,
    hostId: crypto.randomUUID(),
    players: new Map(),
    createdAt: Date.now()
  };

  const player = { id: room.hostId, name, ws, room };
  room.players.set(player.id, player);
  rooms.set(room.id, room);
  clients.set(ws, player);

  send(ws, {
    t: 'welcome',
    room: room.id,
    self: player.id,
    host: room.hostId,
    place: room.place,
    max: ROOM_CAPACITY,
    players: roster(room)
  });
}

function joinRoom(ws, params) {
  const place = clean(params.get('place'), MAX_PLACE);
  const roomId = clean(params.get('room'), 64);
  const name = clean(params.get('name') || 'Player', MAX_NAME) || 'Player';

  if (!place || !roomId) return fail(ws, 'INVALID_REQUEST', 'Place and room are required.');

  const room = rooms.get(roomId);
  if (!room || room.place !== place) {
    return fail(ws, 'ROOM_NOT_FOUND', 'That room no longer exists. Refresh the room list.');
  }
  if (room.players.size >= ROOM_CAPACITY) {
    return fail(ws, 'ROOM_FULL', 'That room is full.');
  }

  const player = { id: crypto.randomUUID(), name, ws, room };
  room.players.set(player.id, player);
  clients.set(ws, player);

  send(ws, {
    t: 'welcome',
    room: room.id,
    self: player.id,
    host: room.hostId,
    place: room.place,
    max: ROOM_CAPACITY,
    players: roster(room)
  });
  broadcastRoster(room);
}

function handlePacket(ws, raw) {
  let message;
  try {
    message = JSON.parse(String(raw));
  } catch {
    return fail(ws, 'BAD_JSON', 'Invalid message.');
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;

  const player = clients.get(ws);
  if (!player) return;

  const room = player.room;

  // Joiners send commands to the host. The relay never interprets gameplay data.
  if (message.t === 'cmd') {
    if (player.id === room.hostId) return;
    const host = room.players.get(room.hostId);
    if (host) send(host.ws, {
      t: 'cmd',
      from: player.id,
      d: message.d
    });
    return;
  }

  // The host sends authoritative state to all clients or selected client IDs.
  if (message.t === 'state') {
    if (player.id !== room.hostId) return;

    const data = JSON.stringify({ t: 'state', d: message.d });
    if (message.to === 'all' || message.to == null) {
      for (const other of room.players.values()) {
        if (other.id !== room.hostId) sendLatestState(other.ws, data);
      }
      return;
    }

    const targets = Array.isArray(message.to) ? message.to : [message.to];
    for (const id of targets.slice(0, ROOM_CAPACITY)) {
      const target = room.players.get(String(id));
      if (target && target.id !== room.hostId) sendLatestState(target.ws, data);
    }
    return;
  }

  if (message.t === 'kick') {
    if (player.id !== room.hostId) return;
    const targetId = clean(message.playerId, 64);
    const target = room.players.get(targetId);
    if (!target || target.id === room.hostId) return;
    send(target.ws, { t: 'kicked', reason: clean(message.reason || 'Removed by host', 120) });
    target.ws.close(4001, 'Kicked by host');
    leave(target.ws);
    return;
  }

  if (message.t === 'leave') {
    leave(ws);
    return;
  }

  if (message.t === 'ping') {
    // Echo the client's timestamp so multiplayer.js can measure RTT.
    send(ws, { t: 'pong', at: Number.isFinite(message.at) ? message.at : null, serverAt: Date.now() });
  }
}

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

// Shared GoodBlox account session. On production subdomains the cookie is
// scoped to .goodblox.xyz.ci so sibling GoodBlox services can verify it too.
const GB_SESSION_COOKIE = 'gb_session';
const GB_SESSION_MS = 14 * 24 * 60 * 60 * 1000; // Firebase session cookies max out at 14 days.
const FIREBASE_WEB_API_KEY_RAW = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyASPTQnqLceSVjwJcJnQ6b7xglcTMf9v4';
const FIREBASE_WEB_API_KEY = String(FIREBASE_WEB_API_KEY_RAW).trim();
// Log safe diagnostics only; never print the API key itself.
console.log(`[auth] Firebase Web API key configured: ${Boolean(FIREBASE_WEB_API_KEY)}; length=${FIREBASE_WEB_API_KEY.length}; surroundingWhitespace=${FIREBASE_WEB_API_KEY_RAW !== FIREBASE_WEB_API_KEY}`);
const loginAttemptsByIp = new Map();
const loginAttemptsByName = new Map();
function recordLoginAttempt(map, key, maximum) {
  const now = Date.now();
  const recent = (map.get(key) || []).filter(time => now - time < 15 * 60 * 1000);
  if (recent.length >= maximum) { map.set(key, recent); return false; }
  recent.push(now); map.set(key, recent); return true;
}
function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return '';
}
function sanitizeAvatar(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const colors = {};
  for (const key of ['head', 'torso', 'arms', 'legs']) {
    const n = Number(value.colors && value.colors[key]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    colors[key] = n;
  }
  const asset = input => {
    if (input == null || input === '') return null;
    const v = String(input);
    return v.length <= 180 && /^content\/[A-Za-z0-9_./-]+$/.test(v) && !v.includes('..') ? v : null;
  };
  const face = asset(value.face);
  const tshirt = asset(value.tshirt);
  if ((value.face && !face) || (value.tshirt && !tshirt)) return null;
  return { colors, face, tshirt };
}
function sessionCookieOptions(req) {
  const options = { httpOnly: true, secure: req.secure || req.headers['x-forwarded-proto'] === 'https', sameSite: 'lax', path: '/', maxAge: GB_SESSION_MS };
  if (req.hostname === 'goodblox.xyz.ci' || req.hostname.endsWith('.goodblox.xyz.ci')) options.domain = '.goodblox.xyz.ci';
  return options;
}
async function profileForUid(uid) {
  const snap = await firestore.collection('users').doc(uid).get();
  return snap.exists ? snap.data() : {};
}
async function findAccountByUsername(username) {
  const found = new Map();
  for (const field of ['username', 'characterName']) {
    const snap = await firestore.collection('users').where(field, '==', username).limit(2).get();
    for (const doc of snap.docs) found.set(doc.id, doc.data());
  }
  if (found.size !== 1) return null;
  const [uid, data] = [...found.entries()][0];
  return { uid: String(data.uid || uid), email: String(data.email || ''), profile: data };
}
async function verifySession(req) {
  if (!firebaseReady) return null;
  const token = readCookie(req, GB_SESSION_COOKIE);
  if (!token) return null;
  try { return await admin.auth().verifySessionCookie(token, true); } catch (_) { return null; }
}

app.post('/api/auth/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!firebaseReady || !FIREBASE_WEB_API_KEY) {
      return res.status(503).json({ error: 'GoodBlox login is not configured.' });
    }

    const username = clean(req.body && req.body.username, 20);
    const password = String((req.body && req.body.password) || '');
    if (!/^[A-Za-z0-9]{3,20}$/.test(username) || !password || password.length > 256) {
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }

    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
      .split(',')[0].trim();
    if (!recordLoginAttempt(loginAttemptsByIp, ip, 15) ||
        !recordLoginAttempt(loginAttemptsByName, username.toLowerCase(), 8)) {
      return res.status(429).json({ error: 'Too many login attempts. Please wait and try again.' });
    }

    // Use the main GoodBlox website as the single source of truth for
    // username resolution and password verification. This avoids the game
    // client guessing an email address or using a different account lookup.
    const mainLoginResponse = await fetch('https://goodblox.xyz.ci/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(15000)
    });
    const mainLogin = await mainLoginResponse.json().catch(() => ({}));

    if (!mainLoginResponse.ok || !mainLogin || !mainLogin.customToken) {
      if (mainLoginResponse.status === 429) {
        return res.status(429).json({ error: 'Too many login attempts. Please wait and try again.' });
      }
      if (mainLoginResponse.status === 503 || mainLoginResponse.status >= 500) {
        return res.status(503).json({ error: 'GoodBlox login is temporarily unavailable.' });
      }
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }

    // Exchange the main site's Firebase custom token for an ID token.
    // The ID token is then converted into this service's HttpOnly session cookie.
    const exchangeResponse = await fetch(
      'https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=' +
        encodeURIComponent(FIREBASE_WEB_API_KEY),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: mainLogin.customToken, returnSecureToken: true }),
        signal: AbortSignal.timeout(15000)
      }
    );
    const exchange = await exchangeResponse.json().catch(() => ({}));
    const uid = String(exchange.localId || '');
    const idToken = String(exchange.idToken || '');

    if (!exchangeResponse.ok || !uid || !idToken) {
      console.error('[auth] Firebase custom-token exchange failed:', exchange.error && exchange.error.message || 'Invalid response');
      return res.status(503).json({ error: 'GoodBlox login could not establish a game session. Please try again.' });
    }

    const profile = await profileForUid(uid);
    if (profile.isBanned === true) {
      return res.status(403).json({ error: 'This GoodBlox account is restricted.' });
    }

    const sessionCookie = await admin.auth().createSessionCookie(idToken, { expiresIn: GB_SESSION_MS });
    res.cookie(GB_SESSION_COOKIE, sessionCookie, sessionCookieOptions(req));

    firestore.collection('users').doc(uid).set({
      uid,
      lastLogin: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});

    return res.json({
      ok: true,
      username: String(profile.username || profile.characterName || username),
      avatar: sanitizeAvatar(profile.avatar),
      expiresIn: GB_SESSION_MS
    });
  } catch (error) {
    // Do not log passwords, custom tokens, ID tokens, or session cookies.
    console.error('[auth] login failed:', error.name === 'TimeoutError' ? 'Authentication request timed out' : error.message);
    return res.status(503).json({ error: 'GoodBlox login is temporarily unavailable. Please try again.' });
  }
});

app.get('/api/auth/me', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const decoded = await verifySession(req);
  if (!decoded) return res.status(401).json({ authenticated: false });
  try {
    const profile = await profileForUid(decoded.uid);
    if (profile.isBanned === true) return res.status(403).json({ authenticated: false, error: 'This GoodBlox account is restricted.' });
    return res.json({ authenticated: true, uid: decoded.uid, username: String(profile.username || profile.characterName || decoded.name || 'GoodBlox Player'), avatar: sanitizeAvatar(profile.avatar) });
  } catch (_) { return res.status(503).json({ authenticated: false, error: 'Could not load your GoodBlox profile.' }); }
});

app.post('/api/auth/logout', (req, res) => {
  const options = sessionCookieOptions(req);
  delete options.maxAge;
  res.clearCookie(GB_SESSION_COOKIE, options);
  res.set('Cache-Control', 'no-store').json({ ok: true });
});

app.put('/api/auth/avatar', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const decoded = await verifySession(req);
  if (!decoded) return res.status(401).json({ error: 'Sign in is required.' });
  const avatar = sanitizeAvatar(req.body.avatar);
  if (!avatar) return res.status(400).json({ error: 'Invalid avatar settings.' });
  try {
    await firestore.collection('users').doc(decoded.uid).set({ avatar }, { merge: true });
    res.json({ ok: true, avatar });
  } catch (error) {
    console.error('[auth] avatar save failed:', error.message);
    res.status(500).json({ error: 'Could not save your avatar.' });
  }
});

// Firebase-backed user game library. Files live in Cloud Storage; Firestore
// stores metadata only. Never expose the Admin credential to the browser.
async function requireUser(req, res, next) {
  if (!firebaseReady) return res.status(503).json({ error: 'Firebase server is not configured.' });
  try {
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    req.user = match ? await admin.auth().verifyIdToken(match[1]) : await verifySession(req);
    if (!req.user) return res.status(401).json({ error: 'Sign in is required.' });
    const profile = await profileForUid(req.user.uid);
    req.user.name = String(profile.username || profile.characterName || 'GoodBlox Player');
    next();
  } catch (_) {
    res.status(401).json({ error: 'Your sign-in has expired. Sign in again.' });
  }
}

app.get('/api/games', async (_req, res) => {
  if (!firebaseReady) return res.status(503).json({ error: 'Game library is not configured.' });
  try {
    const snap = await firestore.collection('Games').where('visibility', '==', 'public')
      .orderBy('createdAt', 'desc').limit(100).get();
    res.set('Cache-Control', 'no-store').json({ games: snap.docs.map(d => ({ id: d.id, ...d.data(), createdAt: d.data().createdAt?.toMillis?.() || null })) });
  } catch (error) {
    console.error('[games] list failed:', error.message);
    res.status(500).json({ error: 'Could not load games.' });
  }
});

app.post('/api/games', requireUser, upload.single('game'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a game file.' });
  const original = String(req.file.originalname || 'game').slice(0, 120);
  const ext = path.extname(original).toLowerCase();
  if (!['.rbxlx', '.xml'].includes(ext)) {
    return res.status(415).json({ error: 'Upload an XML place (.rbxlx). Convert binary .rbxl files first.' });
  }
  const head = req.file.buffer.subarray(0, 512).toString('utf8').trimStart();
  if (!/^<\?xml[\s\S]*?<roblox\b|^<roblox\b/i.test(head)) {
    return res.status(415).json({ error: 'This file is not a valid XML place.' });
  }
  const title = clean(req.body.title || path.basename(original, ext), 60) || 'Untitled place';
  const id = crypto.randomUUID();
  const storagePath = `Games/${req.user.uid}/${id}.rbxlx`;
  try {
    await bucket.file(storagePath).save(req.file.buffer, {
      resumable: false,
      metadata: { contentType: 'application/xml', cacheControl: 'private, max-age=0' }
    });
    await firestore.collection('Games').doc(id).set({
      title, ownerUid: req.user.uid, ownerName: clean(req.user.name || req.user.email || 'Player', 40),
      storagePath, size: req.file.size, format: 'rbxlx', visibility: 'public',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
    res.status(201).json({ ok: true, id, title });
  } catch (error) {
    console.error('[games] upload failed:', error.message);
    try { await bucket.file(storagePath).delete(); } catch (_) {}
    res.status(500).json({ error: 'Game could not be saved.' });
  }
});

app.delete('/api/games/:id', requireUser, async (req, res) => {
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Invalid game ID.' });
  try {
    const ref = firestore.collection('Games').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Game not found.' });
    if (doc.data().ownerUid !== req.user.uid) return res.status(403).json({ error: 'Only the owner can delete this game.' });
    await bucket.file(doc.data().storagePath).delete({ ignoreNotFound: true });
    await ref.delete();
    res.json({ ok: true });
  } catch (error) {
    console.error('[games] delete failed:', error.message);
    res.status(500).json({ error: 'Could not delete game.' });
  }
});

app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'goodblox-multiplayer',
    rooms: rooms.size,
    players: clients.size,
    firebase: firebaseReady
  });
});

app.get('/rooms', (req, res) => {
  const place = clean(req.query.place || '', MAX_PLACE);
  const list = [];

  for (const room of rooms.values()) {
    if (room.place !== place || !room.players.has(room.hostId)) continue;
    list.push({
      id: room.id,
      place: room.place,
      players: room.players.size,
      max: ROOM_CAPACITY,
      hostName: room.players.get(room.hostId).name
    });
  }

  res.set('Cache-Control', 'no-store');
  res.json({ v: 1, rooms: list });
});

app.use('/web', express.static(WEB_DIR, {
  index: ['index.html'],
  fallthrough: true,
  etag: true,
  maxAge: '1h'
}));

app.get('/', (_req, res) => res.redirect('/web/'));

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_PAYLOAD,
  perMessageDeflate: false
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.destroy();
    return;
  }

  if (url.pathname !== '/play' || url.searchParams.get('v') !== '1') {
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, ws => {
    wss.emit('connection', ws, url);
  });
});

wss.on('connection', (ws, url) => {
  // Disable Nagle's algorithm: small real-time input packets should not wait
  // to be coalesced with later packets.
  if (ws._socket && typeof ws._socket.setNoDelay === 'function') ws._socket.setNoDelay(true);
  const mode = url.searchParams.get('mode');
  if (mode === 'host') {
    createRoom(ws, url.searchParams);
  } else if (mode === 'join') {
    joinRoom(ws, url.searchParams);
  } else {
    fail(ws, 'INVALID_MODE', 'Use host or join mode.');
    return;
  }

  ws.on('message', raw => handlePacket(ws, raw));
  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (ws.isAlive === false) {
      leave(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
heartbeat.unref();

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Goodblox server listening on ${PORT}`);
  console.log(`Serving client from ${WEB_DIR} at /web/`);
  console.log('Relay: GET /rooms?place=... and WSS /play?v=1&mode=host|join');
});

function shutdown() {
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
