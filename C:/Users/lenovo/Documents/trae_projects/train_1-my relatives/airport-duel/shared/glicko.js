/* Glicko-2 评分系统（前后端共享）
 * 严格实现 Mark E. Glickman《Example of the Glicko-2 system》的标准算法：
 *   1. 原始值 → Glicko-2 刻度（÷173.7178，中心 1500）
 *   2. g(φ)、E(μ,μj,φj)、v、Δ
 *   3. 用 Illinois 算法迭代求解新的 volatility σ'
 *   4. 更新 φ*、φ'、μ' → 回到原始刻度
 * 不做任何 "Elo + 固定 K" 的简化。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AirportGlicko = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const SCALE = 173.7178;   // 400 / ln(10)
  const CENTER = 1500;      // 初始 Rating
  const TAU = 0.5;          // 限制 volatility 随时间变化的约束量（Glickman 建议 0.3~1.2）
  const EPSILON = 0.000001; // Illinois 算法收敛阈值
  const RD_MIN = 30;        // RD 下限，避免老玩家 RD 过小导致对局几乎不影响分数
  const RD_MAX = 350;       // RD 上限
  const PROVISIONAL_RD = 110; // RD > 110 视为「适应期 / Provisional」

  const DEFAULT_RATING = 1500;
  const DEFAULT_RD = 350;
  const DEFAULT_VOLATILITY = 0.06;

  function g(phi) {
    return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
  }
  function expected(mu, muJ, phiJ) {
    return 1 / (1 + Math.exp(-g(phiJ) * (mu - muJ)));
  }

  /* 单步更新。
   * player: { rating, rd, volatility }
   * results: [{ rating, rd, score }]  score: 1 胜 / 0.5 平 / 0 负
   * 返回: { rating, rd, volatility, delta, expected, score }
   */
  function updatePlayer(player, results, options) {
    const opts = options || {};
    const tau = typeof opts.tau === 'number' ? opts.tau : TAU;
    const r = num(player && player.rating, DEFAULT_RATING);
    const rd = clamp(num(player && player.rd, DEFAULT_RD), RD_MIN, RD_MAX);
    const sigma = num(player && player.volatility, DEFAULT_VOLATILITY);
    const list = (results || []).filter(function (x) { return x && isFinite(Number(x.rating)); });

    // 没有对手（例如对局作废）：只让 RD 随时间增长
    if (!list.length) {
      const phi = rd / SCALE;
      const phiStar = Math.sqrt(phi * phi + sigma * sigma);
      return {
        rating: r, rd: clamp(phiStar * SCALE, RD_MIN, RD_MAX), volatility: sigma,
        delta: 0, expected: null, score: null
      };
    }

    const mu = (r - CENTER) / SCALE;
    const phi = rd / SCALE;

    let vInv = 0;   // Σ g(φj)² E (1-E)
    let dSum = 0;   // Σ g(φj) (s_j - E_j)
    let expSum = 0;
    let scoreSum = 0;
    list.forEach(function (item) {
      const muJ = (Number(item.rating) - CENTER) / SCALE;
      const phiJ = clamp(num(item.rd, DEFAULT_RD), RD_MIN, RD_MAX) / SCALE;
      const s = clamp(num(item.score, 0.5), 0, 1);
      const gPhi = g(phiJ);
      const e = expected(mu, muJ, phiJ);
      vInv += gPhi * gPhi * e * (1 - e);
      dSum += gPhi * (s - e);
      expSum += e;
      scoreSum += s;
    });
    const v = 1 / vInv;
    const delta = v * dSum;

    // ---- 求解新的 volatility（Illinois 算法） ----
    const a = Math.log(sigma * sigma);
    function f(x) {
      const ex = Math.exp(x);
      const d2 = delta * delta;
      const num1 = ex * (d2 - phi * phi - v - ex);
      const den1 = 2 * Math.pow(phi * phi + v + ex, 2);
      return (num1 / den1) - ((x - a) / (tau * tau));
    }
    let A = a;
    let B;
    if (delta * delta > phi * phi + v) {
      B = Math.log(delta * delta - phi * phi - v);
    } else {
      let k = 1;
      while (f(a - k * tau) < 0 && k < 100) k += 1;
      B = a - k * tau;
    }
    let fA = f(A);
    let fB = f(B);
    let guard = 0;
    while (Math.abs(B - A) > EPSILON && guard < 1000) {
      guard += 1;
      const C = A + ((A - B) * fA) / (fB - fA);
      const fC = f(C);
      if (fC * fB <= 0) { A = B; fA = fB; }
      else { fA = fA / 2; }
      B = C; fB = fC;
    }
    const sigmaNew = Math.exp(A / 2);

    // ---- 更新评分与不确定度 ----
    const phiStar = Math.sqrt(phi * phi + sigmaNew * sigmaNew);
    const phiNew = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
    const muNew = mu + phiNew * phiNew * dSum;

    const out = {
      rating: round2(muNew * SCALE + CENTER),
      rd: round2(clamp(phiNew * SCALE, RD_MIN, RD_MAX)),
      volatility: Number(sigmaNew.toFixed(6)),
      delta: round2((muNew - mu) * SCALE),
      expected: round4(expSum / list.length),
      score: round4(scoreSum / list.length)
    };
    return out;
  }

  /* 一段时间未对局：只让 RD 增长（不打分） */
  function decayRd(player, periods) {
    const rd = clamp(num(player && player.rd, DEFAULT_RD), RD_MIN, RD_MAX);
    const phi = rd / SCALE;
    const sigma = num(player && player.volatility, DEFAULT_VOLATILITY);
    const n = Math.max(1, Number(periods) || 1);
    const phiStar = Math.sqrt(phi * phi + sigma * sigma * n);
    return round2(clamp(phiStar * SCALE, RD_MIN, RD_MAX));
  }

  /* 胜率期望：用于「挑战提示」等展示 */
  function winExpectation(a, b) {
    const muA = (num(a && a.rating, DEFAULT_RATING) - CENTER) / SCALE;
    const muB = (num(b && b.rating, DEFAULT_RATING) - CENTER) / SCALE;
    const phiB = clamp(num(b && b.rd, DEFAULT_RD), RD_MIN, RD_MAX) / SCALE;
    return expected(muA, muB, phiB);
  }

  function provisional(rd) { return num(rd, DEFAULT_RD) > PROVISIONAL_RD; }
  function num(v, d) { const n = Number(v); return isFinite(n) ? n : d; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function round2(v) { return Math.round(v * 100) / 100; }
  function round4(v) { return Math.round(v * 10000) / 10000; }

  /* 展示用：整数 Rating */
  function displayRating(r) { return Math.round(num(r, DEFAULT_RATING)); }

  return {
    SCALE: SCALE, CENTER: CENTER, TAU: TAU,
    RD_MIN: RD_MIN, RD_MAX: RD_MAX, PROVISIONAL_RD: PROVISIONAL_RD,
    DEFAULT_RATING: DEFAULT_RATING, DEFAULT_RD: DEFAULT_RD, DEFAULT_VOLATILITY: DEFAULT_VOLATILITY,
    g: g, expected: expected,
    updatePlayer: updatePlayer,
    decayRd: decayRd,
    winExpectation: winExpectation,
    provisional: provisional,
    displayRating: displayRating,
    newPlayer: function () {
      return { rating: DEFAULT_RATING, rd: DEFAULT_RD, volatility: DEFAULT_VOLATILITY };
    }
  };
});
