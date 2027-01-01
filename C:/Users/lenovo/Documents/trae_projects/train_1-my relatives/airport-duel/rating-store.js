/* Rating 存储与结算层（Glicko-2）
 *
 * 设计要点：
 *  1. 两个独立 Rating 池：choice（四选一）/ type（填空），互不影响
 *  2. 每个玩家记录 rating / rd / volatility / games / 统计 + 分模式分难度 tally
 *  3. 真人 PK 双方在同一事务内更新：一次内存变更 + 一次原子写盘（tmp + rename）
 *  4. matchId 去重，重复结算直接返回 duplicate
 *  5. 私人房、单人练习、中途离场均不计 Rating
 *  6. AI 段位有独立 Rating/RD 配置（tools/calibrate_ai.js 校准），只更新玩家
 */
'use strict';
const fs = require('fs');
const path = require('path');
const Glicko = require('./shared/glicko');

// 允许用 RATINGS_FILE 指向独立数据文件（测试 / 多环境部署用）
const FILE = process.env.RATINGS_FILE
  ? path.resolve(process.env.RATINGS_FILE)
  : path.join(__dirname, 'data', 'ratings.json');
// 外部存储：Upstash Redis REST（无状态部署环境只允许 HTTPS 出网，本地文件仅作回退）
const STORE_FILE = path.join(__dirname, 'config', 'store.json');
const STORE_KEY = process.env.RATING_STORE_KEY || 'airport-duel:ratings';
const store = { enabled: false, url: '', token: '', loadedFrom: 'seed', lastError: null, lastSyncAt: 0 };
const POOLS = ['choice', 'type'];
const POOL_LABEL = { choice: '四选一', type: '填空' };
const HISTORY_MAX = 4000;
// 反作弊：同一玩家 5 分钟内最多结算 8 场（服务端节奏下一场至少 ~40 秒，正常玩家碰不到）
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT = 8;
const recentByPid = new Map();
const PROCESSED_MAX = 4000;

/* 综合榜：四选一与填空是两条**平行**的路，不需要都打。
 * - 只在「已参与的科目」内归一（只打一科，综合分就等于那一科的 Rating，不会被 1500 稀释）
 * - 填空每局的 Rating 变化更值钱（要手打机场名，难度更高），因此分值系数更大
 *   → 同样的表现，填空打上去的 Rating 更高，综合分也更高 */
const COMBINE_WEIGHTS = { choice: 0.5, type: 0.5 };
const INPUT_MODE_WEIGHT = { choice: 1.0, type: 1.25 };
const COMBINE_BASELINE = 1500;   // 仅用于「两科都没打过」的展示占位

/* 赋分系数（Difficulty / Mode Weight）
 * 题目越难、对手越难缠，同样的胜负应该值更多分；人机对局的可信度低于真人对局，
 * 因此按系数缩放「Rating 变化幅度」（类似 FIDE 按赛事级别浮动 K 值，Glicko-2 的
 * RD / volatility 更新仍保持原样，只放大或收敛分数变动）。
 * 这样不同模式、不同题库难度可以在同一张榜单里直接比较，不需要分榜筛选。 */
const DIFFICULTY_WEIGHT = { easy: 0.85, normal: 1.0, hard: 1.2 };
const MODE_WEIGHT = { pk: 1.0, ai: 0.75 };

/* AI 段位 Rating/RD：由 tools/calibrate_ai.js 用 4000 人模拟人口校准，
 * 使每个段位对「中位水平的玩家」平均 Rating 变化 ≈ 0。
 * 真实数据积累后可重跑脚本更新此表。 */
const AI_RATINGS = {
  rookie: { rating: 1083, rd: 90, name: '见习塔台' },
  pilot: { rating: 1481, rd: 85, name: '航线机长' },
  captain: { rating: 1880, rd: 75, name: '王牌机长' },
  ace: { rating: 2197, rd: 65, name: '雷达之王' }
};

/* ---------------- 时间工具 ---------------- */
function shanghaiDay(ts) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(ts || Date.now()));
}

/* ---------------- 状态 ---------------- */
let state = null;

function emptyPool() { return { players: {} }; }
function blankState() {
  return { version: 2, pools: { choice: emptyPool(), type: emptyPool() }, history: [], processed: {} };
}

function seedState() {
  const s = blankState();
  const now = Date.now();
  // 演示选手：两池都有数据，便于首次打开就能看到「RD 小 / 适应期」的对比
  const demos = [
    ['塔台老张', 1782, 62, 0.053, 48, 39, 2, 7, 0.92, 1520],
    ['三字码卷王', 1712, 74, 0.056, 36, 28, 1, 7, 0.88, 1810],
    ['夜航机长', 1654, 51, 0.049, 62, 45, 3, 14, 0.9, 1640],
    ['雷达小王子', 1588, 96, 0.058, 18, 11, 2, 5, 0.81, 2130],
    ['白云守望者', 1530, 132, 0.06, 9, 5, 1, 3, 0.78, 2380],
    ['ICAO 猎人', 1466, 210, 0.06, 4, 2, 0, 2, 0.72, 2640],
    ['顺风耳', 1402, 288, 0.06, 2, 1, 0, 1, 0.68, 3020],
    ['航线收藏家', 1360, 330, 0.06, 1, 0, 0, 1, 0.61, 3210]
  ];
  POOLS.forEach(function (pool, pi) {
    demos.forEach(function (d, i) {
      const pid = 'demo-' + i;   // 两池同一个 pid，综合榜才合并成一行
      const rating = Math.round(d[1] + (pool === 'type' ? -18 : 0));
      const rec = blankRecord(pid, d[0]);
      rec.rating = rating;
      rec.rd = d[2];
      rec.volatility = d[3];
      rec.games = d[4];
      rec.wins = d[5];
      rec.draws = d[6];
      rec.losses = d[7];
      rec.questions = d[4] * 10;
      rec.correct = Math.round(d[4] * 10 * d[8]);
      rec.msSum = rec.correct * d[9];
      // 分模式 / 分难度统计，让筛选器在演示数据上也有内容
      const pkG = Math.round(d[4] * 0.62);
      const aiG = d[4] - pkG;
      const pkW = Math.round(d[5] * 0.62);
      const aiW = Math.max(0, d[5] - pkW);
      const pkD = Math.min(d[6], Math.max(0, pkG - pkW));
      const aiD = Math.max(0, d[6] - pkD);
      rec.tally['pk|normal'] = {
        games: pkG, wins: pkW, draws: pkD, losses: Math.max(0, pkG - pkW - pkD),
        questions: pkG * 10, correct: Math.round(pkG * 10 * d[8]), msSum: Math.round(pkG * 10 * d[8]) * d[9]
      };
      rec.tally['ai|hard'] = {
        games: aiG, wins: aiW, draws: aiD, losses: Math.max(0, aiG - aiW - aiD),
        questions: aiG * 10, correct: Math.round(aiG * 10 * d[8]), msSum: Math.round(aiG * 10 * d[8]) * d[9]
      };
      rec.created_at = now - (40 - i * 3) * 86400000;
      rec.updated_at = now - (pi * 3 + i) * 3600000;
      rec.demo = true;
      // 历史：把当前 Rating 反推成几条上涨记录，让「今日/近 7 天」榜单有内容
      const n = Math.min(4, Math.max(1, Math.round(d[4] / 12)));
      for (let k = 0; k < n; k++) {
        const ts = now - (k * 17 + i * 3 + 1) * 60000;   // 最近两小时内，保证「今日榜」有内容
        const delta = Math.round((rating - 1500) / (n + 1) - k * 2);
        const w = (k % 3 === 0 ? MODE_WEIGHT.ai : MODE_WEIGHT.pk) * (k % 2 ? DIFFICULTY_WEIGHT.hard : DIFFICULTY_WEIGHT.normal);
        s.history.push({
          pid: pid, pool: pool, ts: ts, day: shanghaiDay(ts),
          delta: delta, rawDelta: Math.round(delta / w), weight: Math.round(w * 10000) / 10000,
          diffWeight: k % 2 ? DIFFICULTY_WEIGHT.hard : DIFFICULTY_WEIGHT.normal,
          modeWeight: k % 3 === 0 ? MODE_WEIGHT.ai : MODE_WEIGHT.pk,
          after: rating - delta * k, rdAfter: d[2],
          mode: k % 3 === 0 ? 'ai' : 'pk', difficulty: k % 2 ? 'hard' : 'normal',
          outcome: delta >= 0 ? 1 : 0, questions: 10, correct: 8, msSum: 16000,
          oppName: k % 3 === 0 ? AI_RATINGS.pilot.name : '另一位飞行员',
          oppRating: k % 3 === 0 ? AI_RATINGS.pilot.rating : 1520,
          matchId: 'seed-' + pool + '-' + i + '-' + k, demo: true
        });
      }
      s.pools[pool].players[pid] = rec;
    });
  });
  s.history.sort(function (a, b) { return a.ts - b.ts; });
  return s;
}

function blankRecord(pid, name) {
  return {
    pid: pid,
    name: String(name || '匿名飞行员').slice(0, 16),
    rating: Glicko.DEFAULT_RATING,
    rd: Glicko.DEFAULT_RD,
    volatility: Glicko.DEFAULT_VOLATILITY,
    games: 0, wins: 0, draws: 0, losses: 0,
    questions: 0, correct: 0, msSum: 0,
    tally: {},           // "mode|difficulty" -> { games, wins, draws, losses, questions, correct, msSum }
    created_at: Date.now(),
    updated_at: Date.now()
  };
}

function readStoreConfig() {
  let url = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
  let token = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!url || !token) {
    try {
      const cfg = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      url = url || String(cfg.url || '').trim().replace(/\/+$/, '');
      token = token || String(cfg.token || '').trim();
    } catch (e) { /* 未配置外部存储时退回本地文件 */ }
  }
  return { url: url, token: token };
}

async function storeCommand(args) {
  const res = await fetch(store.url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + store.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) throw new Error('store HTTP ' + res.status);
  const data = await res.json();
  if (data && data.error) throw new Error('store error: ' + data.error);
  return data ? data.result : null;
}

function normalizeState(raw) {
  if (!raw || !raw.pools) throw new Error('bad shape');
  POOLS.forEach(function (p) { if (!raw.pools[p] || !raw.pools[p].players) raw.pools[p] = emptyPool(); });
  raw.history = Array.isArray(raw.history) ? raw.history : [];
  raw.processed = raw.processed && typeof raw.processed === 'object' ? raw.processed : {};
  return raw;
}

function hasPlayers(s) {
  return POOLS.some(function (p) { return Object.keys(s.pools[p].players).length > 0; });
}

async function load() {
  const cfg = readStoreConfig();
  store.enabled = !!(cfg.url && cfg.token);
  store.url = cfg.url;
  store.token = cfg.token;

  let local = null;
  try { local = normalizeState(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { /* 无本地数据 */ }
  state = local || seedState();
  store.loadedFrom = local ? 'file' : 'seed';

  if (!store.enabled) {
    if (!local) save();
    return;
  }
  try {
    const raw = await storeCommand(['GET', STORE_KEY]);
    const remote = raw ? normalizeState(JSON.parse(raw)) : null;
    if (remote && hasPlayers(remote)) {
      state = remote;
      store.loadedFrom = 'store';
    } else {
      await flush();
    }
    store.lastError = null;
  } catch (e) {
    store.lastError = e.message;
    console.error('ratings store load failed', e.message);
  }
}

let saveTimer = null;
let saving = false;
let dirty = false;
function save() {
  if (!store.enabled) { saveFile(); return; }
  dirty = true;
  if (saveTimer || saving) return;
  saveTimer = setTimeout(function () { saveTimer = null; flush(); }, 700);
}

async function flush() {
  if (!store.enabled) return;
  if (saving) { dirty = true; return; }
  saving = true;
  dirty = false;
  try {
    await storeCommand(['SET', STORE_KEY, JSON.stringify(state)]);
    store.lastError = null;
    store.lastSyncAt = Date.now();
  } catch (e) {
    store.lastError = e.message;
    console.error('ratings store save failed', e.message);
    saveFile();
  } finally {
    saving = false;
  }
  if (dirty) save();
}

function saveFile() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, FILE);   // 原子替换
  } catch (e) {
    console.error('ratings save failed', e.message);
  }
}

function saveNow() {
  if (store.enabled) { flush(); return; }
  saveFile();
}

function poolOf(name) { return POOLS.indexOf(name) >= 0 ? name : null; }

function ensureRecord(pool, pid, name) {
  const p = state.pools[pool].players;
  let rec = p[pid];
  if (!rec) {
    rec = blankRecord(pid, name);
    p[pid] = rec;
  } else if (name && rec.name !== name && !rec.demo) {
    rec.name = String(name).slice(0, 16);
  }
  return rec;
}

function tallyOf(rec, key) {
  if (!rec.tally[key]) rec.tally[key] = { games: 0, wins: 0, draws: 0, losses: 0, questions: 0, correct: 0, msSum: 0 };
  return rec.tally[key];
}

/* ---------------- 结算 ---------------- */
/* applyRatedMatch({ matchId, pool, mode, difficulty, aiLevel, players:[{pid, name, outcome, questions, correct, msSum, oppName?}] })
 * - PK：players 两人，互相作为对手（用赛前 rating/rd），同一事务更新
 * - AI：players 一人，对手取 AI_RATINGS[aiLevel]
 * 返回 { ok, duplicate, updates:[{pid, before, after, delta, rd, rdBefore, provisional, rank, pool}] }
 */
function applyRatedMatch(opts) {
  const pool = poolOf(opts.pool);
  if (!pool) return { ok: false, error: 'bad pool' };
  const mode = opts.mode === 'pk' ? 'pk' : opts.mode === 'ai' ? 'ai' : null;
  if (!mode) return { ok: false, error: 'bad mode' };
  const matchId = String(opts.matchId || '');
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(matchId)) return { ok: false, error: 'bad matchId' };
  if (state.processed[matchId]) return { ok: true, duplicate: true, updates: [] };

  const players = (opts.players || []).filter(function (p) { return p && typeof p.pid === 'string' && p.pid.length >= 4; });
  if (!players.length) return { ok: false, error: 'no players' };

  // 频率闸门
  const now0 = Date.now();
  for (const pl of players) {
    const recent = (recentByPid.get(pl.pid) || []).filter(function (t) { return now0 - t < RATE_WINDOW_MS; });
    recentByPid.set(pl.pid, recent);
    if (recent.length >= RATE_LIMIT) return { ok: false, error: 'rate_limited' };
  }

  const difficulty = ['easy', 'normal', 'hard'].indexOf(opts.difficulty) >= 0 ? opts.difficulty : 'normal';
  const aiLevel = AI_RATINGS[opts.aiLevel] ? opts.aiLevel : null;
  if (mode === 'ai' && !aiLevel) return { ok: false, error: 'bad aiLevel' };
  if (mode === 'pk' && players.length !== 2) return { ok: false, error: 'pk needs 2 players' };

  // 1) 取赛前快照，保证双方用的是同一时刻的 Rating（事务语义）
  const before = players.map(function (p) {
    const rec = ensureRecord(pool, p.pid, p.name);
    return { pid: rec.pid, rec: rec, snap: { rating: rec.rating, rd: rec.rd, volatility: rec.volatility } };
  });

  // 2) 计算新值
  const updates = [];
  before.forEach(function (b, i) {
    const self = players[i];
    let results;
    if (mode === 'pk') {
      const other = before[i === 0 ? 1 : 0];
      results = [{ rating: other.snap.rating, rd: other.snap.rd, score: clamp01(self.outcome) }];
    } else {
      const ai = AI_RATINGS[aiLevel];
      results = [{ rating: ai.rating, rd: ai.rd, score: clamp01(self.outcome) }];
    }
    const out = Glicko.updatePlayer(b.snap, results);
    const rawDelta = out.rating - b.rec.rating;
    const weight = round4(
      (DIFFICULTY_WEIGHT[difficulty] === undefined ? 1 : DIFFICULTY_WEIGHT[difficulty]) *
      (MODE_WEIGHT[mode] === undefined ? 1 : MODE_WEIGHT[mode]) *
      (INPUT_MODE_WEIGHT[pool] === undefined ? 1 : INPUT_MODE_WEIGHT[pool])
    );
    updates.push({
      pid: b.pid, name: b.rec.name, pool: pool, mode: mode,
      before: b.rec.rating,
      after: round2(b.rec.rating + rawDelta * weight),
      delta: round2(rawDelta * weight),
      rawDelta: round2(rawDelta),
      weight: weight,
      diffWeight: DIFFICULTY_WEIGHT[difficulty] === undefined ? 1 : DIFFICULTY_WEIGHT[difficulty],
      modeWeight: MODE_WEIGHT[mode] === undefined ? 1 : MODE_WEIGHT[mode],
      inputWeight: INPUT_MODE_WEIGHT[pool] === undefined ? 1 : INPUT_MODE_WEIGHT[pool],
      rd: out.rd, rdBefore: b.rec.rd, volatility: out.volatility,
      outcome: clamp01(self.outcome),
      questions: Math.max(0, Math.min(100, Math.round(Number(self.questions) || 0))),
      correct: Math.max(0, Math.min(100, Math.round(Number(self.correct) || 0))),
      msSum: Math.max(0, Math.round(Number(self.msSum) || 0)),
      oppName: self.oppName || (mode === 'ai' ? AI_RATINGS[aiLevel].name : '对手'),
      oppRating: mode === 'ai' ? AI_RATINGS[aiLevel].rating : (before[i === 0 ? 1 : 0].snap.rating)
    });
  });

  // 3) 一次性写入（内存 + 单次原子落盘）
  const ts = Date.now();
  updates.forEach(function (u) {
    const rec = state.pools[pool].players[u.pid];
    rec.rating = u.after;
    rec.rd = u.rd;
    rec.volatility = u.volatility;
    rec.games += 1;
    if (u.outcome === 1) rec.wins += 1;
    else if (u.outcome === 0) rec.losses += 1;
    else rec.draws += 1;
    rec.questions += u.questions;
    rec.correct = Math.min(1000000, rec.correct + u.correct);
    rec.msSum += u.msSum;
    rec.updated_at = ts;
    const key = mode + '|' + difficulty;
    const t = tallyOf(rec, key);
    t.games += 1;
    if (u.outcome === 1) t.wins += 1;
    else if (u.outcome === 0) t.losses += 1;
    else t.draws += 1;
    t.questions += u.questions;
    t.correct += u.correct;
    t.msSum += u.msSum;
    state.history.push({
      pid: u.pid, pool: pool, ts: ts, day: shanghaiDay(ts),
      delta: u.delta, after: u.after, rdAfter: u.rd,
      rawDelta: u.rawDelta, weight: u.weight, modeWeight: u.modeWeight, diffWeight: u.diffWeight,
      inputWeight: u.inputWeight,
      mode: mode, difficulty: difficulty, aiLevel: aiLevel,
      outcome: u.outcome, questions: u.questions, correct: u.correct, msSum: u.msSum,
      oppName: u.oppName, oppRating: u.oppRating, matchId: matchId
    });
  });
  state.processed[matchId] = ts;
  players.forEach(function (pl) {
    const arr = recentByPid.get(pl.pid) || [];
    arr.push(ts);
    recentByPid.set(pl.pid, arr);
  });

  trimHistory();
  save();

  const board = rankMap(pool);
  updates.forEach(function (u) {
    const rec = state.pools[pool].players[u.pid];
    u.rank = board[u.pid] || null;
    u.games = rec.games;
    u.provisional = Glicko.provisional(u.rd);
  });
  return { ok: true, duplicate: false, pool: pool, mode: mode, updates: updates };
}

function trimHistory() {
  if (state.history.length > HISTORY_MAX) state.history = state.history.slice(-HISTORY_MAX);
  const ids = Object.keys(state.processed);
  if (ids.length > PROCESSED_MAX) {
    ids.sort(function (a, b) { return state.processed[a] - state.processed[b]; });
    ids.slice(0, ids.length - PROCESSED_MAX).forEach(function (id) { delete state.processed[id]; });
  }
}

function round2(v) { return Math.round(Number(v) * 100) / 100; }
function round4(v) { return Math.round(Number(v) * 10000) / 10000; }

function clamp01(v) {
  const n = Number(v);
  if (!isFinite(n)) return 0.5;
  return n >= 0.75 ? 1 : n <= 0.25 ? 0 : 0.5;
}

/* ---------------- 读榜 ---------------- */
function compareRecords(a, b) {
  // Rating 高者优先；同分看 RD 小者（更稳定）；再看场次多者
  return (b.rating - a.rating) || (a.rd - b.rd) || (b.games - a.games);
}

function sortedPool(pool) {
  return Object.keys(state.pools[pool].players)
    .map(function (pid) { return state.pools[pool].players[pid]; })
    .sort(compareRecords);
}

function rankMap(pool) {
  const map = {};
  sortedPool(pool).forEach(function (rec, i) { map[rec.pid] = i + 1; });
  return map;
}

function aggregateTally(rec, mode, difficulty) {
  const out = { games: 0, wins: 0, draws: 0, losses: 0, questions: 0, correct: 0, msSum: 0 };
  Object.keys(rec.tally || {}).forEach(function (key) {
    const parts = key.split('|');
    if (mode && mode !== 'all' && parts[0] !== mode) return;
    if (difficulty && difficulty !== 'all' && parts[1] !== difficulty) return;
    const t = rec.tally[key];
    out.games += t.games; out.wins += t.wins; out.draws += t.draws; out.losses += t.losses;
    out.questions += t.questions; out.correct += t.correct; out.msSum += t.msSum;
  });
  return out;
}

function view(rec, extra) {
  const acc = rec.questions ? rec.correct / rec.questions : 0;
  return Object.assign({
    pid: rec.pid,
    name: rec.name,
    rating: Glicko.displayRating(rec.rating),
    ratingExact: rec.rating,
    rd: Math.round(rec.rd),
    volatility: rec.volatility,
    games: rec.games,
    wins: rec.wins,
    draws: rec.draws,
    losses: rec.losses,
    winRate: rec.games ? Math.round((rec.wins / rec.games) * 100) : 0,
    accuracy: Math.round(acc * 100),
    avgMs: rec.correct ? Math.round(rec.msSum / rec.correct) : 0,
    provisional: Glicko.provisional(rec.rd),
    updatedAt: rec.updated_at,
    demo: !!rec.demo
  }, extra || {});
}

/* 榜单：单一合并榜（模式与题库难度已通过赋分系数并入 Rating，不再分榜筛选）
 * period: all（总榜，按赋分后 Rating）/ today / week（按期间 Rating 变化）
 */
function getLeaderboard(opts) {
  const pool = poolOf(opts.pool) || 'choice';
  const period = ['all', 'today', 'week'].indexOf(opts.period) >= 0 ? opts.period : 'all';
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 50));
  const players = state.pools[pool].players;
  const now = Date.now();

  if (period === 'all') {
    const rows = sortedPool(pool)
      .filter(function (rec) { return rec.games > 0 || rec.demo; })
      .map(function (rec) { return view(rec); })
      .slice(0, limit);
    rows.forEach(function (r, i) { r.rank = i + 1; });
    return {
      pool: pool, period: period, entries: rows,
      weights: { difficulty: DIFFICULTY_WEIGHT, mode: MODE_WEIGHT }
    };
  }

  // 今日 / 近 7 天：按赋分后的 Rating 变化记录聚合
  const since = period === 'today' ? null : now - 7 * 86400000;
  const day = shanghaiDay(now);
  const agg = {};
  state.history.forEach(function (h) {
    if (h.pool !== pool) return;
    if (period === 'today' ? h.day !== day : !(h.ts >= since)) return;
    if (!agg[h.pid]) agg[h.pid] = { pid: h.pid, delta: 0, games: 0, wins: 0, losses: 0, draws: 0, questions: 0, correct: 0, msSum: 0, lastTs: 0 };
    const a = agg[h.pid];
    a.delta += h.delta || 0;
    a.games += 1;
    if (h.outcome === 1) a.wins += 1; else if (h.outcome === 0) a.losses += 1; else a.draws += 1;
    a.questions += h.questions || 0;
    a.correct += h.correct || 0;
    a.msSum += h.msSum || 0;
    a.lastTs = Math.max(a.lastTs, h.ts);
  });
  const rows = Object.keys(agg)
    .filter(function (pid) { return players[pid]; })
    .map(function (pid) {
      const a = agg[pid];
      return view(players[pid], {
        delta: Math.round(a.delta),
        periodGames: a.games,
        periodWins: a.wins,
        periodLosses: a.losses,
        periodWinRate: a.games ? Math.round((a.wins / a.games) * 100) : 0,
        periodAccuracy: a.questions ? Math.round((a.correct / a.questions) * 100) : 0,
        periodAvgMs: a.correct ? Math.round(a.msSum / a.correct) : 0,
        lastPlayed: a.lastTs
      });
    })
    .sort(function (x, y) { return (y.delta - x.delta) || (y.periodGames - x.periodGames) || (x.rd - y.rd); })
    .slice(0, limit);
  rows.forEach(function (r, i) { r.rank = i + 1; });
  return {
    pool: pool, period: period, entries: rows,
    weights: { difficulty: DIFFICULTY_WEIGHT, mode: MODE_WEIGHT }
  };
}

/* 玩家卡片：两个池各自一份 Rating */
function playerCard(pid) {
  const out = { pid: pid, pools: {} };
  out.combined = combinedFor(pid);
  POOLS.forEach(function (pool) {
    const rec = state.pools[pool].players[pid];
    if (!rec) {
      out.pools[pool] = Object.assign(view(blankRecord(pid, '')), { rank: null, newPlayer: true });
    } else {
      out.pools[pool] = view(rec, { rank: rankMap(pool)[pid] || null, newPlayer: rec.games === 0 });
    }
  });
  return out;
}

/* ---------------- 综合榜：四选一 + 填空 两个分值合并排名 ---------------- */
function combinedScoreFor(rec, pool) {
  const w = COMBINE_WEIGHTS[pool] === undefined ? 0.5 : COMBINE_WEIGHTS[pool];
  const played = !!(rec && rec.games > 0);
  // 未参与的科目不参与归一（不拉低综合分），只打过一科就等于那一科
  return {
    weight: played ? w : 0,
    rating: played ? rec.rating : COMBINE_BASELINE,
    rd: played ? rec.rd : 0,
    played: played, rec: rec
  };
}

function getCombinedLeaderboard(opts) {
  const period = ['all', 'today', 'week'].indexOf(opts.period) >= 0 ? opts.period : 'all';
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 50));
  const now = Date.now();
  const day = shanghaiDay(now);
  const since = period === 'today' ? null : now - 7 * 86400000;

  const pids = {};
  POOLS.forEach(function (pool) {
    Object.keys(state.pools[pool].players).forEach(function (pid) { pids[pid] = true; });
  });

  // 期间内的分池变化（今日 / 近 7 天）
  const periodAgg = {};
  if (period !== 'all') {
    state.history.forEach(function (h) {
      if (period === 'today' ? h.day !== day : !(h.ts >= since)) return;
      if (POOLS.indexOf(h.pool) < 0) return;
      const key = h.pid + '|' + h.pool;
      if (!periodAgg[key]) periodAgg[key] = { pid: h.pid, pool: h.pool, delta: 0, games: 0, wins: 0, questions: 0, correct: 0, msSum: 0, lastTs: 0 };
      const a = periodAgg[key];
      a.delta += h.delta || 0;
      a.games += 1;
      if (h.outcome === 1) a.wins += 1;
      a.questions += h.questions || 0;
      a.correct += h.correct || 0;
      a.msSum += h.msSum || 0;
      a.lastTs = Math.max(a.lastTs, h.ts);
    });
  }

  const rows = Object.keys(pids).map(function (pid) {
    let score = 0;
    let weightSum = 0;
    let rdWeighted = 0;
    let games = 0, wins = 0, questions = 0, correct = 0, msSum = 0;
    let name = '';
    let coverage = 0;
    const pools = {};
    let delta = 0, periodGames = 0, periodWins = 0, periodCorrect = 0, periodQuestions = 0, periodMsSum = 0;
    let lastTs = 0;

    POOLS.forEach(function (pool) {
      const rec = state.pools[pool].players[pid];
      const piece = combinedScoreFor(rec, pool);
      score += piece.weight * piece.rating;
      weightSum += piece.weight;
      rdWeighted += piece.weight * piece.rd;
      if (piece.played) {
        coverage += 1;
        games += rec.games || 0;
        wins += rec.wins || 0;
        questions += rec.questions || 0;
        correct += rec.correct || 0;
        msSum += rec.msSum || 0;
        lastTs = Math.max(lastTs, rec.updated_at || 0);
        if (!name) {
          const other = state.pools[pool === POOLS[0] ? POOLS[1] : POOLS[0]].players[pid];
          name = (other && other.name) || rec.name;
        }
      }
      const agg = periodAgg[pid + '|' + pool];
      pools[pool] = {
        rating: Math.round(piece.rating),
        rd: Math.round(piece.rd),
        played: piece.played,
        games: rec ? rec.games : 0,
        provisional: Glicko.provisional(piece.rd),
        delta: agg ? Math.round(agg.delta) : null,
        periodGames: agg ? agg.games : 0
      };
      if (agg) {
        delta += piece.weight * agg.delta;
        periodGames += agg.games;
        periodWins += agg.wins;
        periodCorrect += agg.correct;
        periodQuestions += agg.questions;
        periodMsSum += agg.msSum;
        lastTs = Math.max(lastTs, agg.lastTs);
      }
    });

    if (games === 0) return null;
    if (period !== 'all' && periodGames === 0) return null;

    const combined = score / weightSum;
    const rd = rdWeighted / weightSum;
    return {
      pid: pid,
      name: name || '匿名飞行员',
      combined: Math.round(combined * 10) / 10,
      combinedExact: combined,
      rd: Math.round(rd),
      provisional: Glicko.provisional(rd),
      coverage: coverage,
      pools: pools,
      games: games,
      wins: wins,
      winRate: games ? Math.round((wins / games) * 100) : 0,
      accuracy: questions ? Math.round((correct / questions) * 100) : 0,
      avgMs: correct ? Math.round(msSum / correct) : 0,
      delta: period !== 'all' ? Math.round(weightSum ? delta / weightSum : 0) : null,
      periodGames: periodGames,
      periodWins: periodWins,
      periodWinRate: periodGames ? Math.round((periodWins / periodGames) * 100) : 0,
      periodAccuracy: periodQuestions ? Math.round((periodCorrect / periodQuestions) * 100) : 0,
      periodAvgMs: periodCorrect ? Math.round(periodMsSum / periodCorrect) : 0,
      lastPlayed: lastTs,
      demo: POOLS.some(function (pl) { const r = state.pools[pl].players[pid]; return r && r.demo; })
    };
  }).filter(Boolean);

  rows.sort(function (a, b) {
    if (period !== 'all') {
      return (b.delta - a.delta) || (b.periodGames - a.periodGames) || (b.combined - a.combined);
    }
    return (b.combined - a.combined) || (b.games - a.games) || (a.rd - b.rd);
  });
  const top = rows.slice(0, limit);
  top.forEach(function (r, i) { r.rank = i + 1; });
  return {
    period: period, entries: top,
    weights: {
      combine: COMBINE_WEIGHTS, baseline: COMBINE_BASELINE,
      input: INPUT_MODE_WEIGHT,
      difficulty: DIFFICULTY_WEIGHT, mode: MODE_WEIGHT
    }
  };
}

function combinedFor(pid) {
  let score = 0, weightSum = 0, rdSum = 0, games = 0, coverage = 0;
  POOLS.forEach(function (pool) {
    const rec = state.pools[pool].players[pid];
    const piece = combinedScoreFor(rec, pool);
    score += piece.weight * piece.rating;
    weightSum += piece.weight;
    rdSum += piece.weight * piece.rd;
    if (piece.played) { coverage += 1; games += rec.games || 0; }
  });
  const combined = weightSum ? score / weightSum : COMBINE_BASELINE;
  const rd = weightSum ? rdSum / weightSum : Glicko.DEFAULT_RD;   // 只在已参与科目内平均
  return {
    score: Math.round(combined * 10) / 10,
    rd: Math.round(rd),
    provisional: Glicko.provisional(rd),
    coverage: coverage,
    games: games,
    rank: games ? (rankMapCombined()[pid] || null) : null
  };
}

function rankMapCombined() {
  const list = getCombinedLeaderboard({ period: 'all', limit: 1000 }).entries;
  const map = {};
  list.forEach(function (r) { map[r.pid] = r.rank; });
  return map;
}

function recentMatches(pid, limit) {
  return state.history
    .filter(function (h) { return h.pid === pid; })
    .slice(-Math.max(1, Math.min(30, Number(limit) || 10)))
    .reverse()
    .map(function (h) {
      return {
        pool: h.pool, mode: h.mode, aiLevel: h.aiLevel || null, difficulty: h.difficulty,
        delta: h.delta, after: h.after, rdAfter: h.rdAfter, outcome: h.outcome,
        oppName: h.oppName, oppRating: h.oppRating, ts: h.ts
      };
    });
}

function stats() {
  return {
    pools: {
      choice: Object.keys(state.pools.choice.players).length,
      type: Object.keys(state.pools.type.players).length
    },
    history: state.history.length,
    processed: Object.keys(state.processed).length,
    store: store.enabled ? (store.lastError ? 'error' : 'up') : 'off',
    storeLoadedFrom: store.loadedFrom,
    storeSyncedAt: store.lastSyncAt,
    storeError: store.lastError
  };
}

const ready = load();

module.exports = {
  POOLS: POOLS, POOL_LABEL: POOL_LABEL, AI_RATINGS: AI_RATINGS,
  COMBINE_WEIGHTS: COMBINE_WEIGHTS, COMBINE_BASELINE: COMBINE_BASELINE,
  INPUT_MODE_WEIGHT: INPUT_MODE_WEIGHT,
  DIFFICULTY_WEIGHT: DIFFICULTY_WEIGHT, MODE_WEIGHT: MODE_WEIGHT,
  ready: ready,
  applyRatedMatch: applyRatedMatch,
  getLeaderboard: getLeaderboard,
  getCombinedLeaderboard: getCombinedLeaderboard,
  playerCard: playerCard,
  recentMatches: recentMatches,
  rankMap: rankMap,
  stats: stats,
  shanghaiDay: shanghaiDay,
  saveNow: saveNow,
  _state: function () { return state; }
};
