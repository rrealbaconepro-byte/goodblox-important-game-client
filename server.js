'use strict';

/*
 * Goodblox web server + relay matching web/js/multiplayer.js.
 * Render: Build command "npm install", Start command "npm start".
 */

const express = require('express');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const multer = require('multer');
const admin = require('firebase-admin');

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 3000;
const WEB_DIR = path.join(__dirname, 'web');

const ROOM_CAPACITY = 16;
const MAX_PAYLOAD = 64 * 1024;
const MAX_STATE_BACKLOG = 96 * 1024;
const MAX_NAME = 40;
const MAX_PLACE = 80;
const MAX_ROOMS = 500;

// Firebase Admin is optional for local relay-only development.
// Keep FIREBASE_SERVICE_ACCOUNT private in Render.
let firebaseReady = false;
let firestore = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const credential = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!admin.apps.length) admin.initializeApp({
      credential: admin.credential.cert(credential),
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET || 'goodblox-7f743.firebasestorage.app'
    });
    firestore = admin.firestore();
    firebaseReady = true;
  }
} catch (error) {
  console.error('[firebase] initialization failed:', error.message);
}

// Private GitHub repository storage. Configure these as Render environment variables.
const GH_OWNER = process.env.GITHUB_OWNER || 'rrealbaconepro-byte';
const GH_REPO = process.env.GITHUB_REPO || 'goodblox-game-storage';
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_API = 'https://api.github.com';
function githubReady() { return Boolean(GH_TOKEN && GH_OWNER && GH_REPO && GH_BRANCH); }
function githubHeaders(accept = 'application/vnd.github+json') {
  if (!githubReady()) throw new Error('GitHub storage is not configured.');
  return { Authorization: `Bearer ${GH_TOKEN}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'GoodBlox-Game-Storage' };
}
function githubPath(filePath) { return String(filePath).split('/').map(encodeURIComponent).join('/'); }
async function githubRequest(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...githubHeaders(), ...(options.headers || {}) } });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const error = new Error(`GitHub storage request failed (${response.status}): ${body.slice(0, 500)}`);
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}
async function githubGetMetadata(filePath) {
  const url = `${GH_API}/repos/${encodeURIComponent(GH_OWNER)}/${encodeURIComponent(GH_REPO)}/contents/${githubPath(filePath)}?ref=${encodeURIComponent(GH_BRANCH)}`;
  const response = await fetch(url, { headers: githubHeaders() });
  if (response.status === 404) return null;
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`GitHub metadata lookup failed (${response.status}): ${body.slice(0, 300)}`);
  }
  return response.json();
}
async function githubPutFile(filePath, buffer, message) {
  const existing = await githubGetMetadata(filePath);
  const body = { message, content: Buffer.from(buffer).toString('base64'), branch: GH_BRANCH };
  if (existing && existing.sha) body.sha = existing.sha;
  return githubRequest(`${GH_API}/repos/${encodeURIComponent(GH_OWNER)}/${encodeURIComponent(GH_REPO)}/contents/${githubPath(filePath)}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}
async function githubReadFile(filePath) {
  const url = `${GH_API}/repos/${encodeURIComponent(GH_OWNER)}/${encodeURIComponent(GH_REPO)}/contents/${githubPath(filePath)}?ref=${encodeURIComponent(GH_BRANCH)}`;
  const response = await fetch(url, { headers: githubHeaders('application/vnd.github.raw') });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`GitHub file read failed (${response.status}): ${body.slice(0, 300)}`);
  }
  return Buffer.from(await response.arrayBuffer());
}
async function githubDeleteFile(filePath, message) {
  const existing = await githubGetMetadata(filePath);
  if (!existing) return;
  await githubRequest(`${GH_API}/repos/${encodeURIComponent(GH_OWNER)}/${encodeURIComponent(GH_REPO)}/contents/${githubPath(filePath)}`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha: existing.sha, branch: GH_BRANCH })
  });
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 32 * 1024 * 1024, files: 1 }
});
const rooms = new Map();
const clients = new Map();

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
  if (ws.bufferedAmount > MAX_STATE_BACKLOG) return false;
  ws.send(data);
  return true;
}

function defaultAvatar() {
  return { colors: { head: 1, torso: 26, arms: 26, legs: 26 }, face: null, tshirt: null };
}

function roster(room) {
  return Array.from(room.players.values(), player => ({
    id: player.id,
    name: player.name,
    host: player.id === room.hostId,
    avatar: player.avatar || null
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

  if (room.players.size === 0) {
    rooms.delete(room.id);
    return;
  }

  if (player.id === room.hostId) {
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
  if (ws.readyState === WebSocket.OPEN) ws.close(1008, code);
}

function createRoom(ws, params) {
  const place = clean(params.get('place'), MAX_PLACE);
  const gameId = clean(params.get('gameId') || place, 80);
  const name = clean(params.get('name') || 'Player', MAX_NAME) || 'Player';

  if (!place) return fail(ws, 'INVALID_PLACE', 'A place name is required.');
  if (rooms.size >= MAX_ROOMS) return fail(ws, 'SERVER_FULL', 'The room directory is full.');

  const room = {
    id: crypto.randomUUID(),
    place,
    gameId,
    hostId: crypto.randomUUID(),
    maxPlayers: Math.max(1, Math.min(16, Number(ws.gbMaxPlayers) || 16)),
    players: new Map(),
    createdAt: Date.now()
  };

  const profile = ws.gbProfile || null;
  const player = {
    id: room.hostId, name: profile && profile.username ? profile.username : name,
    uid: profile && profile.uid ? profile.uid : null,
    avatar: profile && profile.avatar ? profile.avatar : defaultAvatar(),
    ws, room
  };
  room.players.set(player.id, player);
  rooms.set(room.id, room);
  clients.set(ws, player);

  send(ws, {
    t: 'welcome',
    room: room.id,
    self: player.id,
    host: room.hostId,
    place: room.place,
    gameId: room.gameId,
    max: room.maxPlayers,
    players: roster(room)
  });
}

function joinRoom(ws, params) {
  const place = clean(params.get('place'), MAX_PLACE);
  const gameId = clean(params.get('gameId') || place, 80);
  const roomId = clean(params.get('room'), 64);
  const name = clean(params.get('name') || 'Player', MAX_NAME) || 'Player';

  if (!place || !roomId) return fail(ws, 'INVALID_REQUEST', 'Place and room are required.');

  const room = rooms.get(roomId);
  if (!room || room.place !== place || room.gameId !== gameId) {
    return fail(ws, 'ROOM_NOT_FOUND', 'That room no longer exists. Refresh the room list.');
  }
  if (room.players.size >= room.maxPlayers) {
    return fail(ws, 'ROOM_FULL', 'That room is full.');
  }

  const profile = ws.gbProfile || null;
  const player = {
    id: crypto.randomUUID(), name: profile && profile.username ? profile.username : name,
    uid: profile && profile.uid ? profile.uid : null,
    avatar: profile && profile.avatar ? profile.avatar : defaultAvatar(),
    ws, room
  };
  room.players.set(player.id, player);

  clients.set(ws, player);
  send(ws, {
    t: 'welcome',
    room: room.id,
    self: player.id,
    host: room.hostId,
    place: room.place,
    gameId: room.gameId,
    max: room.maxPlayers,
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

  if (message.t === 'cmd') {
    if (player.id === room.hostId) return;
    const host = room.players.get(room.hostId);
    if (host) send(host.ws, { t: 'cmd', from: player.id, d: message.d });
    return;
  }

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
    send(ws, {
      t: 'pong',
      at: Number.isFinite(message.at) ? message.at : null,
      serverAt: Date.now()
    });
  }
}

app.disable('x-powered-by');
// Allow the main GoodBlox site to use this API with the shared account cookie.
// This is an exact-origin allowlist, not a wildcard credentialed CORS policy.
const GAME_API_ORIGINS = new Set([
  'https://goodblox.xyz.ci',
  'https://www.goodblox.xyz.ci'
]);
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && GAME_API_ORIGINS.has(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Credentials', 'true');
    res.vary('Origin');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(origin && GAME_API_ORIGINS.has(origin) ? 204 : 403);
  next();
});
app.use(express.json({ limit: '32kb' }));

// Shared GoodBlox account session.
const GB_SESSION_COOKIE = 'gb_session';
const GB_SESSION_MS = 14 * 24 * 60 * 60 * 1000;
const loginAttemptsByIp = new Map();
const loginAttemptsByName = new Map();

function recordLoginAttempt(map, key, maximum) {
  const now = Date.now();
  const recent = (map.get(key) || []).filter(time => now - time < 15 * 60 * 1000);
  if (recent.length >= maximum) {
    map.set(key, recent);
    return false;
  }
  recent.push(now);
  map.set(key, recent);
  return true;
}

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      try { return decodeURIComponent(part.slice(index + 1).trim()); }
      catch (_) { return ''; }
    }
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
  const options = {
    httpOnly: true,
    secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
    sameSite: 'lax',
    path: '/',
    maxAge: GB_SESSION_MS
  };
  if (req.hostname === 'goodblox.xyz.ci' || req.hostname.endsWith('.goodblox.xyz.ci')) {
    options.domain = '.goodblox.xyz.ci';
  }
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
  try {
    return await admin.auth().verifySessionCookie(token, true);
  } catch (_) {
    return null;
  }
}

app.post('/api/auth/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!firebaseReady) {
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

    // The main GoodBlox website remains the source of truth for passwords
    // and username-to-account resolution.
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

    // Browser Firebase SDK exchanges this custom token using firebaseConfig
    // loaded by web/index.html. Never log the token.
    return res.json({
      ok: true,
      customToken: String(mainLogin.customToken),
      username: String(mainLogin.username || username)
    });
  } catch (error) {
    console.error('[auth] login preparation failed:',
      error.name === 'TimeoutError' ? 'Authentication request timed out' : error.message);
    return res.status(503).json({
      error: 'GoodBlox login is temporarily unavailable. Please try again.'
    });
  }
});

app.post('/api/auth/session', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!firebaseReady) {
      return res.status(503).json({ error: 'GoodBlox login is not configured.' });
    }

    // The main GoodBlox website is an explicitly allowlisted caller.
    // The global CORS middleware above sends credentialed CORS headers only
    // for GAME_API_ORIGINS; enforce the same allowlist on this sensitive route.
    const origin = req.get('origin');
    if (origin && !GAME_API_ORIGINS.has(origin)) {
      return res.status(403).json({ error: 'This website is not allowed to create a GoodBlox session.' });
    }

    const idToken = String((req.body && req.body.idToken) || '');
    if (!idToken || idToken.length > 12000) {
      return res.status(401).json({
        error: 'Firebase sign-in was not completed. Please log in again.'
      });
    }

    const decoded = await admin.auth().verifyIdToken(idToken, true);
    const uid = String(decoded.uid || '');
    if (!uid) return res.status(401).json({ error: 'Invalid Firebase sign-in.' });

    const profile = await profileForUid(uid);
    if (profile.isBanned === true) {
      return res.status(403).json({ error: 'This GoodBlox account is restricted.' });
    }

    const sessionCookie = await admin.auth().createSessionCookie(idToken, {
      expiresIn: GB_SESSION_MS
    });
    res.cookie(GB_SESSION_COOKIE, sessionCookie, sessionCookieOptions(req));

    firestore.collection('users').doc(uid).set({
      uid,
      lastLogin: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});

    return res.json({
      ok: true,
      authenticated: true,
      uid,
      username: String(profile.username || profile.characterName || decoded.name || 'GoodBlox Player'),
      avatar: sanitizeAvatar(profile.avatar),
      expiresIn: GB_SESSION_MS
    });
  } catch (error) {
    console.error('[auth] session creation failed:', error.code || error.message);
    return res.status(401).json({
      error: 'Firebase could not verify your sign-in. Please log in again.'
    });
  }
});

app.get('/api/auth/me', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const decoded = await verifySession(req);
  if (!decoded) return res.status(401).json({ authenticated: false });
  try {
    const profile = await profileForUid(decoded.uid);
    if (profile.isBanned === true) {
      return res.status(403).json({ authenticated: false, error: 'This GoodBlox account is restricted.' });
    }
    return res.json({
      authenticated: true,
      uid: decoded.uid,
      username: String(profile.username || profile.characterName || decoded.name || 'GoodBlox Player'),
      avatar: sanitizeAvatar(profile.avatar)
    });
  } catch (_) {
    return res.status(503).json({
      authenticated: false,
      error: 'Could not load your GoodBlox profile.'
    });
  }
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
  if (!firebaseReady) {
    return res.status(503).json({ error: 'Firebase server is not configured.' });
  }
  try {
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    req.user = match
      ? await admin.auth().verifyIdToken(match[1])
      : await verifySession(req);
    if (!req.user) return res.status(401).json({ error: 'Sign in is required.' });
    const profile = await profileForUid(req.user.uid);
    req.user.name = String(profile.username || profile.characterName || 'GoodBlox Player');
    next();
  } catch (_) {
    res.status(401).json({ error: 'Your sign-in has expired. Sign in again.' });
  }
}

function timestampMillis(value) {
  return value && typeof value.toMillis === 'function' ? value.toMillis() : null;
}

function readBuiltInGameNames() {
  const manifest = path.join(WEB_DIR, 'places', 'index.js');
  try {
    const source = fs.readFileSync(manifest, 'utf8');
    const match = source.match(/(?:window\.)?PLACE_REGISTRY\s*=\s*(\[[\s\S]*?\])/);
    if (!match) return [];
    const names = JSON.parse(match[1]);
    if (!Array.isArray(names)) return [];
    return [...new Set(names.map(name => clean(name, 80)).filter(Boolean))];
  } catch (error) {
    console.warn('[games] built-in manifest unavailable:', error.message);
    return [];
  }
}

app.get('/api/games', async (req, res) => {
  if (!firebaseReady) return res.status(503).json({ error: 'Game library is not configured.' });
  try {
    const snap = await firestore.collection('Games').get();
    const community = snap.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        type: 'community',
        title: clean(data.title || 'Untitled place', 60),
        ownerUid: data.ownerUid || null,
        ownerName: clean(data.ownerName || 'Player', 40),
        visibility: data.visibility || 'public',
        size: Number(data.size) || 0,
        playedCount: Number(data.playedCount) || 0,
        maxPlayers: Math.max(1, Math.min(16, Number(data.maxPlayers) || 16)),
        youtubeVideoId: typeof data.youtubeVideoId === 'string' ? data.youtubeVideoId : null,
        createdAt: timestampMillis(data.createdAt),
        updatedAt: timestampMillis(data.updatedAt || data.createdAt),
        thumbnailUrl: typeof data.thumbnailUrl === 'string' ? data.thumbnailUrl : null
      };
    }).filter(game => game.visibility === 'public');

    const builtIns = readBuiltInGameNames().map(name => ({
      id: 'builtin:' + name,
      type: 'builtin',
      title: name,
      ownerUid: null,
      ownerName: 'GoodBlox',
      visibility: 'public',
      size: 0,
      playedCount: 0,
      createdAt: null,
      updatedAt: null,
      thumbnailUrl: null
    }));

    const stats = await Promise.all(builtIns.map(async game => {
      try {
        const stat = await firestore.collection('GameStats').doc(game.id.slice(8)).get();
        if (stat.exists) game.playedCount = Number(stat.data().playedCount) || 0;
      } catch (_) {}
      return game;
    }));

    const games = community.concat(stats);
    const sort = String(req.query.sort || 'popular');
    if (sort === 'updated') games.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    else games.sort((a, b) => (b.playedCount || 0) - (a.playedCount || 0) || (b.createdAt || 0) - (a.createdAt || 0));
    res.set('Cache-Control', 'no-store').json({ games: games.slice(0, 300) });
  } catch (error) {
    console.error('[games] list failed:', error.message);
    res.status(500).json({ error: 'Could not load games.' });
  }
});


// Create a community game through the authenticated server. The browser sends
// the Firebase ID token; Admin SDK writes the XML file to Storage and metadata
// to Firestore, avoiding fragile client-side Storage reference construction.
app.post('/api/games', requireUser, upload.single('game'), async (req, res) => {
  if (!githubReady()) return res.status(503).json({ error: 'GitHub game storage is not configured on the server.' });
  if (!req.file) return res.status(400).json({ error: 'Choose an XML .rbxlx place file.' });
  if (req.file.size < 16 || req.file.size > 32 * 1024 * 1024) {
    return res.status(413).json({ error: 'Game files must be between 16 bytes and 32 MB.' });
  }
  const original = String(req.file.originalname || 'game.rbxlx').slice(0, 120);
  const ext = path.extname(original).toLowerCase();
  const head = req.file.buffer.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (!['.rbxlx', '.xml'].includes(ext) || !/^(?:<\?xml[\s\S]*?<roblox\b|<roblox\b)/i.test(head)) {
    return res.status(415).json({ error: 'Upload an XML place (.rbxlx or .xml). Binary .rbxl conversion is not available yet.' });
  }
  const title = clean(req.body && req.body.title || path.basename(original, ext), 60) || 'Untitled place';
  const maxPlayers = Math.max(1, Math.min(16, Number.parseInt(req.body && req.body.maxPlayers, 10) || 16));
  const youtubeVideoId = clean(req.body && req.body.youtubeVideoId || '', 20);
  if (youtubeVideoId && !/^[A-Za-z0-9_-]{11}$/.test(youtubeVideoId)) return res.status(400).json({ error: 'Invalid YouTube video ID.' });
  const id = crypto.randomUUID();
  const storagePath = `Games/${req.user.uid}/${id}.rbxlx`;
  const gameRef = firestore.collection('Games').doc(id);
  try {
    await githubPutFile(storagePath, req.file.buffer, `Upload GoodBlox game ${id}`);
    await gameRef.set({
      title,
      description: clean(req.body && req.body.description || '', 500),
      maxPlayers,
      youtubeVideoId: youtubeVideoId || null,
      ownerUid: req.user.uid,
      ownerName: clean(req.user.name || 'GoodBlox Player', 40),
      storagePath,
      size: req.file.size,
      format: 'rbxlx',
      visibility: 'public',
      playedCount: 0,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    return res.status(201).json({ ok: true, id, title, ownerName: req.user.name, size: req.file.size, maxPlayers, youtubeVideoId: youtubeVideoId || null });
  } catch (error) {
    console.error('[games] upload failed:', JSON.stringify({ id, storagePath, code: error.code || null, status: error.status || null, message: error.message }));
    try { await githubDeleteFile(storagePath, `Rollback failed GoodBlox upload ${id}`); } catch (cleanupError) { console.error('[games] GitHub upload cleanup failed:', cleanupError.message); }
    try { await gameRef.delete(); } catch (_) {}
    return res.status(500).json({ error: 'GitHub could not store this game. Check the Render logs for the [games] upload failed entry.' });
  }
});


app.get('/api/games/:id/servers', async (req, res) => {
  if (!firebaseReady) return res.status(503).json({ error: 'Game library is not configured.' });
  const id = clean(req.params.id, 100);
  try {
    let title = '';
    if (id.startsWith('builtin:')) {
      title = clean(id.slice(8), 80);
      if (!readBuiltInGameNames().includes(title)) return res.status(404).json({error:'Game not found.'});
    } else {
      const doc = await firestore.collection('Games').doc(id).get();
      if (!doc.exists) return res.status(404).json({error:'Game not found.'});
      const g = doc.data();
      if ((g.visibility || 'public') === 'private') {
        const u = await verifySession(req);
        if (!u || u.uid !== g.ownerUid) return res.status(404).json({error:'Game not found.'});
      }
      title = clean(g.title || '', 60);
    }
    const servers = [];
    for (const room of rooms.values()) {
      if (room.gameId !== id && room.place !== id && room.place !== title) continue;
      if (!room.players.has(room.hostId)) continue;
      servers.push({id:room.id, playerCount:room.players.size, maxPlayers:room.maxPlayers,
        players:Array.from(room.players.values(), p=>({id:p.id,name:p.name,host:p.id===room.hostId,avatar:p.avatar||null}))});
    }
    res.set('Cache-Control','no-store').json({servers});
  } catch(e) { console.error('[games] server list:',e.message); res.status(500).json({error:'Could not load servers.'}); }
});

app.get('/api/games/:id', async (req, res) => {
  const id = clean(req.params.id, 100);
  try {
    if (id.startsWith('builtin:')) {
      const title=clean(id.slice(8),80);
      if (!readBuiltInGameNames().includes(title)) return res.status(404).json({error:'Game not found.'});
      const st=await firestore.collection('GameStats').doc(title).get().catch(()=>null);
      return res.json({id,type:'builtin',title,description:'',ownerName:'GoodBlox',ownerUid:null,
        playedCount:st&&st.exists?Number(st.data().playedCount)||0:0,updatedAt:null,thumbnailUrl:null,visibility:'public'});
    }
    const doc=await firestore.collection('Games').doc(id).get();
    if (!doc.exists) return res.status(404).json({error:'Game not found.'});
    const g=doc.data();
    if ((g.visibility||'public')==='private') {
      const u=await verifySession(req);
      if (!u||u.uid!==g.ownerUid) return res.status(404).json({error:'Game not found.'});
    }
    res.set('Cache-Control','no-store').json({id,type:'community',title:clean(g.title||'Untitled place',60),
      description:clean(g.description||'',500),ownerUid:g.ownerUid||null,ownerName:clean(g.ownerName||'Player',40),
      maxPlayers:Math.max(1,Math.min(16,Number(g.maxPlayers)||16)),youtubeVideoId:typeof g.youtubeVideoId==='string'?g.youtubeVideoId:null,
      playedCount:Number(g.playedCount)||0,updatedAt:timestampMillis(g.updatedAt||g.createdAt),
      thumbnailUrl:typeof g.thumbnailUrl==='string'?g.thumbnailUrl:null,visibility:g.visibility||'public'});
  } catch(e) { console.error('[games] detail:',e.message); res.status(500).json({error:'Could not load game.'}); }
});

app.get('/api/my-games', requireUser, async (req, res) => {
  try {
    const snap = await firestore.collection('Games').where('ownerUid', '==', req.user.uid).get();
    const games = snap.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id, type: 'community', title: clean(data.title || 'Untitled place', 60),
        ownerUid: data.ownerUid, ownerName: clean(data.ownerName || req.user.name, 40),
        visibility: data.visibility || 'public', size: Number(data.size) || 0,
        playedCount: Number(data.playedCount) || 0,
        maxPlayers: Math.max(1, Math.min(16, Number(data.maxPlayers) || 16)),
        youtubeVideoId: typeof data.youtubeVideoId === 'string' ? data.youtubeVideoId : null,
        createdAt: timestampMillis(data.createdAt),
        updatedAt: timestampMillis(data.updatedAt || data.createdAt),
        thumbnailUrl: typeof data.thumbnailUrl === 'string' ? data.thumbnailUrl : null
      };
    });
    games.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    res.set('Cache-Control', 'no-store').json({ games });
  } catch (error) {
    console.error('[games] owner list failed:', error.message);
    res.status(500).json({ error: 'Could not load your games.' });
  }
});

app.post('/api/games/:id/play', async (req, res) => {
  if (!firebaseReady) return res.status(503).json({ error: 'Game statistics are unavailable.' });
  const id = clean(req.params.id, 100);
  try {
    if (id.startsWith('builtin:')) {
      const name = clean(id.slice(8), 80);
      if (!readBuiltInGameNames().includes(name)) return res.status(404).json({ error: 'Game not found.' });
      await firestore.collection('GameStats').doc(name).set({
        playedCount: admin.firestore.FieldValue.increment(1),
        lastPlayedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    } else {
      const ref = firestore.collection('Games').doc(id);
      const doc = await ref.get();
      if (!doc.exists) return res.status(404).json({ error: 'Game not found.' });
      const game = doc.data();
      if ((game.visibility || 'public') !== 'public') {
        const decoded = await verifySession(req);
        if (!decoded || decoded.uid !== game.ownerUid) return res.status(404).json({ error: 'Game not found.' });
      }
      await ref.update({ playedCount: admin.firestore.FieldValue.increment(1), lastPlayedAt: admin.firestore.FieldValue.serverTimestamp() });
    }
    res.set('Cache-Control', 'no-store').json({ ok: true });
  } catch (error) {
    console.error('[games] play count failed:', error.message);
    res.status(500).json({ error: 'Could not update play count.' });
  }
});

app.patch('/api/games/:id', requireUser, async (req, res) => {
  const id = clean(req.params.id, 80);
  if (!/^[a-f0-9-]{36}$/i.test(id)) return res.status(400).json({ error: 'Invalid game ID.' });
  const updates = {};
  if (typeof req.body.visibility === 'string') {
    if (!['public', 'private'].includes(req.body.visibility)) return res.status(400).json({ error: 'Visibility must be public or private.' });
    updates.visibility = req.body.visibility;
  }
  if (typeof req.body.title === 'string') {
    const title = clean(req.body.title, 60);
    if (!title) return res.status(400).json({ error: 'Enter a game title.' });
    updates.title = title;
  }
  if (typeof req.body.description === 'string') updates.description = clean(req.body.description, 500);
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid game changes were supplied.' });
  try {
    const ref = firestore.collection('Games').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Game not found.' });
    if (doc.data().ownerUid !== req.user.uid) return res.status(403).json({ error: 'Only the owner can edit this game.' });
    updates.updatedAt = admin.firestore.FieldValue.serverTimestamp();
    await ref.update(updates);
    res.json({ ok: true, updates });
  } catch (error) {
    console.error('[games] update failed:', error.message);
    res.status(500).json({ error: 'Could not update game.' });
  }
});


app.put('/api/games/:id/thumbnail', requireUser, upload.single('thumbnail'), async (req,res)=>{
  if (!githubReady()) return res.status(503).json({error:'GitHub game storage is not configured on the server.'});
  const id=clean(req.params.id,80);
  if(!/^[a-f0-9-]{36}$/i.test(id)) return res.status(400).json({error:'Invalid game ID.'});
  if(!req.file) return res.status(400).json({error:'Choose a thumbnail image.'});
  const ext=path.extname(String(req.file.originalname||'')).toLowerCase();
  const types={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'};
  if(!types[ext]||req.file.size>5*1024*1024) return res.status(415).json({error:'Use PNG, JPG, or WebP under 5 MB.'});
  try{
    const ref=firestore.collection('Games').doc(id),doc=await ref.get();
    if(!doc.exists)return res.status(404).json({error:'Game not found.'});
    if(doc.data().ownerUid!==req.user.uid)return res.status(403).json({error:'Only the owner can change this thumbnail.'});
    const storagePath=`GameThumbnails/${req.user.uid}/${id}${ext}`;
    await githubPutFile(storagePath, req.file.buffer, `Update GoodBlox thumbnail ${id}`);
    const url = `/api/games/${id}/thumbnail`;
    await ref.update({thumbnailUrl:url,thumbnailStoragePath:storagePath,thumbnailContentType:types[ext],updatedAt:admin.firestore.FieldValue.serverTimestamp()});
    res.json({ok:true,thumbnailUrl:url});
  }catch(e){console.error('[games] thumbnail:',e.message);res.status(500).json({error:'Could not update thumbnail.'});}
});

app.put('/api/games/:id/file', requireUser, upload.single('game'), async (req, res) => {
  if (!githubReady()) return res.status(503).json({error:'GitHub game storage is not configured on the server.'});
  const id = clean(req.params.id, 80);
  if (!/^[a-f0-9-]{36}$/i.test(id)) return res.status(400).json({ error: 'Invalid game ID.' });
  if (!req.file) return res.status(400).json({ error: 'Choose a replacement .rbxlx file.' });
  const original = String(req.file.originalname || 'game.rbxlx').slice(0, 120);
  const ext = path.extname(original).toLowerCase();
  const head = req.file.buffer.subarray(0, 512).toString('utf8').trimStart();
  if (!['.rbxlx', '.xml'].includes(ext) || !/^<\?xml[\s\S]*?<roblox\b|^<roblox\b/i.test(head)) {
    return res.status(415).json({ error: 'Replacement must be a valid XML .rbxlx place.' });
  }
  try {
    const ref = firestore.collection('Games').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Game not found.' });
    const game = doc.data();
    if (game.ownerUid !== req.user.uid) return res.status(403).json({ error: 'Only the owner can replace this game file.' });
    await githubPutFile(game.storagePath, req.file.buffer, `Replace GoodBlox game ${id}`);
    await ref.update({ size: req.file.size, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ ok: true, id, size: req.file.size });
  } catch (error) {
    console.error('[games] replacement failed:', error.message);
    res.status(500).json({ error: 'Could not replace the game file.' });
  }
});

app.get('/api/games/:id/thumbnail', async (req, res) => {
  if (!firebaseReady || !githubReady()) return res.status(503).end();
  const id = clean(req.params.id, 80);
  try {
    const doc = await firestore.collection('Games').doc(id).get();
    if (!doc.exists || !doc.data().thumbnailStoragePath) return res.status(404).end();
    const game = doc.data();
    if ((game.visibility || 'public') === 'private') {
      const decoded = await verifySession(req);
      if (!decoded || decoded.uid !== game.ownerUid) return res.status(404).end();
    }
    const bytes = await githubReadFile(game.thumbnailStoragePath);
    res.set('Content-Type', game.thumbnailContentType || 'image/png');
    res.set('Cache-Control', 'private, max-age=300');
    res.send(bytes);
  } catch (error) {
    console.error('[games] thumbnail fetch failed:', error.message);
    res.status(500).end();
  }
});

app.get('/api/games/:id/content', async (req, res) => {
  if (!firebaseReady || !githubReady()) return res.status(503).json({ error: 'Game storage is unavailable.' });
  const id = clean(req.params.id, 80);
  try {
    const ref = firestore.collection('Games').doc(id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Game not found.' });
    const game = doc.data();
    if ((game.visibility || 'public') === 'private') {
      const decoded = await verifySession(req);
      if (!decoded || decoded.uid !== game.ownerUid) return res.status(404).json({ error: 'Game not found.' });
    }
    const bytes = await githubReadFile(game.storagePath);
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'private, no-store');
    res.send(bytes);
  } catch (error) {
    console.error('[games] content fetch failed:', error.message);
    res.status(500).json({ error: 'Could not load this game file.' });
  }
});

app.post('/api/games/:id/shutdown', requireUser, async (req, res) => {
  const id = clean(req.params.id, 80);
  if (!/^[a-f0-9-]{36}$/i.test(id)) return res.status(400).json({ error: 'Invalid game ID.' });
  try {
    const doc = await firestore.collection('Games').doc(id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Game not found.' });
    const game = doc.data();
    if (game.ownerUid !== req.user.uid) return res.status(403).json({ error: 'Only the game owner can shut down its servers.' });
    let stopped = 0;
    for (const room of [...rooms.values()]) {
      if (room.gameId !== id && room.place !== id && room.place !== game.title) continue;
      for (const player of [...room.players.values()]) {
        clients.delete(player.ws);
        send(player.ws, { t: 'serverShutdown', reason: 'The game owner shut down this game server.' });
        if (player.ws.readyState === WebSocket.OPEN) player.ws.close(4003, 'Game server shut down');
      }
      room.players.clear();
      rooms.delete(room.id);
      stopped++;
    }
    res.json({ ok: true, stopped });
  } catch (error) {
    console.error('[games] shutdown failed:', error.message);
    res.status(500).json({ error: 'Could not shut down this game\'s servers.' });
  }
});

app.delete('/api/games/:id', requireUser, async (req, res) => {
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid game ID.' });
  }
  try {
    const ref = firestore.collection('Games').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Game not found.' });
    if (doc.data().ownerUid !== req.user.uid) {
      return res.status(403).json({ error: 'Only the owner can delete this game.' });
    }
    if (doc.data().storagePath) await githubDeleteFile(doc.data().storagePath, `Delete GoodBlox game ${req.params.id}`);
    if (doc.data().thumbnailStoragePath) await githubDeleteFile(doc.data().thumbnailStoragePath, `Delete GoodBlox thumbnail ${req.params.id}`);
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
  const gameId = clean(req.query.gameId || '', 100);
  const list = [];
  for (const room of rooms.values()) {
    if (room.place !== place || !room.players.has(room.hostId)) continue;
    if (gameId && room.gameId !== gameId) continue;
    list.push({
      id: room.id,
      place: room.place,
      gameId: room.gameId,
      players: room.players.size,
      max: room.maxPlayers,
      hostName: room.players.get(room.hostId).name,
      playerList: roster(room)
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

server.on('upgrade', async (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_) {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/play' || url.searchParams.get('v') !== '1') {
    socket.destroy();
    return;
  }

  // The shared HttpOnly cookie is automatically sent to the game subdomain.
  // Never trust avatar or account identity supplied in WebSocket query params.
  req.gbProfile = null;
  try {
    const decoded = await verifySession(req);
    if (decoded && decoded.uid) {
      const profile = await profileForUid(decoded.uid);
      if (profile.isBanned === true) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      req.gbProfile = {
        uid: String(decoded.uid),
        username: clean(profile.username || profile.characterName || decoded.name || 'Player', MAX_NAME),
        avatar: sanitizeAvatar(profile.avatar) || defaultAvatar()
      };
    }
  } catch (error) {
    console.warn('[relay] account profile unavailable:', error.message);
  }

  // Validate the selected game before creating or joining its room.
  try {
    const gameId = clean(url.searchParams.get('gameId') || '', 100);
    const placeName = clean(url.searchParams.get('place') || '', MAX_PLACE);
    if (!gameId || !placeName) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    req.gbMaxPlayers = 16;
    const builtInName = gameId.startsWith('builtin:') ? gameId.slice(8) : gameId;
    const isBuiltIn = readBuiltInGameNames().includes(builtInName) &&
      (gameId.startsWith('builtin:') || gameId === placeName);
    if (!isBuiltIn) {
      if (!firebaseReady) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const gameDoc = await firestore.collection('Games').doc(gameId).get();
      if (!gameDoc.exists) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const game = gameDoc.data();
      req.gbMaxPlayers = Math.max(1, Math.min(16, Number(game.maxPlayers) || 16));
      if ((game.visibility || 'public') === 'private' &&
          (!req.gbProfile || req.gbProfile.uid !== game.ownerUid)) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }
  } catch (error) {
    console.warn('[relay] game access validation failed:', error.message);
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, ws => {
    ws.gbProfile = req.gbProfile;
    ws.gbMaxPlayers = req.gbMaxPlayers || 16;
    wss.emit('connection', ws, url);
  });
});

wss.on('connection', (ws, url) => {
  if (ws._socket && typeof ws._socket.setNoDelay === 'function') {
    ws._socket.setNoDelay(true);
  }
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
  console.log('[storage] GitHub repository storage:', githubReady() ? `${GH_OWNER}/${GH_REPO}@${GH_BRANCH}` : 'NOT CONFIGURED');
});

function shutdown() {
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
