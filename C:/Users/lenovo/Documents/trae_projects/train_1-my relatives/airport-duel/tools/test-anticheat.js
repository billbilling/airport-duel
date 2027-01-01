/* 反作弊回归测试（脚本会自启隔离服务器，不影响开发数据）
 * 覆盖：
 *   1. “自己报分”的接口已下线（/api/score、/api/ai-result 一律 404）
 *   2. AI 对局由服务端出题、计时、判分；客户端伪造 elapsedMs 无效
 *   3. 伪造选项 / 错题号 / 重复提交 一律不被采信
 *   4. 脚本式“超人类”连答 → 本局标记 suspicious_timing，不计 Rating
 *   5. 正常节奏的人机对局 → 服务端判分并结算 Rating
 *   6. 联机 PK 同样忽略客户端上报用时
 * 运行：node tools/test-anticheat.js
 */
'use strict';
const WebSocket = require('ws');
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = 3109;
const TMP = '/tmp/airport-duel-test-cheat-' + Date.now() + '.json';
const BASE = 'http://127.0.0.1:' + PORT;
const URL = 'ws://127.0.0.1:' + PORT + '/ws';

const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: Object.assign({}, process.env, { PORT: String(PORT), RATINGS_FILE: TMP }),
  stdio: ['ignore', 'pipe', 'pipe']
});
let serverUp = false;
server.stdout.on('data', function (d) { if (String(d).indexOf('running') >= 0) serverUp = true; });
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

function post(p) {
  return new Promise(function (resolve) {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' } }, function (res) {
      res.resume();
      res.on('end', function () { resolve(res.statusCode); });
    });
    req.on('error', function () { resolve(0); });
    req.end(JSON.stringify({ name: 'hacker', score: 9999, correct: 10, total: 10, avgMs: 50 }));
  });
}
function get(p) {
  return new Promise(function (resolve) {
    http.get(BASE + p, function (res) {
      let body = '';
      res.on('data', function (c) { body += c; });
      res.on('end', function () { try { resolve(JSON.parse(body)); } catch (e) { resolve(null); } });
    }).on('error', function () { resolve(null); });
  });
}

function connect(pid, name) {
  return new Promise(function (resolve) {
    const ws = new WebSocket(URL);
    const st = { ws: ws, pid: pid, start: null, end: null, acks: [], questions: [] };
    ws.on('open', function () {
      ws.send(JSON.stringify({ t: 'hello', pid: pid, name: name, avatar: '✈️' }));
      resolve(st);
    });
    ws.on('message', function (raw) {
      const m = JSON.parse(raw);
      if (m.t === 'match_start') st.start = m;
      if (m.t === 'question') st.questions.push(m);
      if (m.t === 'answer_ack') st.acks.push(m);
      if (m.t === 'match_end') st.end = m;
    });
    ws.on('error', function () {});
  });
}
async function waitQuestion(st, idx, ms) {
  for (let i = 0; i < (ms || 20000) / 50; i++) {
    if (st.questions[idx]) return st.questions[idx];
    await sleep(50);
  }
  return null;
}
async function waitAck(st, n, ms) {
  for (let i = 0; i < (ms || 5000) / 50; i++) {
    if (st.acks.length >= n) return st.acks[n - 1];
    await sleep(50);
  }
  return null;
}

(async function () {
  for (let i = 0; i < 100 && !serverUp; i++) await sleep(100);
  if (!serverUp) { console.log('✗ 测试服务器未启动'); process.exit(1); }

  console.log('\n[A] 客户端“自报成绩”的接口已下线');
  ok('POST /api/score → 404', (await post('/api/score')) === 404);
  ok('POST /api/ai-result → 404', (await post('/api/ai-result')) === 404);

  console.log('\n[B] AI 对局由服务端出题、计时、判分（伪造用时无效）');
  const p1 = await connect('u_cheat_1_' + Date.now(), '脚本甲');
  p1.ws.send(JSON.stringify({ t: 'ai_start', aiLevel: 'ace', tierMax: 1, inputMode: 'choice' }));
  for (let i = 0; i < 60 && !p1.start; i++) await sleep(50);
  ok('match_start 标注 AI 段位与 Rating', !!(p1.start && p1.start.ai && p1.start.ai.rating), p1.start && p1.start.ai);
  const q0 = await waitQuestion(p1, 0, 8000);
  ok('服务端下发题目', !!q0);
  await sleep(1200);                                   // 真人读题 1.2 秒
  p1.ws.send(JSON.stringify({ t: 'answer', index: q0.index, choice: q0.code, elapsedMs: 1 })); // 谎报 1ms
  const ack0 = await waitAck(p1, 1);
  ok('答对按服务器裁决', ack0 && ack0.result.correct === true, ack0 && ack0.result);
  ok('谎报 elapsedMs=1 被忽略（用服务端实测 ≈1.2s）',
    ack0 && ack0.result.elapsedMs >= 1000, ack0 && ack0.result.elapsedMs);
  ok('速度分按服务端实测计算（未拉满）',
    ack0 && ack0.result.points < 195, ack0 && ack0.result.points);

  console.log('\n[C] 伪造选项 / 错题号 / 重复提交');
  const q1 = await waitQuestion(p1, 1, 25000);
  ok('进入下一题', !!q1);
  const before = p1.acks.length;
  p1.ws.send(JSON.stringify({ t: 'answer', index: q1.index + 5, choice: q1.code }));   // 错题号
  await sleep(400);
  ok('题号不符的作答被丢弃', p1.acks.length === before, p1.acks.length);
  p1.ws.send(JSON.stringify({ t: 'answer', index: q1.index, choice: 'ZZZ' }));         // 不存在的选项
  const ackBad = await waitAck(p1, before + 1);
  ok('伪造选项不算答对', ackBad && ackBad.result.correct === false && ackBad.result.points === 0,
    ackBad && ackBad.result);
  p1.ws.send(JSON.stringify({ t: 'answer', index: q1.index, choice: q1.code }));       // 重复提交
  await sleep(500);
  ok('重复提交被忽略（每题只计一次）', p1.acks.length === before + 1,
    { before: before, now: p1.acks.length });
  p1.ws.close();

  console.log('\n[D] 脚本式“超人类”连答 → 不计 Rating');
  const botPid = 'u_cheat_bot_' + Date.now();
  const bot = await connect(botPid, '脚本乙');
  bot.ws.send(JSON.stringify({ t: 'ai_start', aiLevel: 'ace', tierMax: 1, inputMode: 'choice' }));
  for (let i = 0; i < 60 && !bot.start; i++) await sleep(50);
  for (let r = 0; r < 10; r++) {
    const q = await waitQuestion(bot, r, 25000);
    if (!q) break;
    bot.ws.send(JSON.stringify({ t: 'answer', index: q.index, choice: q.code, elapsedMs: 5 })); // 收到就抢答
    await sleep(80);
  }
  for (let i = 0; i < 400 && !bot.end; i++) await sleep(100);
  ok('对局结束', !!bot.end);
  ok('服务端识别异常速率', bot.end && bot.end.settlement && bot.end.settlement.blocked === 'suspicious_timing',
    bot.end && bot.end.settlement);
  ok('异常对局不计 Rating', bot.end && Object.keys(bot.end.ratings).length === 0 && bot.end.rated === false,
    bot.end && { rated: bot.end.rated, ratings: bot.end.ratings });
  const card = await get('/api/player?pid=' + encodeURIComponent(botPid));
  ok('该玩家 Rating 未被写入', card && card.pools.choice.games === 0 && card.pools.choice.rating === 1500,
    card && { games: card.pools.choice.games, rating: card.pools.choice.rating });

  console.log('\n[E] 正常节奏的人机对局 → 服务端判分 + 结算 Rating');
  const humanPid = 'u_cheat_human_' + Date.now();
  const human = await connect(humanPid, '正常玩家');
  human.ws.send(JSON.stringify({ t: 'ai_start', aiLevel: 'ace', tierMax: 1, inputMode: 'choice' }));
  for (let i = 0; i < 60 && !human.start; i++) await sleep(50);
  for (let r = 0; r < 10; r++) {
    const q = await waitQuestion(human, r, 25000);
    if (!q) break;
    await sleep(1300);                                  // 正常人读题节奏
    human.ws.send(JSON.stringify({ t: 'answer', index: q.index, choice: q.code }));
  }
  for (let i = 0; i < 400 && !human.end; i++) await sleep(100);
  ok('对局结束', !!human.end);
  ok('正常对局计入 Rating', human.end && human.end.rated === true && Object.keys(human.end.ratings).length === 1,
    human.end && { rated: human.end.rated, settlement: human.end.settlement });
  const hr = human.end && human.end.ratings[humanPid];
  ok('结算返回 Rating / Δ / RD / 名次', hr && typeof hr.delta === 'number' && hr.rd > 0 && hr.rank >= 1, hr);
  const sum = human.acks.reduce(function (s, a) { return s + a.result.points; }, 0);
  ok('总分 = 服务端逐题判分之和', human.end && human.end.you.score === sum,
    human.end && { server: human.end.you.score, ackSum: sum });
  ok('回执中的用时都是服务端实测（>= 1.2s）',
    human.acks.every(function (a) { return a.result.elapsedMs >= 1200; }),
    human.acks.map(function (a) { return a.result.elapsedMs; }));
  human.ws.close();

  console.log('\n[F] 联机 PK 同样忽略客户端上报用时');
  const A = await connect('u_cheat_pka_' + Date.now(), 'PK甲');
  const B = await connect('u_cheat_pkb_' + Date.now(), 'PK乙');
  A.ws.send(JSON.stringify({ t: 'quick', tierMax: 1, inputMode: 'choice' }));
  await sleep(150);
  B.ws.send(JSON.stringify({ t: 'quick', tierMax: 1, inputMode: 'choice' }));
  const qa = await waitQuestion(A, 0, 15000);
  ok('PK 开局成功', !!qa);
  if (qa) {
    await sleep(900);
    A.ws.send(JSON.stringify({ t: 'answer', index: qa.index, choice: qa.code, elapsedMs: 0 }));
    const ack = await waitAck(A, 1, 6000);
    ok('PK 中的谎报用时被忽略（实测 ≈0.9s）', ack && ack.result.elapsedMs >= 800, ack && ack.result.elapsedMs);
  }
  A.ws.close(); B.ws.close();

  await sleep(200);
  console.log('\n' + (process.exitCode ? '✗ 有用例失败' : '✓ 全部 ' + pass + ' 项通过') + '\n');
  server.kill();
  process.exit(process.exitCode || 0);
})();
