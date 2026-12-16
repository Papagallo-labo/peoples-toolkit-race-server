'use strict';
/*
  People's Toolkit Race Server  v2.0
  ------------------------------------------------------------------------------
  A tiny WebSocket server for the People's Toolkit Online sketch. Everyone who
  joins the same room code races together. The server runs the staging, the
  "Christmas tree" light sequence, the dial-your-own handicap and the winner.
  Each board times its own run (reaction time, 60 ft, 1/8, 1/4 and elapsed time)
  from its own sensor pulses and sends the time slip when it finishes.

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
    - times that are impossible (faster than 40 m/s, absurd reaction times) are
      ignored; a racer who is not staged in time sits that run out
    - red light: leaving the stage line before your own green knocks you out
    - nothing is stored: rooms live in memory and vanish when empty
    - times come from each racer's own board, so this is for fun: anyone who
      edits their sketch could send any time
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
  minTarget: 0.5,        // metres (60 ft at 1/32 scale is 0.57 m)
  maxTarget: 200,        // metres
  maxSpeed: 40,          // m/s, anything faster is treated as noise
  minDial: 0.3,          // seconds
  maxDial: 120,          // seconds
  maxEt: 600,            // seconds
};
const TIMING = {
  stageHoldMs: 1000,     // everyone staged -> tree starts after this
  stageTimeoutMs: 60000, // racers not staged after this sit the run out
  amberMs: 500,          // sportsman tree: gap between ambers (and last amber to green)
  proGreenMs: 400,       // pro tree: all ambers together, then green
  raceTimeoutMs: 90000,  // run ends after this even if nobody finishes
  finishGraceMs: 20000,  // after the first finisher, others get this long
  startCooldownMs: 2000,
};
const DEFAULT_TARGET = 12.57;      // 1/4 mile at 1/32 scale, in metres

const rooms = new Map();
const perIp = new Map();
let connections = 0;

// ------------------------------------------------------------------ helpers
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round = (x, n) => Math.round(x * 10 ** n) / 10 ** n;
const cleanRoom = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const cleanName = (s) =>
  String(s || '').normalize('NFKC').replace(/[^\p{L}\p{N} _.\-]/gu, '').trim().slice(0, 16);
const cleanDial = (x) => {
  const v = Number(x);
  return Number.isFinite(v) && v >= LIMITS.minDial ? round(Math.min(v, LIMITS.maxDial), 3) : 0;
};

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
function note(ws, msg) { wsSend(ws, JSON.stringify({ t: 'note', msg })); }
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
  return { code, players: new Map(), watchers: new Set(), phase: 'lobby', target: DEFAULT_TARGET, mode: 'heads',
           tree: 'sport', winner: '', timers: [], dirty: false, lastStart: 0, holdSet: false, graceSet: false };
}
function racers(room) { return [...room.players.values()].filter((p) => !p.sit); }
function fresh(p) {
  Object.assign(p, { st: 0, stp: 0, d: 0, v: 0, fin: 0, rt: 0, et: 0, mk: [0, 0, 0], vf: 0, foul: false, bo: false,
                     sit: false, dly: 0, greenAt: 0, lastT: 0 });
}
function stateMsg(room) {
  const list = racers(room).map((p) => ({
    name: p.name, st: p.st, stp: p.stp, d: round(p.d, 2), v: round(p.v, 2),
    fin: round(p.fin, 3), rt: round(p.rt, 3), et: round(p.et, 3), mk: p.mk, vf: round(p.vf, 2),
    foul: p.foul, bo: p.bo, dial: p.dial,
  }));
  const rank = (p) => (p.name === room.winner ? 0 : p.fin > 0 && !p.foul ? 1 : p.fin > 0 ? 2 : 3);
  list.sort((a, b) => rank(a) - rank(b) || (a.fin > 0 && b.fin > 0 ? a.fin - b.fin : b.d - a.d));
  return { t: 'state', room: room.code, phase: room.phase, target: room.target, mode: room.mode, tree: room.tree,
           winner: room.winner, players: list };
}
function flush(room) { room.dirty = false; sendRoom(room, stateMsg(room)); }
function at(room, ms, fn) { room.timers.push(setTimeout(fn, ms * FAST)); }
function clearTimers(room) { room.timers.forEach(clearTimeout); room.timers = []; }
function allDone(room) { const r = racers(room); return r.length > 0 && r.every((p) => p.fin > 0 || p.foul); }

// Who won? Heads-up: first across the line. Dial-your-own (bracket): first across
// the line without running quicker than your dial; if everyone broke out, the one
// who broke out by the least wins. Red light always loses.
function decide(room) {
  const done = racers(room).filter((p) => p.fin > 0 && !p.foul);
  if (!done.length) return '';
  const first = (list) => list.reduce((a, b) => (b.fin < a.fin ? b : a));
  if (room.mode === 'dial') {
    const clean = done.filter((p) => !p.bo);
    if (clean.length) return first(clean).name;
    return done.reduce((a, b) => (b.dial - b.et < a.dial - a.et ? b : a)).name;
  }
  return first(done).name;
}

function finish(room) {
  if (room.phase !== 'running' && room.phase !== 'count') return;
  clearTimers(room);
  room.winner = decide(room);
  room.phase = 'done';
  flush(room);
}

function toLobby(room, why) {
  clearTimers(room);
  room.phase = 'lobby';
  room.holdSet = false;
  for (const p of room.players.values()) { p.st = 0; p.stp = 0; }
  flush(room);
  if (why) sendRoom(room, { t: 'note', msg: why });
}

function checkStaged(room) {
  if (room.phase !== 'stage' || room.holdSet) return;
  const r = racers(room);
  if (r.length > 0 && r.every((p) => p.st >= 2)) {
    room.holdSet = true;
    at(room, TIMING.stageHoldMs, () => beginTree(room));
  }
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.players.delete(ws);
  room.watchers.delete(ws);
  ws.room = null;
  ws.player = null;
  if (room.players.size === 0 && room.watchers.size === 0) { clearTimers(room); rooms.delete(room.code); return; }
  if (room.phase === 'stage') {
    if (racers(room).length === 0) toLobby(room, 'Everyone left the staging lanes');
    else { checkStaged(room); flush(room); }
  } else if ((room.phase === 'running' || room.phase === 'count') && (racers(room).length === 0 || allDone(room))) finish(room);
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
  const p = { name, dial: cleanDial(m.dial) };
  fresh(p);
  p.sit = room.phase === 'count' || room.phase === 'running';   // joined mid-run: sit this one out
  room.players.set(ws, p);
  ws.room = room;
  ws.player = p;
  wsSend(ws, JSON.stringify({ t: 'hi', name }));
  flush(room);
}

function start(ws, m) {
  const room = ws.room;
  if (!room || !ws.player) return;                                     // viewers can't start
  if (room.phase === 'stage' || room.phase === 'count' || room.phase === 'running') return;
  const now = Date.now();
  if (now - room.lastStart < TIMING.startCooldownMs * FAST) return;
  const mode = m.dial ? 'dial' : 'heads';
  if (mode === 'dial' && [...room.players.values()].some((p) => !p.dial)) {
    return note(ws, 'Dial your own needs a dial-in time from every racer');
  }
  room.lastStart = now;
  const target = Number(m.target);
  room.target = Number.isFinite(target) ? clamp(round(target, 2), LIMITS.minTarget, LIMITS.maxTarget) : DEFAULT_TARGET;
  room.mode = mode;
  room.tree = m.tree === 'pro' ? 'pro' : 'sport';
  clearTimers(room);
  for (const p of room.players.values()) fresh(p);
  room.phase = 'stage';
  room.winner = '';
  room.holdSet = false;
  room.graceSet = false;
  flush(room);
  at(room, TIMING.stageTimeoutMs, () => beginTree(room));      // anyone not staged by now sits out
}

function beginTree(room) {
  if (room.phase !== 'stage') return;
  const ready = racers(room).filter((p) => p.st >= 2);
  for (const p of racers(room)) if (p.st < 2) p.sit = true;     // not staged: sits this run out
  if (!ready.length) return toLobby(room, 'Nobody staged, run cancelled');
  clearTimers(room);
  room.phase = 'count';
  room.holdSet = false;
  const pro = room.tree === 'pro';
  const greenOff = pro ? TIMING.proGreenMs : 3 * TIMING.amberMs;
  const dialMax = room.mode === 'dial' ? Math.max(...ready.map((p) => p.dial)) : 0;
  let lastBase = 0;
  for (const p of ready) {
    p.dly = room.mode === 'dial' ? round(dialMax - p.dial, 3) : 0;   // slower dial leaves first
    const base = p.dly * 1000;
    lastBase = Math.max(lastBase, base);
    p.stp = 0;
    p.greenAt = Date.now() + (base + greenOff) * FAST;
    if (pro) {
      at(room, base, () => { p.stp = 3; flush(room); });   // lights go out at once, not on the 10 Hz timer
    } else {
      for (let k = 1; k <= 3; k++) at(room, base + (k - 1) * TIMING.amberMs, () => { p.stp = k; flush(room); });
    }
    at(room, base + greenOff, () => {
      p.stp = 4;
      if (room.phase === 'count') room.phase = 'running';
      flush(room);
    });
  }
  at(room, lastBase + greenOff + TIMING.raceTimeoutMs, () => finish(room));
  flush(room);
}

function progress(ws, m) {
  const room = ws.room, p = ws.player;
  if (!room || !p || p.sit) return;
  if (room.phase !== 'stage' && room.phase !== 'count' && room.phase !== 'running') return;
  const d = Number(m.d), v = Number(m.v), s = Math.round(Number(m.s));
  if (!Number.isFinite(d) || !Number.isFinite(v) || d < 0 || d > 1000) return;

  if (room.phase === 'stage') {                    // staging: 0 = none, 1 = pre-stage, 2 = staged
    const st = Number.isFinite(s) ? clamp(s, 0, 2) : 0;
    if (st !== p.st) { p.st = st; room.dirty = true; checkStaged(room); }
    return;
  }
  const now = Date.now();
  if (p.fin > 0) return;
  if (!p.foul && (m.f === 1 || (now < p.greenAt && d > 0))) { p.foul = true; room.dirty = true; }   // left before green
  if (p.lastT) {                                   // ignore impossible jumps
    const dt = Math.max((now - p.lastT) / 1000, 0.25);
    if (d - p.d > LIMITS.maxSpeed * dt) return;
  }
  p.lastT = now;
  if (d > p.d) p.d = Math.min(d, room.target);
  p.v = clamp(v, 0, LIMITS.maxSpeed);
  room.dirty = true;
}

// A board sends its time slip once, when it reaches the end of the run.
function slip(ws, m) {
  const room = ws.room, p = ws.player;
  if (!room || !p || p.sit || p.fin > 0) return;
  if (room.phase !== 'running' && room.phase !== 'count') return;
  const rt = Number(m.rt), et = Number(m.et), vf = Number(m.vf);
  if (!Number.isFinite(rt) || !Number.isFinite(et) || rt < -5 || rt > 10) return;
  if (et < room.target / LIMITS.maxSpeed || et > LIMITS.maxEt) return;           // impossible time
  const mk = [0, 0, 0];
  if (Array.isArray(m.mk)) {
    for (let i = 0; i < 3; i++) {
      const x = Number(m.mk[i]);
      mk[i] = Number.isFinite(x) && x > 0 && x <= et ? round(x, 3) : 0;
    }
  }
  p.rt = round(rt, 3);
  p.et = round(et, 3);
  p.mk = mk;
  p.vf = Number.isFinite(vf) ? clamp(vf, 0, LIMITS.maxSpeed) : 0;
  p.d = room.target;
  if (rt < 0 || m.f === 1) p.foul = true;
  p.fin = round(p.dly + Math.max(rt, 0) + et, 3);
  p.bo = room.mode === 'dial' && p.dial > 0 && p.et < p.dial;                   // quicker than the dial = breakout
  if (room.mode === 'heads' && !room.winner && !p.foul) room.winner = p.name;
  if (!room.graceSet) { room.graceSet = true; at(room, TIMING.finishGraceMs, () => finish(room)); }
  if (allDone(room)) { finish(room); return; }
  room.dirty = true;
}

function handle(ws, m) {
  if (m.t === 'join') join(ws, m);
  else if (m.t === 'start') start(ws, m);
  else if (m.t === 'p') progress(ws, m);
  else if (m.t === 'slip') slip(ws, m);
  else if (m.t === 'dial' && ws.player) { ws.player.dial = cleanDial(m.v); if (ws.room) ws.room.dirty = true; }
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
