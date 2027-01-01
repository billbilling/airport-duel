/* 联机层 Rating 集成测试（需要服务器已启动）
 * 覆盖：同池快速匹配结算、异池不配对、退赛不计分、私人房不计分
 * 运行：node tools/test-ws-rating.js
 */
'use strict';
const WebSocket = require('ws');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// 独立端口 + 独立数据文件，避免污染开发/线上数据
const PORT = 3107;
const TMP = '/tmp/airport-duel-test-ws-' + Date.now() + '.json';
const URL = 'ws://127.0.0.1:' + PORT + '/ws';
const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: Object.assign({}, process.env, { PORT: String(PORT), RATINGS_FILE: TMP }),
  stdio: ['ignore', 'pipe', 'pipe']
});
let serverUp = false;
server.stdout.on('data', function (d) { if (String(d).indexOf('running') >= 0) serverUp = true; });
server.stderr.on('data', function (d) { process.stderr.write('[server] ' + d); });
process.on('exit', function () {
  try { server.kill(); } catch (e) {}
  try { fs.unlinkSync(TMP); fs.unlinkSync(TMP + '.tmp'); } catch (e) {}
});
let pass = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); process.exitCode = 1; }
}
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

function connect(pid, name, inputMode) {
  return new Promise(function (resolve) {
    const ws = new WebSocket(URL);
    const st = { ws: ws, pid: pid, name: name, inputMode: inputMode, events: [], room: null, end: null, start: null, q: null };
    ws.on('open', function () {
      ws.send(JSON.stringify({ t: 'hello', pid: pid, name: name, avatar: '✈️' }));
      resolve(st);
    });
    ws.on('message', function (raw) {
      const m = JSON.parse(raw);
      st.events.push(m.t);
      if (m.t === 'room') st.room = m;
      if (m.t === 'match_start') st.start = m;
      if (m.t === 'match_end') st.end = m;
      if (m.t === 'question') {
        st.q = m;
        if (!st.autoPlay) return;
        const right = m.options[0] && m.options[0].code === st.answerCode ? st.answerCode : st.answerCode;
        const choice = st.alwaysRight ? right : (m.options.find(function (o) { return o.code !== right; }) || {}).code;
        ws.send(JSON.stringify({ t: 'answer', index: m.index, choice: choice, elapsedMs: st.latency || 500 }));
      }
    });
    ws.on('error', function () {});
  });
}
function quick(st) { st.ws.send(JSON.stringify({ t: 'quick', tierMax: 2, inputMode: st.inputMode })); }

(async function () {
  for (let i = 0; i < 100 && !serverUp; i++) await sleep(100);
  if (!serverUp) { console.log('✗ 测试服务器未启动'); process.exit(1); }
  console.log('\n[A] 同一 Rating 池（四选一）快速匹配 → 双方按 Glicko-2 结算');
  const a = await connect('u_wsA_' + Date.now(), '集成甲', 'choice');
  const b = await connect('u_wsB_' + Date.now(), '集成乙', 'choice');
  // 需要知道正确答案：服务端发 question 时 code 就是答案
  [a, b].forEach(function (p) { p.autoPlay = false; });
  a.ws.send(JSON.stringify({ t: 'quick', tierMax: 2, inputMode: 'choice' }));
  await sleep(120);
  b.ws.send(JSON.stringify({ t: 'quick', tierMax: 2, inputMode: 'choice' }));
  for (let i = 0; i < 40 && !(a.start && b.start); i++) await sleep(100);
  ok('成功配对', !!(a.start && b.start));
  ok('match_start 标注了池与计分状态', a.start.inputMode === 'choice' && a.start.rated === true, a.start);

  // 逐题作答：A 全对且快，B 全错
  for (let r = 0; r < 10; r++) {
    for (let i = 0; i < 60 && (!a.q || a.q.index !== r); i++) await sleep(60);
    const q = a.q;
    if (!q) break;
    const answer = q.code;
    const wrong = (q.options.find(function (o) { return o.code !== answer; }) || {}).code;
    await sleep(900);   // 正常人类节奏（服务端计时的反作弊阈值是 450ms）
    a.ws.send(JSON.stringify({ t: 'answer', index: r, choice: answer }));
    b.ws.send(JSON.stringify({ t: 'answer', index: r, choice: wrong }));
    await sleep(1100);
  }
  for (let i = 0; i < 120 && !(a.end && b.end); i++) await sleep(100);
  ok('双方都收到 match_end', !!(a.end && b.end));
  const ra = a.end.ratings[a.pid], rb = b.end.ratings[b.pid];
  ok('胜者 Rating 上涨', ra && ra.delta > 0, ra);
  ok('负者 Rating 下降', rb && rb.delta < 0, rb);
  ok('双方 Rating 变化量级对称（同一对局）', ra && rb && Math.abs(Math.abs(ra.delta) - Math.abs(rb.delta)) < 12,
    ra && rb && [ra.delta, rb.delta]);
  ok('结算标记 rated=true', a.end.rated === true);
  ok('RD 已写入结果', ra && ra.rd > 0 && ra.rd < 350, ra);
  ok('对方 Rating 也可见', !!a.end.ratings[b.pid], Object.keys(a.end.ratings));

  console.log('\n[B] 不同池不互相配对');
  const c = await connect('u_wsC_' + Date.now(), '集成丙', 'choice');
  const d = await connect('u_wsD_' + Date.now(), '集成丁', 'type');
  c.ws.send(JSON.stringify({ t: 'quick', tierMax: 1, inputMode: 'choice' }));
  await sleep(150);
  d.ws.send(JSON.stringify({ t: 'quick', tierMax: 1, inputMode: 'type' }));
  await sleep(1200);
  ok('四选一玩家仍在排队', !c.start && !d.start && c.events.indexOf('queue') >= 0 && d.events.indexOf('queue') >= 0);
  c.ws.close(); d.ws.close();

  console.log('\n[C] 私人房（房间码）默认不计 Rating');
  const e = await connect('u_wsE_' + Date.now(), '集成戊', 'choice');
  const f = await connect('u_wsF_' + Date.now(), '集成己', 'choice');
  e.ws.send(JSON.stringify({ t: 'create', tierMax: 2, inputMode: 'choice' }));
  for (let i = 0; i < 30 && !e.room; i++) await sleep(80);
  ok('创建房间成功', !!e.room, e.room && e.room.code);
  f.ws.send(JSON.stringify({ t: 'join', code: e.room.code }));
  for (let i = 0; i < 60 && !(e.start && f.start); i++) await sleep(100);
  ok('房间对局 rated=false', e.start && e.start.rated === false, e.start && e.start.rated);
  for (let r = 0; r < 10; r++) {
    for (let i = 0; i < 60 && (!e.q || e.q.index !== r); i++) await sleep(60);
    if (!e.q) break;
    await sleep(900);
    e.ws.send(JSON.stringify({ t: 'answer', index: r, choice: e.q.code }));
    f.ws.send(JSON.stringify({ t: 'answer', index: r, choice: e.q.code }));
    await sleep(1000);
  }
  for (let i = 0; i < 120 && !(e.end && f.end); i++) await sleep(100);
  ok('房间对局结束但无 Rating 变化', e.end && Object.keys(e.end.ratings).length === 0 && e.end.rated === false,
    e.end && { rated: e.end.rated, ratings: e.end.ratings });

  console.log('\n[D] 中途离场不计 Rating');
  const g = await connect('u_wsG_' + Date.now(), '集成庚', 'choice');
  const h = await connect('u_wsH_' + Date.now(), '集成辛', 'choice');
  g.ws.send(JSON.stringify({ t: 'quick', tierMax: 3, inputMode: 'choice' }));
  await sleep(120);
  h.ws.send(JSON.stringify({ t: 'quick', tierMax: 3, inputMode: 'choice' }));
  for (let i = 0; i < 60 && !(g.start && h.start); i++) await sleep(100);
  await sleep(1800);
  h.ws.close();       // H 退赛
  for (let i = 0; i < 80 && !g.end; i++) await sleep(100);
  ok('留场玩家收到结果', !!g.end);
  ok('退赛对局 rated=false 且无 Rating 变化', g.end && g.end.rated === false && Object.keys(g.end.ratings).length === 0,
    g.end && { rated: g.end.rated, forfeit: g.end.forfeit, ratings: g.end.ratings });
  ok('留场玩家判胜', g.end && g.end.youWon === true);
  g.ws.close();

  console.log('\n' + (process.exitCode ? '✗ 有用例失败' : '✓ 全部 ' + pass + ' 项通过') + '\n');
  await sleep(300);
  server.kill();
  process.exit(process.exitCode || 0);
})();
