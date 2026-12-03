'use strict';

/*
 * Goodblox Render server: static web hosting + multiplayer relay.
 *
 * Install: npm install
 * Start:   npm start
 *
 * HTTP:
 *   GET /health
 *   GET /rooms?place=TabulaRasa
 *
 * WebSocket:
 *   /play       (current Goodblox client URL)
 *   /multiplayer (legacy compatibility)
 *
 * This relay supports the JSON message family used by the companion relay:
 * join, move, chat, leave. If your current multiplayer.js uses a different
 * packet schema, its client packet handlers must be matched before live play
 * replication will work.
 */

const express = require('express');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 3000;
const WEB_DIR = path.join(__dirname, 'web');

const ROOM_CAPACITY = 90;
const MAX_NAME = 24;
const MAX_PLACE = 80;
const MAX_CHAT = 240;
const MAX_PAYLOAD = 16 * 1024;
const MOVE_INTERVAL_MS = 33;

const rooms = new Map();       // roomId -> room
const clients = new Map();     // ws -> client
let nextRoomNumber = 1;

function clean(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function safeState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { x, y, z } = input;
  if (![x, y, z].every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6)) return null;
  const state = { x, y, z };
  for (const key of ['yaw', 'pitch', 'health']) {
    const v = input[key];
    if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6) state[key] = v;
  }
  if (typeof input.animation === 'string') state.animation = clean(input.animation, 20);
  return state;
}

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function broadcast(room, data, exceptId) {
  const payload = JSON.stringify(data);
  for (const player of room.players.values()) {
    if (player.id !== exceptId && player.ws.readyState === WebSocket.OPEN) {
      player.ws.send(payload);
    }
  }
}

function allocateRoom(place) {
  // Reuse a non-full room for this place; otherwise create a new room.
  let room = null;
  for (const candidate of rooms.values()) {
    if (candidate.place === place && candidate.players.size < ROOM_CAPACITY) {
      if (!room || candidate.players.size < room.players.size) room = candidate;
    }
  }
  if (room) return room;

  const id = String(nextRoomNumber++).padStart(4, '0');
  room = { id, place, players: new Map(), createdAt: Date.now() };
  rooms.set(id, room);
  return room;
}

function leave(ws) {
  const client = clients.get(ws);
  if (!client) return;
  clients.delete(ws);
  const { room, id } = client;
  room.players.delete(id);
  broadcast(room, { type: 'player_left', playerId: id });
  if (room.players.size === 0) rooms.delete(room.id);
}

function join(ws, msg) {
  if (clients.has(ws)) return;
  const place = clean(msg.place || msg.placeName, MAX_PLACE);
  if (!place) {
    send(ws, { type: 'error', code: 'INVALID_PLACE', message: 'A place name is required.' });
    return;
  }

  let room = null;
  const requestedRoom = clean(msg.roomId || msg.room || '', 32);
  if (requestedRoom) {
    const candidate = rooms.get(requestedRoom);
    if (candidate && candidate.place === place && candidate.players.size < ROOM_CAPACITY) room = candidate;
  }
  if (!room) room = allocateRoom(place);

  const id = crypto.randomUUID();
  const player = {
    id,
    name: clean(msg.name || msg.playerName || 'Player', MAX_NAME) || 'Player',
    ws,
    state: { x: 0, y: 10, z: 0, yaw: 0, pitch: 0 },
    lastMoveAt: 0
  };

  const existing = Array.from(room.players.values(), p => ({
    id: p.id, name: p.name, state: p.state
  }));

  room.players.set(id, player);
  clients.set(ws, { id, room });

  const welcome = {
    type: 'welcome',
    playerId: id,
    roomId: room.id,
    place: room.place,
    capacity: ROOM_CAPACITY,
    playerCount: room.players.size,
    players: existing
  };
  send(ws, welcome);
  // Alias fields help clients that refer to a session object.
  send(ws, {
    type: 'session',
    session: { roomId: room.id, place: room.place, playerId: id, capacity: ROOM_CAPACITY },
    roomId: room.id,
    playerId: id
  });
  broadcast(room, {
    type: 'player_joined',
    player: { id, name: player.name, state: player.state }
  }, id);
}

function handlePacket(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    send(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON packet.' });
    return;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

  const type = String(msg.type || msg.action || '').toLowerCase();
  if (type === 'join' || type === 'host' || type === 'create' || type === 'connect') {
    join(ws, msg);
    return;
  }

  const client = clients.get(ws);
  if (!client) {
    send(ws, { type: 'error', code: 'NOT_JOINED', message: 'Join a room first.' });
    return;
  }
  const { room, id } = client;
  const player = room.players.get(id);
  if (!player) return;

  if (type === 'move' || type === 'state' || type === 'snapshot') {
    const state = safeState(msg.state || msg);
    if (!state) return;
    const now = Date.now();
    if (now - player.lastMoveAt < MOVE_INTERVAL_MS) return;
    player.lastMoveAt = now;
    player.state = state;
    broadcast(room, { type: 'player_moved', playerId: id, state }, id);
    return;
  }

  if (type === 'chat') {
    const text = clean(msg.text || msg.message || '', MAX_CHAT);
    if (!text) return;
    broadcast(room, {
      type: 'chat',
      playerId: id,
      name: player.name,
      text,
      at: Date.now()
    });
    return;
  }

  if (type === 'leave' || type === 'disconnect') {
    leave(ws);
    send(ws, { type: 'left' });
  }
}

app.disable('x-powered-by');
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'goodblox-multiplayer', rooms: rooms.size, players: clients.size });
});

app.get('/rooms', (req, res) => {
  const place = clean(req.query.place || '', MAX_PLACE);
  const list = Array.from(rooms.values())
    .filter(room => !place || room.place.toLowerCase() === place.toLowerCase())
    .map(room => ({
      id: room.id,
      roomId: room.id,
      place: room.place,
      players: room.players.size,
      playerCount: room.players.size,
      capacity: ROOM_CAPACITY,
      createdAt: room.createdAt
    }));
  res.set('Cache-Control', 'no-store');
  res.json({ rooms: list, servers: list });
});

// Serve the existing client from /web while keeping the root health endpoint.
app.use('/web', express.static(WEB_DIR, {
  index: ['index.html'],
  fallthrough: true,
  etag: true,
  maxAge: '1h'
}));
app.get('/', (_req, res) => {
  res.redirect('/web/');
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_PAYLOAD,
  perMessageDeflate: false
});

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname !== '/play' && pathname !== '/multiplayer') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => handlePacket(ws, raw));
  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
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

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Goodblox server listening on ${PORT}`);
  console.log(`Static client: ${WEB_DIR}`);
  console.log('Multiplayer endpoints: GET /rooms, WS /play');
});

function shutdown() {
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
