'use strict';
/*
  People's Toolkit Race Server  v1.0
  ------------------------------------------------------------------------------
  A tiny WebSocket server for the People's Toolkit Online sketch. Everyone who
  joins the same room code races together. Each board only sends its distance
  and speed; the server runs the light tree and works out reaction time,
  elapsed time and the winner.

  Written with AI and inputs by Pappagallo Labo.
  Free for anyone to use, copy, modify and share (MIT licence, see LICENSE).

  Guard rails
    - room codes are 3-8 letters/digits; names are cleaned to letters, digits,
      space, dot, dash, underscore (max 16)
    - limits on rooms, racers and viewers per room, total connections and
      connections per IP
    - viewers (watch page) can look but never start or feed in data
    - messages are tiny (512 bytes max), text only, and rate limited
    - connections that never join are closed; dead connections are swept out
    - only distance and speed are accepted, and impossible jumps are ignored
    - red light: moving while the lights count down knocks you out of the run
    - nothing is stored: rooms live in memory and vanish when empty
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 10000;
const FAST = process.env.RACE_FAST ? Number(process.env.RACE_FAST) : 1;   // tests only: shrinks every timer

const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));   // the watch page

const LIMITS = {
  rooms: 200,            // rooms alive at once
  players: 8,            // racers in one room
  watchers: 30,          // watch-only viewers in one room
  minRoomCode: 3,
  connections: 400,      // sockets alive at once
  perIp: 10,             // sockets from one address
  maxPayload: 512,       // bytes per message
  burst: 60,             // message bucket size
  msgPerSec: 40,         // bucket refill rate (the page sends about 20 a second)
  joinWaitMs: 10000,     // a socket must join a room within this time
  minTarget: 5,
  maxTarget: 200,        // metres
  maxSpeed: 40,          // m/s, anything faster is treated as noise
};
const TIMING = {
  stageMs: 2500,         // "Stage your car"
  amberMs: 600,          // gap between lights
  raceTimeoutMs: 90000,  // race ends after this even if nobody finishes
  finishGraceMs: 20000,  // after the first finisher, others get this long
  jumpStartM: 0.1,       // rolled further than this during the count = red light
  moveM: 0.02,           // distance that counts as "left the line"
  startCooldownMs: 2000,
};

const rooms = new Map();
const perIp = new Map();
let connections = 0;

// ------------------------------------------------------------------ helpers
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round = (x, n) => Math.round(x * 10 ** n) / 10 ** n;
const cleanRoom = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const cleanName = (s) =>
  String(s || '').normalize('NFKC').replace(/[^\p{L}\p{N} _.\-]/gu, '').trim().slice(0, 16);

function wsSend(ws, str) {
  if (ws.readyState !== ws.OPEN) return;
  if (ws.bufferedAmount > 65536) { ws.terminate(); return; }   // stuck client
  ws.send(str);
}
function sendRoom(room, obj) {
  const str = JSON.stringify(obj);
  for (const ws of room.players.keys()) wsSend(ws, str);
  for (const ws of room.watchers) wsSend(ws, str);
}
function fail(ws, msg) {
  wsSend(ws, JSON.stringify({ t: 'err', msg }));
  ws.close(4001, msg.slice(0, 100));
}
function takeToken(ws) {                                       // simple token bucket
  const now = Date.now();
  ws.tokens = Math.min(LIMITS.burst, ws.tokens + ((now - ws.tokenAt) / 1000) * LIMITS.msgPerSec);
  ws.tokenAt = now;
  if (ws.tokens < 1) return false;
  ws.tokens -= 1;
  return true;
}

// -------------------------------------------------------------------- rooms
function newRoom(code) {
  return { code, players: new Map(), watchers: new Set(), phase: 'lobby', step: 0, target: 50, winner: '',
           greenAt: 0, timers: [], dirty: false, lastStart: 0 };
}
function stateMsg(room) {
  const list = racers(room).map((p) => ({
    name: p.name, d: round(p.d, 2), v: round(p.v, 2),
    fin: round(p.fin, 3), rt: round(p.rt, 3), et: round(p.et, 3), foul: p.foul,
  }));
  list.sort((a, b) => (b.fin > 0) - (a.fin > 0) || (a.fin > 0 && b.fin > 0 ? a.fin - b.fin : b.d - a.d));
  return { t: 'state', room: room.code, phase: room.phase, step: room.step, target: room.target,
           winner: room.winner, players: list };
}
function flush(room) { room.dirty = false; sendRoom(room, stateMsg(room)); }
function at(room, ms, fn) { room.timers.push(setTimeout(fn, ms * FAST)); }
function clearTimers(room) { room.timers.forEach(clearTimeout); room.timers = []; }
function racers(room) { return [...room.players.values()].filter((p) => !p.sit); }
function allDone(room) { const r = racers(room); return r.length > 0 && r.every((p) => p.fin > 0 || p.foul); }

function finish(room) {
  if (room.phase !== 'running' && room.phase !== 'count') return;
  clearTimers(room);
  room.phase = 'done';
  room.step = 0;
  flush(room);
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.players.delete(ws);
  room.watchers.delete(ws);
  ws.room = null;
  ws.player = null;
  if (room.players.size === 0 && room.watchers.size === 0) { clearTimers(room); rooms.delete(room.code); return; }
  if ((room.phase === 'running' || room.phase === 'count') && (racers(room).length === 0 || allDone(room))) finish(room);
  else flush(room);
}

// ----------------------------------------------------------------- messages
function join(ws, m) {
  if (ws.room) return;
  const code = cleanRoom(m.room);
  if (code.length < LIMITS.minRoomCode) return fail(ws, 'Room code needs 3 to 8 letters or numbers');
  let room = rooms.get(code);
  if (!room) {
    if (rooms.size >= LIMITS.rooms) return fail(ws, 'The server is full, try again later');
    room = newRoom(code);
    rooms.set(code, room);
  }
  if (m.spec) {                                  // watch only
    if (room.watchers.size >= LIMITS.watchers) return fail(ws, 'Too many viewers in that room');
    room.watchers.add(ws);
    ws.room = room;
    wsSend(ws, JSON.stringify(stateMsg(room)));
    return;
  }
  if (room.players.size >= LIMITS.players) return fail(ws, 'That room is full');
  const taken = new Set([...room.players.values()].map((p) => p.name));
  const base = cleanName(m.name) || 'Racer';
  let name = base;
  for (let i = 2; taken.has(name); i++) name = base.slice(0, 13) + ' ' + i;
  const p = { name, d: 0, v: 0, fin: 0, rt: 0, et: 0, foul: false,
             sit: room.phase === 'count' || room.phase === 'running', lastT: 0 };   // joined mid-race: sit this one out
  room.players.set(ws, p);
  ws.room = room;
  ws.player = p;
  flush(room);
}

function start(ws, m) {
  const room = ws.room;
  if (!room || !ws.player || room.phase === 'count' || room.phase === 'running') return;   // viewers can't start
  const now = Date.now();
  if (now - room.lastStart < TIMING.startCooldownMs * FAST) return;
  room.lastStart = now;
  const target = Math.round(Number(m.target));
  room.target = Number.isFinite(target) ? clamp(target, LIMITS.minTarget, LIMITS.maxTarget) : 50;
  clearTimers(room);
  for (const p of room.players.values()) {
    Object.assign(p, { d: 0, v: 0, fin: 0, rt: 0, et: 0, foul: false, sit: false, lastT: 0 });
  }
  room.phase = 'count';
  room.step = 0;
  room.winner = '';
  room.greenAt = 0;
  sendRoom(room, { t: 'stage' });                 // boards zero their distance now
  flush(room);
  for (let k = 1; k <= 3; k++) {
    at(room, TIMING.stageMs + (k - 1) * TIMING.amberMs, () => { room.step = k; flush(room); });
  }
  at(room, TIMING.stageMs + 3 * TIMING.amberMs, () => {   // green
    room.phase = 'running';
    room.step = 0;
    room.greenAt = Date.now();
    flush(room);
    at(room, TIMING.raceTimeoutMs, () => finish(room));
  });
}

function progress(ws, m) {
  const room = ws.room, p = ws.player;
  if (!room || !p || p.sit) return;
  if (room.phase !== 'count' && room.phase !== 'running') return;
  const d = Number(m.d), v = Number(m.v);
  if (!Number.isFinite(d) || !Number.isFinite(v) || d < 0 || d > 1000) return;

  if (room.phase === 'count') {                   // moving before green = red light
    if (d > TIMING.jumpStartM && !p.foul) { p.foul = true; room.dirty = true; }
    return;
  }
  if (p.foul || p.fin > 0) return;

  const now = Date.now();
  if (p.lastT) {                                  // ignore impossible jumps
    const dt = Math.max((now - p.lastT) / 1000, 0.25);
    if (d - p.d > LIMITS.maxSpeed * dt) return;
  }
  p.lastT = now;
  if (d > p.d) p.d = d;
  p.v = clamp(v, 0, LIMITS.maxSpeed);
  if (!p.rt && p.d > TIMING.moveM) p.rt = (now - room.greenAt) / 1000;
  if (p.d >= room.target) {
    p.d = room.target;
    p.fin = (now - room.greenAt) / 1000;
    p.et = Math.max(0, p.fin - p.rt);
    if (!room.winner) {
      room.winner = p.name;
      at(room, TIMING.finishGraceMs, () => finish(room));
    }
    if (allDone(room)) { finish(room); return; }
  }
  room.dirty = true;
}

function handle(ws, m) {
  if (m.t === 'join') join(ws, m);
  else if (m.t === 'start') start(ws, m);
  else if (m.t === 'p') progress(ws, m);
}

// ------------------------------------------------------------------- server
const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/healthz') { res.writeHead(200); res.end('ok'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page);
});
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: LIMITS.maxPayload });

wss.on('connection', (ws, req) => {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || req.socket.remoteAddress || '?';
  if (connections >= LIMITS.connections || (perIp.get(ip) || 0) >= LIMITS.perIp) {
    ws.close(4001, 'Server busy');
    return;
  }
  connections++;
  perIp.set(ip, (perIp.get(ip) || 0) + 1);
  ws.isAlive = true;
  ws.room = null;
  ws.player = null;
  ws.tokens = LIMITS.burst;
  ws.tokenAt = Date.now();

  const joinTimer = setTimeout(() => { if (!ws.room) ws.close(4002, 'Join timeout'); }, LIMITS.joinWaitMs * FAST);
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data, isBinary) => {
    if (isBinary) { ws.close(4002, 'Text only'); return; }
    if (!takeToken(ws)) { ws.close(4002, 'Too many messages'); return; }
    let m;
    try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (m && typeof m === 'object') handle(ws, m);
  });
  ws.on('close', () => {
    clearTimeout(joinTimer);
    connections--;
    const n = (perIp.get(ip) || 1) - 1;
    if (n > 0) perIp.set(ip, n); else perIp.delete(ip);
    leave(ws);
  });
  ws.on('error', () => {});
});

setInterval(() => {                               // send changes about 10 times a second
  for (const room of rooms.values()) if (room.dirty) flush(room);
}, 100);

setInterval(() => {                               // sweep out dead sockets
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, '0.0.0.0', () => console.log(`People's Toolkit Race server listening on ${PORT}`));
process.on('SIGTERM', () => { wss.close(); server.close(() => process.exit(0)); });
