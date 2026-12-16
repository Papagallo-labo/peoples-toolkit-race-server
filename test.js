'use strict';
// Protocol test: starts the server with shrunken timers and plays a few runs.
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = 10555;
const URL = `ws://127.0.0.1:${PORT}/ws`;
const FAST = 0.1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, label) => { console.log((cond ? 'PASS  ' : 'FAIL  ') + label); if (!cond) failed++; };

function client() {
  const c = { ws: new WebSocket(URL), msgs: [], state: null, closed: null, name: '' };
  c.ws.on('message', (d) => {
    const m = JSON.parse(d); c.msgs.push(m);
    if (m.t === 'state') c.state = m;
    if (m.t === 'hi') c.name = m.name;
  });
  c.ws.on('close', (code) => { c.closed = code; });
  c.send = (o) => c.ws.send(JSON.stringify(o));
  c.open = new Promise((r) => c.ws.on('open', r));
  c.waitPhase = async (ph, ms = 6000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (c.state && c.state.phase === ph) return true; await sleep(10); }
    return false;
  };
  c.me = () => c.state && c.state.players.find((p) => p.name === c.name);
  c.stage = () => c.send({ t: 'p', s: 2, d: 0, v: 0 });
  c.slip = (rt, et, extra) => c.send({ t: 'slip', rt, et, mk: [0.4, 3.1, 0], vf: 9.5, ...extra });
  return c;
}
const ready = async (c) => { await c.open; };

(async () => {
  const srv = spawn('node', ['server.js'], { env: { ...process.env, PORT, RACE_FAST: String(FAST) }, stdio: 'inherit' });
  await sleep(600);

  // ---- joining
  const a = client(), b = client();
  await Promise.all([a.open, b.open]);
  a.send({ t: 'join', room: 'te st1', name: 'Ann' });
  b.send({ t: 'join', room: 'TEST1', name: '<img src=x onerror=alert(1)>' });
  await sleep(250);
  ok(a.state && a.state.players.length === 2, 'two players share room TEST1 (spaces stripped, case ignored)');
  ok(!JSON.stringify(a.state).match(/[<>]/), 'angle brackets stripped from names');
  ok(a.name === 'Ann' && b.name.length > 0, 'each racer is told the name it was given');

  // ---- staging, then a normal heads-up run (a quarter mile at 1/32 scale = 12.57 m)
  a.send({ t: 'start', target: 12.573 });
  ok(await a.waitPhase('stage'), 'staging phase begins when someone presses Start');
  ok(a.state.target === 12.57, 'target keeps two decimals (1/4 mile at 1/32 scale)');
  a.send({ t: 'p', s: 1, d: 0, v: 0 });
  await sleep(100);
  ok(a.me().st === 1, 'pre-stage light (1) is shown');
  a.stage();
  await sleep(450);
  ok(a.state.phase === 'stage' && a.me().st === 2, 'the tree waits until every racer is staged');
  b.stage();
  ok(await a.waitPhase('count'), 'tree starts once everyone is staged');
  ok(await a.waitPhase('running'), 'green light, running phase');
  await sleep(150);
  ok(a.me().stp === 4, 'green is lit for each racer');
  a.slip(0.201, 5.0);
  b.slip(0.152, 5.3);
  await sleep(300);
  const ann = a.state.players.find((p) => p.name === 'Ann');
  ok(ann.rt === 0.201 && ann.et === 5 && ann.mk[0] === 0.4 && ann.mk[1] === 3.1 && ann.vf === 9.5, 'time slip numbers (RT, 60 ft, 1/8, ET, speed) are kept');
  ok(a.state.winner === 'Ann', 'Ann wins (0.201 + 5.0 beats 0.152 + 5.3)');
  ok(a.state.players[0].name === 'Ann', 'leaderboard sorted with the winner first');
  ok(await a.waitPhase('done', 3000), 'run ends when everyone has finished');

  // ---- red light by flag, and by moving before green
  await sleep(300);
  b.send({ t: 'start', target: 6.29 });
  await a.waitPhase('stage');
  a.stage(); b.stage();
  await a.waitPhase('count', 3000);
  b.send({ t: 'p', s: 2, d: 0.08, v: 1 });          // Bob rolls off the line before green
  await sleep(250);
  ok(a.state.players.find((p) => p.name === b.name).foul === true, 'leaving the line before green is a red light');
  await a.waitPhase('running');
  a.slip(0.19, 3.0);
  ok(await a.waitPhase('done', 3000), 'run ends when the other racer has finished and one has fouled');
  ok(a.state.winner === 'Ann', 'the racer who did not foul wins');

  // ---- red light by the board's own flag (negative reaction time)
  await sleep(300);
  a.send({ t: 'start', target: 0.57 });
  await a.waitPhase('stage');
  a.stage(); b.stage();
  await a.waitPhase('running', 3000);
  ok(a.state.target === 0.57, '60 ft (0.57 m) is an accepted distance');
  b.slip(-0.04, 0.9);
  await sleep(150);
  ok(a.state.players.find((p) => p.name === b.name).foul === true, 'a negative reaction time is a red light');
  a.slip(0.2, 0.95);
  ok(await a.waitPhase('done', 3000), 'the 60 ft run ends');
  ok(a.state.winner === 'Ann', 'red light loses the 60 ft run');

  // ---- impossible numbers ignored
  await sleep(300);
  a.send({ t: 'start', target: 12.57 });
  await a.waitPhase('stage');
  a.stage(); b.stage();
  await a.waitPhase('running', 3000);
  a.slip(0.2, 0.1);                                  // 12.57 m in 0.1 s is impossible
  await sleep(150);
  ok(a.me().fin === 0, 'an impossible elapsed time is ignored');
  a.send({ t: 'p', d: 'abc', v: {} }); a.send({ t: 'p', d: -4, v: 1 });
  await sleep(100);
  ok(a.ws.readyState === WebSocket.OPEN, 'garbage numbers are ignored without crashing');
  a.slip(0.2, 5.0); b.slip(0.2, 5.1);
  await a.waitPhase('done', 3000);

  // ---- dial your own (bracket): slower dial leaves first, breakout loses
  await sleep(300);
  a.send({ t: 'dial', v: 5.0 });
  b.send({ t: 'start', target: 12.57, dial: 1 });
  await sleep(250);
  ok(a.state.phase !== 'stage' && b.msgs.some((m) => m.t === 'note'), 'dial your own is refused until every racer has a dial-in');
  b.send({ t: 'dial', v: 4.5 });
  await sleep(2200 * FAST + 100);
  b.send({ t: 'start', target: 12.57, dial: 1, tree: 'pro' });
  await a.waitPhase('stage');
  ok(a.state.mode === 'dial' && a.state.tree === 'pro', 'room is in dial mode with the pro tree');
  a.stage(); b.stage();
  await a.waitPhase('count', 3000);
  const t0 = Date.now();
  await a.waitPhase('running', 3000);
  ok(a.me().stp === 4 || (await sleep(60), a.me().stp === 4), 'the slower dial gets green first');
  const bobNow = a.state.players.find((p) => p.name === b.name);
  ok(bobNow.stp < 4, 'the quicker dial is still waiting (handicap start)');
  a.slip(0.2, 4.9);                                  // 4.9 s on a 5.0 dial: breakout
  b.slip(0.2, 4.6);                                  // 4.6 s on a 4.5 dial: clean
  await a.waitPhase('done', 3000);
  ok(a.state.players.find((p) => p.name === 'Ann').bo === true, 'running quicker than your dial is a breakout');
  ok(a.state.winner === b.name, 'clean run beats a breakout even when the breakout crossed first');

  // ---- a racer who never stages sits out; a viewer cannot start; late joiner sits out
  await sleep(300);
  const w = client(); await w.open;
  w.send({ t: 'join', room: 'TEST1', name: 'viewer', spec: true });
  await sleep(150);
  ok(w.state && w.state.room === 'TEST1' && w.state.players.length === 2, 'a viewer sees the room without being listed as a racer');
  w.send({ t: 'start', target: 10 });
  await sleep(250);
  ok(a.state.phase === 'done' || a.state.phase === 'lobby', 'a viewer cannot start a run');
  a.send({ t: 'start', target: 12.57 });
  await a.waitPhase('stage');
  a.stage();                                         // Bob never stages
  const late = client(); await late.open;
  late.send({ t: 'join', room: 'TEST1', name: 'Late' });
  await sleep(150);
  ok(a.state.players.some((p) => p.name === 'Late'), 'someone who joins during staging can still stage');
  late.stage();
  ok(await a.waitPhase('running', 9000), 'the tree starts when staging times out (the unstaged racer sits out)');
  ok(!a.state.players.some((p) => p.name === b.name), 'a racer who never staged is out of that run');
  const late2 = client(); await late2.open;
  late2.send({ t: 'join', room: 'TEST1', name: 'Later' });
  await sleep(150);
  ok(!a.state.players.some((p) => p.name === 'Later'), 'someone who joins mid-run sits this one out');
  late2.slip(0.2, 5.0);
  a.slip(0.2, 5.0); late.slip(0.2, 5.2);
  ok(await a.waitPhase('done', 3000), 'run with sit-outs still ends normally');
  w.ws.close(); late.ws.close(); late2.ws.close();

  // ---- guard rails
  await sleep(300);
  const bad = client(); await bad.open;
  bad.send({ t: 'join', room: 'a!', name: 'X' });
  await sleep(200);
  ok(bad.closed === 4001 && bad.msgs.some((m) => m.t === 'err'), 'room code shorter than 3 characters is rejected with an error');

  const spam = client(); await spam.open;
  spam.send({ t: 'join', room: 'SPAM', name: 'Spam' });
  for (let i = 0; i < 300; i++) spam.send({ t: 'p', d: 0, v: 0 });
  await sleep(300);
  ok(spam.closed === 4002, 'message flood is cut off');

  const big = client(); await big.open;
  big.ws.send('x'.repeat(2000));
  await sleep(200);
  ok(big.closed !== null, 'oversized message closes the socket');

  const full = [];
  for (let i = 0; i < 9; i++) { const c = client(); await c.open; c.send({ t: 'join', room: 'FULL', name: 'P' + i }); full.push(c); await sleep(30); }
  await sleep(200);
  ok(full[8].closed === 4001, 'ninth player in a room is turned away');
  const names = new Set(full.slice(0, 8).map((c) => c.state && c.state.players.map((p) => p.name)).flat());
  ok(names.size === 8, 'eight distinct names in the full room');
  full.forEach((c) => c.ws.close());

  await sleep(600);
  const ghost = client(); await ghost.open;
  await sleep(1400);
  ok(ghost.closed === 4002, 'a socket that never joins is closed');

  const http = require('http');
  const get = (p) => new Promise((r) => http.get({ port: PORT, path: p }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => r({ code: res.statusCode, body: d })); }));
  const home = await get('/'), health = await get('/health');
  ok(home.code === 200 && home.body.includes("People's Toolkit Online Race"), 'watch page is served');
  ok(health.code === 200 && health.body === 'ok', '/health answers ok');

  [a, b, bad, spam, big, ghost].forEach((c) => c.ws.close());
  srv.kill('SIGTERM');
  await sleep(200);
  console.log(failed ? `\n${failed} test(s) FAILED` : '\nAll tests passed');
  process.exit(failed ? 1 : 0);
})();
