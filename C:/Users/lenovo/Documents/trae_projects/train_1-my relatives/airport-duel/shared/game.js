/* 游戏核心逻辑：出题、计分、答案匹配、AI 对手（前后端共享） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./airports'));
  else root.AirportGame = factory(root.AirportData);
})(typeof self !== 'undefined' ? self : this, function (Data) {
  const ROUND_MS = 15000;
  const QUESTIONS_PER_MATCH = 10;

  function randInt(n, rng) { return Math.floor((rng || Math.random)() * n); }
  function shuffle(list, rng) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = randInt(i + 1, rng);
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }
  function sample(list, n, rng) { return shuffle(list, rng).slice(0, n); }

  function brief(a) {
    return {
      code: a.code, name: a.name, short: a.short, city: a.city,
      province: a.province, country: a.country, fact: a.fact,
      tier: a.tier, intl: !!a.intl
    };
  }

  /**
   * 生成一局题目
   * @param {number} count 题目数量
   * @param {object} cfg { difficulty: 'easy'|'normal'|'hard', tierMax: 1|2|3 }
   */
  function makeQuestions(count, cfg) {
    cfg = cfg || {};
    const difficulty = cfg.difficulty || 'normal';
    const maxTier = cfg.tierMax || (difficulty === 'easy' ? 1 : difficulty === 'normal' ? 2 : 3);
    const pool = Data.airports.filter(function (a) { return a.tier <= maxTier; });
    const domestic = pool.filter(function (a) { return !a.intl; });
    const intl = pool.filter(function (a) { return !!a.intl; });
    // 以中国机场为主，约 22% 的题目为世界知名机场
    const intlTarget = Math.round(count * 0.22);
    const chosenIntl = sample(intl, Math.min(intlTarget, intl.length));
    const chosenDom = sample(domestic, Math.min(count - chosenIntl.length, domestic.length));
    const chosen = shuffle(chosenDom.concat(chosenIntl));

    return chosen.map(function (answer) {
      const distractors = [];
      const used = { [answer.code]: true };
      function add(list) {
        for (const a of list) {
          if (distractors.length >= 3) break;
          if (!used[a.code]) { used[a.code] = true; distractors.push(a); }
        }
      }
      // 干扰项优先与正确答案同城/同省（国际机场则同国），并保持国内/国际分组一致
      const sameGroup = pool.filter(function (a) { return !!a.intl === !!answer.intl; });
      if (difficulty === 'hard') add(sameGroup.filter(function (a) { return a.city === answer.city; }));
      add(sameGroup.filter(function (a) { return a.province === answer.province; }));
      if (difficulty === 'normal' || difficulty === 'hard') add(sameGroup.filter(function (a) { return a.tier === answer.tier; }));
      add(sameGroup);
      add(pool);
      add(Data.airports);

      const options = shuffle([answer].concat(distractors.slice(0, 3)));
      return {
        code: answer.code,
        answer: brief(answer),
        options: options.map(brief),
        province: answer.province,
        tier: answer.tier,
        intl: !!answer.intl,
        roundMs: ROUND_MS
      };
    });
  }

  function scoreFor(elapsedMs, streakBefore, maxMs, firstBonus) {
    const t = Math.max(0, Math.min(1, elapsedMs / (maxMs || ROUND_MS)));
    const speed = Math.round(80 * (1 - t));
    const streak = Math.min(60, Math.max(0, streakBefore) * 20);
    return 100 + speed + streak + (firstBonus ? 20 : 0);
  }

  function normalize(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/[\s·•\-_()（）【】\[\],，。/]/g, '')
      .replace(/(中华人民共和国|国际机场|国际|机场|民用|航空|市|省|自治区|特别行政区)/g, '');
  }

  /** 输入文字是否命中该机场（支持全称、简称、城市、别称） */
  function matchAnswer(input, airport) {
    const x = normalize(input);
    if (!x) return false;
    return airport.aliases.some(function (alias) {
      const y = normalize(alias);
      return y && x === y;
    });
  }

  /** AI 对手作答 */
  function botAnswer(question, level) {
    const cfg = {
      rookie: { acc: 0.52, min: 3200, max: 11500 },
      pilot:  { acc: 0.76, min: 2200, max: 8200 },
      captain:{ acc: 0.91, min: 1300, max: 5200 },
      ace:    { acc: 0.97, min: 900,  max: 3400 }
    }[level] || { acc: 0.76, min: 2200, max: 8200 };
    const elapsed = Math.round(cfg.min + Math.random() * (cfg.max - cfg.min));
    const correct = Math.random() < cfg.acc;
    if (correct) return { code: question.code, correct: true, elapsedMs: elapsed };
    const wrongs = question.options.filter(function (o) { return o.code !== question.code; });
    return { code: wrongs[randInt(wrongs.length)].code, correct: false, elapsedMs: elapsed };
  }

  return {
    ROUND_MS: ROUND_MS,
    QUESTIONS_PER_MATCH: QUESTIONS_PER_MATCH,
    makeQuestions: makeQuestions,
    scoreFor: scoreFor,
    matchAnswer: matchAnswer,
    botAnswer: botAnswer,
    normalize: normalize,
    shuffle: shuffle
  };
});
