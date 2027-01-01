/* AI 段位 Rating 校准脚本
 *
 * 目的：AI 段位不能拍脑袋等于「level 1 = 1000」。这里用一个人口模型反推每个 AI 段位
 *      的等效 Rating —— 使「该段位的平均 Rating 变化 ≈ 0」，即该段位正好是人口中位水平。
 *
 * 模型假设（可在 CONFIG 里调）：
 *   - 玩家隐含实力 s ~ N(0,1)，等效 Rating = 1500 + 400·s
 *   - 玩家每题正确率 p(s) = sigmoid(BASE + SLOPE·s)
 *   - 玩家每题反应时间 ~ N(LAT_MEAN, LAT_SD)，截断到 [400, 14000] ms
 *   - AI 正确率/反应时间直接复用 shared/game.js 的 botAnswer 配置
 *   - 一局 10 题，得分用 Game.scoreFor（与真实计分完全一致的公式）
 *   - 胜负 = 总分高低（平局计 0.5）
 *
 * 真实玩家数据积累后，把 CONFIG 换成实测的正确率/反应分布再跑一次即可重新校准：
 *   node tools/calibrate_ai.js
 */
'use strict';
const Game = require('../shared/game');
const Glicko = require('../shared/glicko');

const CONFIG = {
  samples: 4000,          // 模拟人口样本数
  rounds: Game.QUESTIONS_PER_MATCH,
  base: 0.85,             // 中位玩家每题正确率 logit 截距
  slope: 1.15,            // 实力对正确率的影响
  latMean: 2600,
  latSd: 1400,
  seed: 20260101
};

const AI_LEVELS = {
  rookie: { acc: 0.52, min: 3200, max: 11500 },
  pilot: { acc: 0.76, min: 2200, max: 8200 },
  captain: { acc: 0.91, min: 1300, max: 5200 },
  ace: { acc: 0.97, min: 900, max: 3400 }
};

/* ---- 可复现随机数（mulberry32） ---- */
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(CONFIG.seed);
function normal() {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function sigmoid(x) { return 1 / (1 + Math.exp(-x)); }

/* ---- 生成人口 ---- */
function buildPopulation() {
  const pop = [];
  for (let i = 0; i < CONFIG.samples; i++) {
    const s = normal();
    pop.push({
      skill: s,
      rating: Glicko.CENTER + 400 * s,
      rd: 200,
      acc: Math.max(0.2, Math.min(0.995, sigmoid(CONFIG.base + CONFIG.slope * s))),
      lat: Math.max(400, Math.min(14000, CONFIG.latMean + CONFIG.latSd * normal()))
    });
  }
  return pop;
}

/* ---- 打一局：玩家 vs AI，返回 1 / 0.5 / 0 ---- */
function playMatch(player, ai) {
  let mine = 0, theirs = 0, myStreak = 0, aiStreak = 0;
  for (let r = 0; r < CONFIG.rounds; r++) {
    const myMs = Math.max(300, Math.min(14000, player.lat + 900 * normal()));
    const aiMs = Math.round(ai.min + rand() * (ai.max - ai.min));
    const myOk = rand() < player.acc;
    const aiOk = rand() < ai.acc;
    const myFirst = !(aiOk && aiMs < myMs);
    if (myOk) {
      mine += Game.scoreFor(myMs, myStreak, Game.ROUND_MS, myFirst);
      myStreak += 1;
    } else {
      myStreak = 0;
    }
    if (aiOk) {
      theirs += Game.scoreFor(aiMs, aiStreak, Game.ROUND_MS, !myFirst);
      aiStreak += 1;
    } else {
      aiStreak = 0;
    }
  }
  return mine > theirs ? 1 : mine < theirs ? 0 : 0.5;
}

/* ---- 给定 AI Rating，算人口平均 Rating 变化（二分求 0） ---- */
function meanDelta(pop, ai, aiRating, aiRd) {
  let sum = 0;
  pop.forEach(function (p) {
    const score = playMatch(p, ai);
    const out = Glicko.updatePlayer(
      { rating: p.rating, rd: p.rd, volatility: Glicko.DEFAULT_VOLATILITY },
      [{ rating: aiRating, rd: aiRd, score: score }]
    );
    sum += out.rating - p.rating;
  });
  return sum / pop.length;
}

function solveAiRating(pop, ai, aiRd) {
  let lo = 600, hi = 2800;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    const d = meanDelta(pop, ai, mid, aiRd);
    // meanΔ 随 AI Rating 单调递增（对手越强，赢了涨得越多），故 Δ>0 说明 AI 定得太高
    if (d > 0) hi = mid; else lo = mid;
  }
  return Math.round((lo + hi) / 2);
}

const AI_RD = { rookie: 90, pilot: 85, captain: 75, ace: 65 };

const pop = buildPopulation();
console.log('人口模型：' + CONFIG.samples + ' 样本, 正确率 p(s)=sigmoid(' + CONFIG.base + ' + ' + CONFIG.slope + '·s)');
console.log('段位        AI Rating   RD   校准后玩家平均 Δ');
const result = {};
Object.keys(AI_LEVELS).forEach(function (level) {
  const ai = AI_LEVELS[level];
  const rating = solveAiRating(pop, ai, AI_RD[level]);
  const delta = meanDelta(pop, ai, rating, AI_RD[level]);
  result[level] = { rating: rating, rd: AI_RD[level] };
  console.log(
    level.padEnd(11) + String(rating).padEnd(12) + String(AI_RD[level]).padEnd(5) +
    (delta >= 0 ? '+' : '') + delta.toFixed(2)
  );
});
console.log('\nJSON:');
console.log(JSON.stringify(result, null, 2));
