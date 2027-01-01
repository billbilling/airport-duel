'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const Game = require('./shared/game');
const Rating = require('./rating-store');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const ROUND_MS = Game.ROUND_MS;
const TOTAL_QUESTIONS = Game.QUESTIONS_PER_MATCH;
const ROUND_RESULT_MS = 3600;
const FAST_ANSWER_MS = 450;      // 低于此值视为「不可能的人类反应」，累计 6 题即判可疑
const FAST_ANSWER_LIMIT = 6;
const AI_AVATARS = { rookie: '🛩️', pilot: '✈️', captain: '🛫', ace: '🛰️' };

/* ---------------- 静态资源 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
};
const server = http.createServer(function (req, res) {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = url.pathname;

  if (p === '/api/health') return json(res, {
    ok: true, online: clients.size, queue: queue.length,
    rooms: Object.keys(rooms).length, airports: require('./shared/airports').airports.length,
    ratings: Rating.stats()
  });
  if (p === '/api/leaderboard') {
    const q = url.searchParams;
    // 综合榜：四选一 + 填空各是一个分值，合并排名
    return json(res, Rating.getCombinedLeaderboard({
      period: q.get('period'), limit: q.get('limit')
    }));
  }
  if (p === '/api/player') {
    const pid = String(url.searchParams.get('pid') || '');
    if (!/^[A-Za-z0-9_-]{4,32}$/.test(pid)) return json(res, { ok: false, error: 'bad pid' }, 400);
    return json(res, Object.assign({ ok: true }, Rating.playerCard(pid), {
      recent: Rating.recentMatches(pid, 8),
      ai: Rating.AI_RATINGS
    }));
  }
  let rel = p === '/' ? '/index.html' : p;
  if (rel.startsWith('/shared/')) rel = '/shared/' + path.basename(rel);
  else rel = '/public' + rel;
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(path.join(ROOT, 'public')) && !file.startsWith(path.join(ROOT, 'shared'))) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(file, function (err, buf) {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});
function readJson(req, res, limit, cb) {
  let body = '';
  let tooBig = false;
  req.on('data', function (c) {
    body += c;
    if (body.length > (limit || 4096)) { tooBig = true; req.destroy(); }
  });
  req.on('end', function () {
    if (tooBig) return json(res, { ok: false, error: 'too large' }, 413);
    try { cb(JSON.parse(body || '{}')); }
    catch (e) { json(res, { ok: false, error: 'bad json' }, 400); }
  });
}
function json(res, obj, status) {
  const s = JSON.stringify(obj);
  res.writeHead(status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}

/* ---------------- WebSocket 联机 ---------------- */
const wss = new WebSocketServer({ server: server, path: '/ws' });
const clients = new Map();     // ws -> player
const rooms = {};              // code -> room
const queue = [];              // 等待快速匹配的 player

function send(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (e) {}
  }
}
function broadcastPresence() {
  const msg = { t: 'presence', online: clients.size, queue: queue.length, rooms: Object.keys(rooms).length };
  clients.forEach(function (p) { send(p.ws, msg); });
}
function randomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s;
  do {
    s = '';
    for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms[s]);
  return s;
}
function playerView(p) {
  return { id: p.id, pid: p.pid, name: p.name, avatar: p.avatar, score: p.score };
}

function createAiRoom(p, aiLevel, tierMax, inputMode) {
  const level = Rating.AI_RATINGS[aiLevel] ? aiLevel : 'pilot';
  const meta = Rating.AI_RATINGS[level];
  const code = 'AI-' + randomCode();
  const bot = {
    id: 'bot_' + level, pid: 'bot_' + level, ws: null, isBot: true,
    name: meta.name, avatar: AI_AVATARS[level] || '✈️',
    score: 0, streak: 0, results: [], room: code
  };
  const room = {
    code: code, tierMax: tierMax || 2, state: 'waiting',
    ai: true, aiLevel: level,
    inputMode: inputMode === 'type' ? 'type' : 'choice',
    rated: true,
    difficulty: tierMax === 1 ? 'easy' : tierMax === 3 ? 'hard' : 'normal',
    matchId: null, players: [p, bot], current: null, timers: [], questions: []
  };
  p.room = code; p.score = 0; p.streak = 0; p.results = []; p.fastAnswers = 0;
  bot.score = 0; bot.streak = 0; bot.results = [];
  rooms[code] = room;
  startMatch(room);
  broadcastPresence();
  return room;
}

function createRoom(a, b, tierMax, opts) {
  const o = opts || {};
  const code = randomCode();
  const room = {
    code: code, tierMax: tierMax || 2, state: 'waiting',
    inputMode: o.inputMode === 'type' ? 'type' : 'choice',
    rated: !!o.rated,
    difficulty: o.difficulty || (tierMax === 1 ? 'easy' : tierMax === 3 ? 'hard' : 'normal'),
    matchId: null,
    players: [a], current: null, timers: [], questions: []
  };
  if (b) room.players.push(b);
  rooms[code] = room;
  [a, b].forEach(function (p) { if (p) { p.room = code; p.score = 0; p.results = []; } });
  if (b) startMatch(room);
  else send(a.ws, {
    t: 'room', code: code, tierMax: room.tierMax, inputMode: room.inputMode, rated: room.rated,
    you: playerView(a), opponent: null
  });
  broadcastPresence();
  return room;
}

function seatPlayer(room, p) {
  room.players.push(p);
  p.room = room.code;
  p.score = 0;
  p.results = [];
  send(p.ws, {
    t: 'room', code: room.code, tierMax: room.tierMax, inputMode: room.inputMode, rated: room.rated,
    you: playerView(p), opponent: playerView(room.players[0])
  });
  send(room.players[0].ws, { t: 'room_update', you: playerView(room.players[0]), opponent: playerView(p) });
  setTimeout(function () { if (room.state === 'waiting' && room.players.length === 2) startMatch(room); }, 1200);
}

function clearRoomTimers(room) {
  room.timers.forEach(clearTimeout);
  room.timers = [];
  if (room.current && room.current.timer) clearTimeout(room.current.timer);
  if (room.current && room.current.botTimer) clearTimeout(room.current.botTimer);
}

function startMatch(room) {
  clearRoomTimers(room);
  room.state = 'playing';
  room.questions = Game.makeQuestions(TOTAL_QUESTIONS, { difficulty: 'normal', tierMax: room.tierMax });
  room.matchId = (room.ai ? 'ai_' : 'pk_') + room.code.replace(/[^A-Za-z0-9]/g, '') +
    '_' + Date.now().toString(36);
  room.players.forEach(function (p) { p.score = 0; p.streak = 0; p.results = []; p.fastAnswers = 0; });
  const startMsg = function (me, opp) {
    return {
      t: 'match_start', you: playerView(me), opponent: playerView(opp), total: TOTAL_QUESTIONS,
      inputMode: room.inputMode, rated: room.rated, difficulty: room.difficulty,
      ai: room.ai ? {
        level: room.aiLevel, name: Rating.AI_RATINGS[room.aiLevel].name,
        rating: Rating.AI_RATINGS[room.aiLevel].rating
      } : null
    };
  };
  send(room.players[0].ws, startMsg(room.players[0], room.players[1]));
  send(room.players[1].ws, startMsg(room.players[1], room.players[0]));
  room.timers.push(setTimeout(function () { sendQuestion(room, 0); }, 1600));
}

function sendQuestion(room, idx) {
  if (room.state !== 'playing' || room.players.length !== 2) return;
  const q = room.questions[idx];
  if (!q) return endMatch(room);
  room.current = { idx: idx, answers: {}, startedAt: Date.now(), sentAt: Date.now(), firstCorrect: null };
  const payload = {
    t: 'question', index: idx, total: TOTAL_QUESTIONS, code: q.code,
    options: q.options, province: q.province, tier: q.tier, roundMs: ROUND_MS,
    you: playerView(room.players[0]), opponent: playerView(room.players[1])
  };
  send(room.players[0].ws, payload);
  send(room.players[1].ws, payload);
  room.current.timer = setTimeout(function () { endRound(room); }, ROUND_MS + 350);
  if (room.ai) {
    const bot = room.players[1];
    const botRes = Game.botAnswer(q, room.aiLevel);
    const wait = Math.max(700, Math.min(botRes.elapsedMs, ROUND_MS - 200));
    room.current.botTimer = setTimeout(function () {
      if (room.state !== 'playing' || !room.current) return;
      if (room.current.idx !== idx || room.current.ended) return;
      bot.botElapsedMs = wait;
      registerAnswer(room, bot, botRes.code, true);
    }, wait);
  }
}

/* 统一作答入口：服务端计时 + 服务端判对错，客户端上报的 elapsedMs 一律不采信
 * （isBot 为 true 时使用 AI 模拟出的反应时间） */
function registerAnswer(room, p, choiceCode, isBot) {
  if (room.state !== 'playing' || !room.current) return;
  const cur = room.current;
  if (cur.ended || cur.answers[p.id]) return;
  const q = room.questions[cur.idx];
  const choice = String(choiceCode || '').toUpperCase();
  // 只接受本局选项内的答案，防止伪造
  const valid = q.options.some(function (o) { return o.code === choice; });
  const elapsed = isBot ? (p.botElapsedMs || ROUND_MS)
    : Math.max(0, Math.min(ROUND_MS, Date.now() - cur.sentAt));
  const correct = valid && choice === q.code;
  let points = 0;
  let first = false;
  if (correct) {
    first = !cur.firstCorrect;
    if (first) cur.firstCorrect = p.id;
    points = Game.scoreFor(elapsed, p.streak || 0, ROUND_MS, first);
    p.streak = (p.streak || 0) + 1;
    // 反作弊：人类玩家连续出现不可能的作答速度时打标记
    if (!isBot && elapsed < FAST_ANSWER_MS && !p.isBot) p.fastAnswers = (p.fastAnswers || 0) + 1;
  } else {
    p.streak = 0;
  }
  p.score += points;
  const res = {
    choice: choice || '', correct: correct, elapsedMs: Math.round(elapsed),
    points: points, first: !!(correct && first)
  };
  cur.answers[p.id] = res;
  p.results.push(res);
  if (p.ws) {
    send(p.ws, { t: 'answer_ack', index: cur.idx, result: res, score: p.score, streak: p.streak });
    const other = room.players.find(function (o) { return o.id !== p.id; });
    if (other && other.ws) send(other.ws, { t: 'opponent_progress', index: cur.idx, answered: true });
  }
  if (room.players.every(function (o) { return cur.answers[o.id]; })) {
    clearTimeout(cur.timer);
    endRound(room);
  }
}

function handleAnswer(p, msg) {
  const room = rooms[p.room];
  if (!room || p.isBot) return;
  const cur = room.current;
  if (!cur || Number(msg.index) !== cur.idx) return;   // 题号不符直接丢弃
  registerAnswer(room, p, msg.choice, false);
}

function endRound(room) {
  if (room.state !== 'playing' || !room.current || room.current.ended) return;
  const cur = room.current;
  cur.ended = true;
  clearTimeout(cur.timer);
  const q = room.questions[cur.idx];
  const summary = room.players.map(function (p) {
    return Object.assign({ id: p.id, name: p.name, score: p.score, streak: p.streak },
      cur.answers[p.id] || { choice: null, correct: false, elapsedMs: ROUND_MS, points: 0 });
  });
  const payload = { t: 'round_result', index: cur.idx, answer: q.answer, players: summary, nextIn: ROUND_RESULT_MS };
  room.players.forEach(function (p) { send(p.ws, payload); });
  const nextIdx = cur.idx + 1;
  room.timers.push(setTimeout(function () {
    if (nextIdx >= room.questions.length) endMatch(room);
    else sendQuestion(room, nextIdx);
  }, ROUND_RESULT_MS));
}

function endMatch(room, forfeitBy, leaver) {
  if (room.state === 'ended') return;
  room.state = 'ended';
  clearRoomTimers(room);
  const a = room.players[0] || leaver, b = room.players[1] || leaver;
  if (!a || !b) { delete rooms[room.code]; broadcastPresence(); return; }
  function stats(p) {
    const correct = p.results.filter(function (r) { return r.correct; }).length;
    const times = p.results.filter(function (r) { return r.correct; }).map(function (r) { return r.elapsedMs; });
    return {
      id: p.id, pid: p.pid, name: p.name, avatar: p.avatar, score: p.score, correct: correct,
      total: p.results.length,
      avgMs: times.length ? Math.round(times.reduce(function (x, y) { return x + y; }, 0) / times.length) : 0,
      msSum: times.reduce(function (x, y) { return x + y; }, 0),
      maxStreak: p.results.reduce(function (acc, r) { return r.correct ? acc + 1 : 0; }, 0),
      bot: !!p.isBot
    };
  }
  const sa = stats(a), sb = stats(b);
  const winner = forfeitBy ? (forfeitBy === a.id ? 'b' : 'a') : (sa.score > sb.score ? 'a' : sb.score > sa.score ? 'b' : 'draw');
  const human = room.ai ? a : null;

  // ---- 反作弊闸门 ----
  const reasons = [];
  if (forfeitBy) reasons.push('forfeit');
  if (!room.rated) reasons.push('unrated_room');
  if (room.ai || room.players.some(function (p) { return p.isBot; })) {
    const h = human || a;
    if ((h.fastAnswers || 0) >= FAST_ANSWER_LIMIT) reasons.push('suspicious_timing');
  }
  if (!room.ai && a.pid === b.pid) reasons.push('same_player');

  // ---- Glicko-2 结算 ----
  const ratings = {};
  const settlement = {
    rated: !!room.rated, applied: false, pool: room.inputMode,
    blocked: reasons.length ? reasons[0] : null,
    reasons: reasons
  };
  const combinedBefore = {};
  (room.ai ? [a] : [a, b]).forEach(function (p) {
    if (p && typeof p.pid === 'string') combinedBefore[p.pid] = Rating.playerCard(p.pid).combined.score;
  });
  if (!reasons.length) {
    const opts = {
      matchId: room.matchId || ((room.ai ? 'ai_' : 'pk_') + room.code + '_' + Date.now().toString(36)),
      pool: room.inputMode, difficulty: room.difficulty
    };
    const res = room.ai
      ? Rating.applyRatedMatch(Object.assign({}, opts, {
        mode: 'ai', aiLevel: room.aiLevel,
        players: [{
          pid: a.pid, name: a.name,
          outcome: winner === 'a' ? 1 : winner === 'b' ? 0 : 0.5,
          questions: sa.total, correct: sa.correct, msSum: sa.msSum
        }]
      }))
      : Rating.applyRatedMatch(Object.assign({}, opts, {
        mode: 'pk',
        players: [
          { pid: a.pid, name: a.name, outcome: winner === 'a' ? 1 : winner === 'b' ? 0 : 0.5,
            questions: sa.total, correct: sa.correct, msSum: sa.msSum, oppName: b.name },
          { pid: b.pid, name: b.name, outcome: winner === 'b' ? 1 : winner === 'a' ? 0 : 0.5,
            questions: sb.total, correct: sb.correct, msSum: sb.msSum, oppName: a.name }
        ]
      }));
    if (res.ok && !res.duplicate) {
      settlement.applied = true;
      res.updates.forEach(function (u) {
        const card = Rating.playerCard(u.pid).combined;
        const before = combinedBefore[u.pid] === undefined ? card.score : combinedBefore[u.pid];
        ratings[u.pid] = {
          before: u.before, after: u.after, delta: u.delta, rd: Math.round(u.rd),
          provisional: u.provisional, rank: u.rank, games: u.games,
          rawDelta: u.rawDelta, weight: u.weight,
          diffWeight: u.diffWeight, modeWeight: u.modeWeight, inputWeight: u.inputWeight,
          combined: {
            before: Math.round(before * 10) / 10,
            after: card.score,
            delta: Math.round((card.score - before) * 10) / 10,
            rank: card.rank,
            coverage: card.coverage
          }
        };
      });
    } else if (res.error) {
      settlement.blocked = res.error;
      settlement.reasons.push(res.error);
    } else if (res.duplicate) {
      settlement.blocked = 'duplicate';
    }
  }

  const payload = {
    t: 'match_end', winner: winner,
    winnerId: winner === 'a' ? a.id : winner === 'b' ? b.id : null,
    forfeit: !!forfeitBy, rated: settlement.applied,
    pool: room.inputMode, poolLabel: Rating.POOL_LABEL[room.inputMode],
    settlement: settlement, ratings: ratings,
    ai: room.ai ? {
      level: room.aiLevel, name: Rating.AI_RATINGS[room.aiLevel].name,
      rating: Rating.AI_RATINGS[room.aiLevel].rating, rd: Rating.AI_RATINGS[room.aiLevel].rd
    } : null
  };
  send(a.ws, Object.assign({}, payload, {
    you: sa, opponent: sb,
    youWon: winner === 'a' ? true : winner === 'b' ? false : null
  }));
  send(b.ws, Object.assign({}, payload, {
    you: sb, opponent: sa,
    youWon: winner === 'b' ? true : winner === 'a' ? false : null
  }));
  a.room = null; b.room = null;
  delete rooms[room.code];
  broadcastPresence();
}

function removeFromQueue(p) {
  const i = queue.indexOf(p);
  if (i >= 0) queue.splice(i, 1);
}
function leaveRoom(p, notify) {
  removeFromQueue(p);
  const code = p.room;
  if (!code) return;
  const room = rooms[code];
  p.room = null;
  if (!room) return;
  clearRoomTimers(room);
  if (room.ai) {                       // AI 房间没有对手需要通知，直接结束
    room.state = 'ended';
    delete rooms[code];
    broadcastPresence();
    return;
  }
  room.players = room.players.filter(function (o) { return o.id !== p.id; });
  if (room.state === 'playing' && room.players.length === 1) {
    endMatch(room, p.id, p);
    return;
  }
  if (room.players.length === 1) {
    send(room.players[0].ws, { t: 'opponent_left', message: '对手已离开房间' });
    room.state = 'waiting'; // 房主可继续等待，简单起见直接解散
    delete rooms[code];
    room.players[0].room = null;
  } else {
    delete rooms[code];
  }
  if (notify) send(p.ws, { t: 'left_room' });
  broadcastPresence();
}

const AVATARS = ['✈️', '🛩️', '🛫', '🧭', '🛰️', '🎯', '🌤️', '🗼'];
wss.on('connection', function (ws) {
  const p = {
    id: 'p_' + crypto.randomBytes(5).toString('hex'),
    pid: null,
    ws: ws, name: '飞行员' + Math.floor(100 + Math.random() * 900),
    avatar: AVATARS[Math.floor(Math.random() * AVATARS.length)],
    score: 0, streak: 0, results: [], room: null
  };
  p.pid = p.id;
  clients.set(ws, p);
  send(ws, { t: 'welcome', id: p.id, pid: p.pid, name: p.name, avatar: p.avatar, online: clients.size });
  broadcastPresence();

  ws.on('message', function (raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;
    try {
      switch (msg.t) {
        case 'hello':
          p.name = String(msg.name || p.name).trim().slice(0, 16) || p.name;
          if (typeof msg.pid === 'string' && /^[A-Za-z0-9_-]{4,32}$/.test(msg.pid)) p.pid = msg.pid;
          if (msg.avatar && AVATARS.indexOf(msg.avatar) >= 0) p.avatar = msg.avatar;
          send(ws, { t: 'profile', name: p.name, avatar: p.avatar, pid: p.pid });
          broadcastPresence();
          break;
        case 'quick': {
          leaveRoom(p, false);
          const tierMax = [1, 2, 3].indexOf(Number(msg.tierMax)) >= 0 ? Number(msg.tierMax) : 2;
          p.tierMax = tierMax;
          p.inputMode = msg.inputMode === 'type' ? 'type' : 'choice';
          send(ws, { t: 'queue', message: '正在雷达搜索对手…', pool: p.inputMode, tierMax: tierMax });
          let opponent = null;
          while (queue.length) {
            const cand = queue.shift();
            if (cand.ws.readyState === WebSocket.OPEN && !cand.room) { opponent = cand; break; }
          }
          // 同一 Rating 池 + 同一题库范围才能配对，保证 Rating 可比
          if (opponent && opponent.pid === p.pid) {   // 同一玩家开两个标签页，不与自己配对
            queue.unshift(opponent);
            opponent = null;
          }
          if (opponent && opponent.tierMax === tierMax && opponent.inputMode === p.inputMode) {
            createRoom(opponent, p, tierMax, {
              inputMode: p.inputMode, rated: true,
              difficulty: tierMax === 1 ? 'easy' : tierMax === 3 ? 'hard' : 'normal'
            });
          } else {
            if (opponent) queue.unshift(opponent);
            queue.push(p);
            broadcastPresence();
          }
          break;
        }
        case 'create': {
          leaveRoom(p, false);
          const tierMax = [1, 2, 3].indexOf(Number(msg.tierMax)) >= 0 ? Number(msg.tierMax) : 2;
          // 私人房默认不更新主榜 Rating（避免互刷），但题面与池保持一致
          createRoom(p, null, tierMax, {
            inputMode: msg.inputMode === 'type' ? 'type' : 'choice', rated: false,
            difficulty: tierMax === 1 ? 'easy' : tierMax === 3 ? 'hard' : 'normal'
          });
          break;
        }
        case 'join': {
          const code = String(msg.code || '').trim().toUpperCase();
          const room = rooms[code];
          if (!room || room.state !== 'waiting' || room.players.length !== 1 || room.players[0].id === p.id) {
            return send(ws, { t: 'error', message: '房间不存在或已满' });
          }
          leaveRoom(p, false);
          seatPlayer(room, p);
          break;
        }
        case 'ai_start': {
          leaveRoom(p, false);
          const tierMax = [1, 2, 3].indexOf(Number(msg.tierMax)) >= 0 ? Number(msg.tierMax) : 2;
          createAiRoom(p, String(msg.aiLevel || 'pilot'),
            tierMax, msg.inputMode === 'type' ? 'type' : 'choice');
          break;
        }
        case 'leave':
          leaveRoom(p, true);
          break;
        case 'answer':
          handleAnswer(p, msg);
          break;
        case 'emote': {
          const room = rooms[p.room];
          if (room && ['👏', '🔥', '✈️', '😎', '😤', '🎉'].indexOf(msg.emoji) >= 0) {
            room.players.forEach(function (o) {
              if (o.id !== p.id) send(o.ws, { t: 'emote', emoji: msg.emoji, from: p.name });
            });
          }
          break;
        }
        case 'ping':
          send(ws, { t: 'pong' });
          break;
      }
    } catch (e) { console.error('msg error', e.message); }
  });

  ws.on('close', function () {
    leaveRoom(p, false);
    clients.delete(ws);
    broadcastPresence();
  });
});

Rating.ready.then(function () {
  server.listen(PORT, '0.0.0.0', function () {
    console.log('Airport Duel running on http://0.0.0.0:' + PORT);
  });
});
