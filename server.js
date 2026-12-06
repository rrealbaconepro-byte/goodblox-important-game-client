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
  const identity = ws.gbIdentity || {};
  const name = clean(identity.name || params.get('name') || 'Player', MAX_NAME) || 'Player';

  if (!place) return fail(ws, 'INVALID_PLACE', 'A place name is required.');
  if (rooms.size >= MAX_ROOMS) return fail(ws, 'SERVER_FULL', 'The room directory is full.');

  const room = {
    id: crypto.randomUUID(),
    place,
    gameId,
    hostId: crypto.randomUUID(),
    players: new Map(),
    createdAt: Date.now()
  };

  const player = { id: room.hostId, name, ws, room, uid: identity.uid || null, avatar: identity.avatar || null };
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
    gameId: room.gameId,
    max: ROOM_CAPACITY,
    players: roster(room)
  });
}

function joinRoom(ws, params) {
  const place = clean(params.get('place'), MAX_PLACE);
  const gameId = clean(params.get('gameId') || place, 80);
  const roomId = clean(params.get('room'), 64);
  const identity = ws.gbIdentity || {};
  const name = clean(identity.name || params.get('name') || 'Player', MAX_NAME) || 'Player';

  if (!place || !roomId) return fail(ws, 'INVALID_REQUEST', 'Place and room are required.');

  const room = rooms.get(roomId);
  if (!room || room.place !== place || room.gameId !== gameId) {
    return fail(ws, 'ROOM_NOT_FOUND', 'That room no longer exists. Refresh the room list.');
  }
  if (room.players.size >= ROOM_CAPACITY) {
    return fail(ws, 'ROOM_FULL', 'That room is full.');
  }

  const player = { id: crypto.randomUUID(), name, ws, room, uid: identity.uid || null, avatar: identity.avatar || null };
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

async function socketIdentity(req, fallbackName) {
  const decoded = await verifySession(req);
  if (!decoded) {
    return { uid: null, name: clean(fallbackName || 'Guest', MAX_NAME) || 'Guest', avatar: null };
  }
  const profile = await profileForUid(decoded.uid);
  if (profile.isBanned === true) throw new Error('This GoodBlox account is restricted.');
  return {
    uid: decoded.uid,
    name: clean(profile.username || profile.characterName || decoded.name || fallbackName || 'Player', MAX_NAME) || 'Player',
    avatar: sanitizeAvatar(profile.avatar)
  };
}

async function validateSocketGame(gameId, place, identity) {
  if (gameId.startsWith('builtin:') || readBuiltInGameNames().includes(gameId)) {
    const title = clean(gameId.startsWith('builtin:') ? gameId.slice(8) : gameId, MAX_PLACE);
    if (!title || !readBuiltInGameNames().includes(title) || title !== place) {
      throw new Error('That GoodBlox game does not exist.');
    }
    return { title, ownerUid: null, visibility: 'public' };
  }
  if (!firebaseReady) throw new Error('The game library is unavailable.');
  const doc = await firestore.collection('Games').doc(gameId).get();
  if (!doc.exists) throw new Error('That game does not exist.');
  const game = doc.data();
  const title = clean(game.title || '', MAX_PLACE);
  if (!title || title !== place) throw new Error('The game link does not match this game.');
  if ((game.visibility || 'public') === 'private' && (!identity.uid || identity.uid !== game.ownerUid)) {
    throw new Error('This game is private.');
  }
  return { title, ownerUid: game.ownerUid || null, visibility: game.visibility || 'public' };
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

app.post('/api/games', requireUser, upload.single('game'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.file) return res.status(400).json({ error: 'Choose an XML .rbxlx place file.' });
  const title = clean(req.body.title || path.basename(req.file.originalname || 'Untitled place', path.extname(req.file.originalname || '')), 60);
  if (!title) return res.status(400).json({ error: 'Enter a game title.' });
  const original = String(req.file.originalname || 'game.rbxlx').slice(0, 120);
  const ext = path.extname(original).toLowerCase();
  const header = req.file.buffer.subarray(0, 4096).toString('utf8');
  if (!['.rbxlx', '.xml'].includes(ext) || !/<roblox\b/i.test(header)) {
    return res.status(415).json({ error: 'Uploads must be valid XML .rbxlx or .xml place files.' });
  }
  if (req.file.size > 32 * 1024 * 1024) {
    return res.status(413).json({ error: 'Game files must be 32 MB or smaller.' });
  }
  const id = crypto.randomUUID();
  const storagePath = `Games/${req.user.uid}/${id}.rbxlx`;
  try {
    await bucket.file(storagePath).save(req.file.buffer, {
      resumable: false,
      metadata: { contentType: 'application/xml', cacheControl: 'private, no-store' }
    });
    const now = admin.firestore.FieldValue.serverTimestamp();
    await firestore.collection('Games').doc(id).set({
      title,
      description: '',
      ownerUid: req.user.uid,
      ownerName: clean(req.user.name || 'Player', 40),
      visibility: 'public',
      storagePath,
      size: req.file.size,
      playedCount: 0,
      createdAt: now,
      updatedAt: now
    });
    return res.status(201).json({ ok: true, id, title, ownerName: req.user.name, visibility: 'public' });
  } catch (error) {
    await bucket.file(storagePath).delete({ ignoreNotFound: true }).catch(() => {});
    console.error('[games] upload failed:', error.message);
    return res.status(500).json({ error: 'Could not upload this game.' });
  }
});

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


app.get('/api/games/:id/servers', async (req, res) => {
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
      if (room.gameId !== id) continue;
      if (!room.players.has(room.hostId)) continue;
      servers.push({id:room.id, playerCount:room.players.size, maxPlayers:ROOM_CAPACITY,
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
      playedCount:Number(g.playedCount)||0,updatedAt:timestampMillis(g.updatedAt||g.createdAt),
      thumbnailUrl:typeof g.thumbnailUrl==='string'?g.thumbnailUrl:null,visibility:g.visibility||'public'});
  } catch(e) { console.error('[games] detail:',e.message); res.status(500).json({error:'Could not load game.'}); }
});

const reportTimesByUid = new Map();
app.post('/api/games/:id/report', requireUser, async (req, res) => {
  const id = clean(req.params.id, 100);
  const reason = clean(req.body.reason || '', 500);
  if (!reason) return res.status(400).json({ error: 'Please include a short reason for the report.' });
  const now = Date.now();
  const recent = (reportTimesByUid.get(req.user.uid) || []).filter(time => now - time < 15 * 60 * 1000);
  if (recent.length >= 5) return res.status(429).json({ error: 'You have sent too many reports. Try again later.' });
  recent.push(now);
  reportTimesByUid.set(req.user.uid, recent);
  try {
    let title = '';
    if (id.startsWith('builtin:')) {
      title = clean(id.slice(8), 80);
      if (!readBuiltInGameNames().includes(title)) return res.status(404).json({ error: 'Game not found.' });
    } else {
      const game = await firestore.collection('Games').doc(id).get();
      if (!game.exists) return res.status(404).json({ error: 'Game not found.' });
      title = clean(game.data().title || 'Untitled place', 60);
    }
    await firestore.collection('GameReports').add({
      gameId: id,
      gameTitle: title,
      reporterUid: req.user.uid,
      reporterName: clean(req.user.name || 'Player', 40),
      reason,
      status: 'open',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('[games] report failed:', error.message);
    res.status(500).json({ error: 'Could not submit your report.' });
  }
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
    if (id.startsWith('builtin:') || readBuiltInGameNames().includes(id)) {
      const name = clean(id.startsWith('builtin:') ? id.slice(8) : id, 80);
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
      if ((game.visibility || 'public') === 'private') {
        const identity = await verifySession(req);
        if (!identity || identity.uid !== game.ownerUid) return res.status(404).json({ error: 'Game not found.' });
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
    await bucket.file(storagePath).save(req.file.buffer,{resumable:false,metadata:{contentType:types[ext],cacheControl:'public,max-age=300'}});
    const [url]=await bucket.file(storagePath).getSignedUrl({action:'read',expires:Date.now()+10*365*24*60*60*1000});
    await ref.update({thumbnailUrl:url,thumbnailStoragePath:storagePath,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
    res.json({ok:true,thumbnailUrl:url});
  }catch(e){console.error('[games] thumbnail:',e.message);res.status(500).json({error:'Could not update thumbnail.'});}
});

app.put('/api/games/:id/file', requireUser, upload.single('game'), async (req, res) => {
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
    await bucket.file(game.storagePath).save(req.file.buffer, {
      resumable: false,
      metadata: { contentType: 'application/xml', cacheControl: 'private, max-age=0' }
    });
    await ref.update({ size: req.file.size, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ ok: true, id, size: req.file.size });
  } catch (error) {
    console.error('[games] replacement failed:', error.message);
    res.status(500).json({ error: 'Could not replace the game file.' });
  }
});

app.get('/api/games/:id/content', async (req, res) => {
  if (!firebaseReady) return res.status(503).json({ error: 'Game storage is unavailable.' });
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
    const [bytes] = await bucket.file(game.storagePath).download();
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

app.get('/rooms', async (req, res) => {
  const place = clean(req.query.place || '', MAX_PLACE);
  const gameId = clean(req.query.gameId || place, 100);
  try {
    const identity = await socketIdentity(req, 'Guest');
    await validateSocketGame(gameId, place, identity);
    const list = [];
    for (const room of rooms.values()) {
      if (room.place !== place || !room.players.has(room.hostId)) continue;
      if (room.gameId !== gameId) continue;
      list.push({
        id: room.id,
        place: room.place,
        gameId: room.gameId,
        players: room.players.size,
        max: ROOM_CAPACITY,
        hostName: room.players.get(room.hostId).name,
        roster: roster(room)
      });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ v: 1, rooms: list });
  } catch (error) {
    res.status(404).json({ v: 1, rooms: [], error: error.message || 'Game not found.' });
  }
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
  } catch (_) {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/play' || url.searchParams.get('v') !== '1') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => {
    wss.emit('connection', ws, url, req);
  });
});

wss.on('connection', async (ws, url, req) => {
  if (ws._socket && typeof ws._socket.setNoDelay === 'function') {
    ws._socket.setNoDelay(true);
  }
  try {
    const mode = url.searchParams.get('mode');
    if (mode !== 'host' && mode !== 'join') {
      return fail(ws, 'INVALID_MODE', 'Use host or join mode.');
    }
    const identity = await socketIdentity(req, url.searchParams.get('name'));
    const gameId = clean(url.searchParams.get('gameId') || url.searchParams.get('place'), 100);
    const place = clean(url.searchParams.get('place'), MAX_PLACE);
    await validateSocketGame(gameId, place, identity);
    ws.gbIdentity = identity;
    if (mode === 'host') createRoom(ws, url.searchParams);
    else joinRoom(ws, url.searchParams);
    if (!clients.has(ws)) return;
    ws.on('message', raw => handlePacket(ws, raw));
    ws.on('close', () => leave(ws));
    ws.on('error', () => leave(ws));
  } catch (error) {
    fail(ws, 'GAME_ACCESS_DENIED', error.message || 'Could not verify access to this game.');
  }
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
