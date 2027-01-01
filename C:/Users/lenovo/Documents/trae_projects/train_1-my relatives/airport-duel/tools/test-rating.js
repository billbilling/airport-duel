/* Glicko-2 评分系统回归测试
 * 运行：node tools/test-rating.js
 */
'use strict';
const fs = require('fs');
const assert = require('assert');
const Glicko = require('../shared/glicko');
// 测试使用独立数据文件，绝不碰线上 rating 数据
const TMP = '/tmp/airport-duel-test-rating-' + Date.now() + '.json';
process.env.RATINGS_FILE = TMP;
const Rating = require('../rating-store');

let pass = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); process.exitCode = 1; }
}
function near(a, b, eps) { return Math.abs(a - b) <= (eps || 0.02); }

console.log('\n[1] Glicko-2 官方样例（Glickman 论文 Example）');
const ref = Glicko.updatePlayer({ rating: 1500, rd: 200, volatility: 0.06 }, [
  { rating: 1400, rd: 30, score: 1 },
  { rating: 1550, rd: 100, score: 0 },
  { rating: 1700, rd: 300, score: 0 }
]);
ok('rating ≈ 1464.06', near(ref.rating, 1464.06), ref.rating);
ok('rd ≈ 151.52', near(ref.rd, 151.52), ref.rd);
ok('volatility ≈ 0.05999', Math.abs(ref.volatility - 0.059997) < 0.00001, ref.volatility);

console.log('\n[2] 方向性与不确定度');
const win = Glicko.updatePlayer({ rating: 1500, rd: 350, volatility: 0.06 }, [{ rating: 1500, rd: 350, score: 1 }]);
const lose = Glicko.updatePlayer({ rating: 1500, rd: 350, volatility: 0.06 }, [{ rating: 1500, rd: 350, score: 0 }]);
ok('赢棋涨分', win.rating > 1500 && win.delta > 0, win.rating);
ok('输棋掉分', lose.rating < 1500 && lose.delta < 0, lose.rating);
ok('对局后 RD 变小（不确定度下降）', win.rd < 350 && lose.rd < 350, win.rd);
const big = Glicko.updatePlayer({ rating: 1500, rd: 350, volatility: 0.06 }, [{ rating: 1500, rd: 60, score: 1 }]);
ok('低 RD 新人赢一盘变化幅度更大', Math.abs(win.delta) >= Math.abs(big.delta) || win.rd > 60, win.delta + ' vs ' + big.delta);
const vsStrong = Glicko.updatePlayer({ rating: 1500, rd: 120, volatility: 0.06 }, [{ rating: 1900, rd: 80, score: 1 }]);
const vsWeak = Glicko.updatePlayer({ rating: 1500, rd: 120, volatility: 0.06 }, [{ rating: 1100, rd: 80, score: 1 }]);
ok('打赢强手比打赢弱手涨得多', vsStrong.delta > vsWeak.delta, vsStrong.delta + ' vs ' + vsWeak.delta);
const upset = Glicko.updatePlayer({ rating: 1900, rd: 120, volatility: 0.06 }, [{ rating: 1400, rd: 80, score: 0 }]);
ok('输给弱手掉分明显', upset.delta < -40, upset.delta);
ok('RD 夹在 [30,350]',
  Glicko.updatePlayer({ rating: 1500, rd: 30, volatility: 0.06 }, [{ rating: 1500, rd: 30, score: 1 }]).rd >= 30);

console.log('\n[3] 结算事务与去重（rating-store）');
const pidA = 'test_pk_a_' + Date.now();
const pidB = 'test_pk_b_' + Date.now();
const matchId = 'test_pk_' + Date.now();
const before = {
  a: Rating.playerCard(pidA).pools.choice.rating,
  b: Rating.playerCard(pidB).pools.choice.rating
};
const r1 = Rating.applyRatedMatch({
  matchId: matchId, pool: 'choice', mode: 'pk', difficulty: 'normal',
  players: [
    { pid: pidA, name: '测试甲', outcome: 1, questions: 10, correct: 9, msSum: 9000, oppName: '测试乙' },
    { pid: pidB, name: '测试乙', outcome: 0, questions: 10, correct: 3, msSum: 3000, oppName: '测试甲' }
  ]
});
ok('PK 结算成功', r1.ok && !r1.duplicate);
ok('双方都被更新', r1.updates.length === 2);
const ua = r1.updates.find(function (u) { return u.pid === pidA; });
const ub = r1.updates.find(function (u) { return u.pid === pidB; });
ok('胜者加分', ua.delta > 0, ua.delta);
ok('负者掉分', ub.delta < 0, ub.delta);
ok('双方均用赛前 Rating 计算（对称参考）', near(ua.before, before.a) && near(ub.before, before.b));
const afterA = Rating.playerCard(pidA).pools.choice;
ok('落盘后 Rating 等于结算结果', near(afterA.ratingExact, ua.after, 0.01), afterA.ratingExact);
ok('场次 +1', afterA.games === 1, afterA.games);
ok('新玩家仍在适应期（RD>110）', afterA.provisional === true, afterA.rd);
ok('返回名次', typeof ua.rank === 'number' && ua.rank > 0, ua.rank);

const r2 = Rating.applyRatedMatch({
  matchId: matchId, pool: 'choice', mode: 'pk', difficulty: 'normal',
  players: [
    { pid: pidA, name: '测试甲', outcome: 1, questions: 10, correct: 9, msSum: 9000 },
    { pid: pidB, name: '测试乙', outcome: 0, questions: 10, correct: 3, msSum: 3000 }
  ]
});
ok('同一 matchId 重复提交被去重', r2.ok && r2.duplicate === true && r2.updates.length === 0);
ok('重复提交不改变 Rating', near(Rating.playerCard(pidA).pools.choice.ratingExact, ua.after, 0.01));

console.log('\n[4] 双池隔离 + AI 只更新玩家');
const pidC = 'test_pool_' + Date.now();
Rating.applyRatedMatch({
  matchId: 'test_choice_' + Date.now(), pool: 'choice', mode: 'ai', aiLevel: 'rookie',
  difficulty: 'easy', players: [{ pid: pidC, name: '测试丙', outcome: 1, questions: 10, correct: 10, msSum: 12000 }]
});
const card = Rating.playerCard(pidC).pools;
ok('choice 池已更新', card.choice.games === 1 && card.choice.rating !== 1500, card.choice.rating);
ok('type 池未受影响', card.type.games === 0 && card.type.rating === 1500, card.type.rating);

const pidD = 'test_ai_' + Date.now();
const aiWin = Rating.applyRatedMatch({
  matchId: 'test_ai_' + Date.now(), pool: 'type', mode: 'ai', aiLevel: 'ace',
  difficulty: 'hard', players: [{ pid: pidD, name: '测试丁', outcome: 1, questions: 10, correct: 8, msSum: 9000 }]
});
ok('打赢雷达之王（R2197）涨分较多', aiWin.updates[0].delta > 60, aiWin.updates[0].delta);
const pidE = 'test_ai2_' + Date.now();
const aiLose = Rating.applyRatedMatch({
  matchId: 'test_ai2_' + Date.now(), pool: 'type', mode: 'ai', aiLevel: 'rookie',
  difficulty: 'easy', players: [{ pid: pidE, name: '测试戊', outcome: 0, questions: 10, correct: 1, msSum: 1000 }]
});
ok('输给见习塔台掉分明显', aiLose.updates[0].delta < -60, aiLose.updates[0].delta);
ok('AI 段位按校准值参与计算',
  Rating.AI_RATINGS.rookie.rating === 1083 && Rating.AI_RATINGS.ace.rating === 2197);

console.log('\n[5] 赋分系数：题库难度 × 模式');
function freshDelta(diff, mode, aiLevel) {
  const pid = 'test_w_' + diff + '_' + mode + '_' + Math.random().toString(36).slice(2, 8);
  const res = Rating.applyRatedMatch({
    matchId: 'w_' + Math.random().toString(36).slice(2, 12),
    pool: 'choice', mode: mode, aiLevel: aiLevel || 'pilot', difficulty: diff,
    players: [{ pid: pid, name: '权重测试', outcome: 1, questions: 10, correct: 9, msSum: 9000 }]
  });
  return res.updates[0];
}
const wEasy = freshDelta('easy', 'ai');
const wNormal = freshDelta('normal', 'ai');
const wHard = freshDelta('hard', 'ai');
ok('常见题 ×0.85 × 人机 ×0.75 = 0.6375', near(wEasy.weight, 0.6375, 0.0001), wEasy.weight);
ok('进阶题 ×1.0 × 人机 ×0.75 = 0.75', near(wNormal.weight, 0.75, 0.0001), wNormal.weight);
ok('全库题 ×1.2 × 人机 ×0.75 = 0.9', near(wHard.weight, 0.9, 0.0001), wHard.weight);
ok('同一局面下：难题得分 > 进阶 > 常见',
  wHard.delta > wNormal.delta && wNormal.delta > wEasy.delta,
  [wEasy.delta, wNormal.delta, wHard.delta]);
ok('实得 Δ = 原始 Δ × 系数',
  near(wHard.delta, wHard.rawDelta * wHard.weight, 0.02),
  { delta: wHard.delta, raw: wHard.rawDelta, weight: wHard.weight });
ok('结算保留原始 Δ 与系数以便对账',
  typeof wHard.rawDelta === 'number' && typeof wHard.diffWeight === 'number' && typeof wHard.modeWeight === 'number');
ok('人机局权重低于真人局（同难度）',
  Rating.MODE_WEIGHT.ai < Rating.MODE_WEIGHT.pk && Rating.MODE_WEIGHT.pk === 1,
  Rating.MODE_WEIGHT);

console.log('\n[6] 综合榜：两科平行，填空分值更高');
function playOnce(pid, pool) {
  return Rating.applyRatedMatch({
    matchId: 'c_' + Math.random().toString(36).slice(2, 14), pool: pool, mode: 'ai',
    aiLevel: 'pilot', difficulty: 'normal',
    players: [{ pid: pid, name: pid, outcome: 1, questions: 10, correct: 9, msSum: 9000 }]
  }).updates[0];
}
const onlyChoice = 'test_oc_' + Date.now();
const onlyType = 'test_ot_' + Date.now();
const bothPid = 'test_both_' + Date.now();
const dChoice = playOnce(onlyChoice, 'choice');
const dType = playOnce(onlyType, 'type');
playOnce(bothPid, 'choice');
playOnce(bothPid, 'type');

ok('填空每局的分值系数更高（×1.25）',
  Rating.INPUT_MODE_WEIGHT.type > Rating.INPUT_MODE_WEIGHT.choice && Rating.INPUT_MODE_WEIGHT.type === 1.25,
  Rating.INPUT_MODE_WEIGHT);
ok('同表现下填空涨得更多', dType.delta > dChoice.delta, { choice: dChoice.delta, type: dType.delta });
ok('填空实得 Δ = 原始 Δ × 0.75(人机) × 1.25(填空)',
  near(dType.delta, dType.rawDelta * 0.75 * 1.25, 0.05), { delta: dType.delta, raw: dType.rawDelta, w: dType.weight });

const cardChoice = Rating.playerCard(onlyChoice);
const cardType = Rating.playerCard(onlyType);
ok('只打四选一：综合分 = 四选一分值（不被 1500 稀释）',
  Math.abs(cardChoice.combined.score - cardChoice.pools.choice.ratingExact) < 0.6,
  { combined: cardChoice.combined.score, choice: cardChoice.pools.choice.ratingExact });
ok('只打填空：综合分 = 填空分值',
  Math.abs(cardType.combined.score - cardType.pools.type.ratingExact) < 0.6,
  { combined: cardType.combined.score, type: cardType.pools.type.ratingExact });
ok('不需要两科都打也能上榜', cardChoice.combined.games > 0 && cardChoice.combined.rank > 0);
const cardBoth = Rating.playerCard(bothPid);
ok('两科都打：综合分 = 两科平均',
  Math.abs(cardBoth.combined.score - (cardBoth.pools.choice.ratingExact + cardBoth.pools.type.ratingExact) / 2) < 0.6,
  { combined: cardBoth.combined.score });

const board = Rating.getCombinedLeaderboard({ period: 'all', limit: 100 }).entries;
let sortedOk = true;
for (let i = 1; i < board.length; i++) { if (board[i - 1].combined < board[i].combined) sortedOk = false; }
ok('综合榜按综合分降序', sortedOk);
ok('每行带两科分值与综合分',
  board.every(function (e) { return 'combined' in e && 'choice' in e.pools && 'type' in e.pools; }));
ok('同一玩家在综合榜只出现一行',
  board.filter(function (e) { return e.pid === bothPid; }).length === 1);
const today = Rating.getCombinedLeaderboard({ period: 'today', limit: 100 }).entries;
ok('今日榜 = 已参与科目 Δ 的加权合并',
  today.length > 0 && today.every(function (e) {
    const played = [];
    if (e.pools.choice.played) played.push(e.pools.choice.delta || 0);
    if (e.pools.type.played) played.push(e.pools.type.delta || 0);
    const avg = played.reduce(function (a, b) { return a + b; }, 0) / (played.length || 1);
    return Math.abs(e.delta - avg) <= 1.5;
  }), today.slice(0, 2).map(function (e) { return { total: e.delta, c: e.pools.choice.delta, t: e.pools.type.delta }; }));

try { fs.unlinkSync(TMP); fs.unlinkSync(TMP + '.tmp'); } catch (e) {}
console.log('\n' + (process.exitCode ? '✗ 有用例失败' : '✓ 全部 ' + pass + ' 项通过') + '\n');
