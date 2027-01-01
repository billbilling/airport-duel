(function () {
  'use strict';
  const Data = window.AirportData;
  const Game = window.AirportGame;
  const $ = function (id) { return document.getElementById(id); };

  const AVATARS = ['✈️', '🛩️', '🛫', '🧭', '🛰️', '🎯', '🌤️', '🗼'];
  const DEMO = ['PEK', 'PVG', 'CAN', 'CTU', 'TFU', 'LXA', 'SYX', 'URC', 'LHR', 'SIN', 'HND', 'JFK', 'DXB', 'HKG'];
  const LEVELS = {
    rookie:  { name: '见习塔台', difficulty: 'easy',   emoji: '🛩️' },
    pilot:   { name: '航线机长', difficulty: 'normal', emoji: '✈️' },
    captain: { name: '王牌机长', difficulty: 'hard',   emoji: '🛫' },
    ace:     { name: '雷达之王', difficulty: 'hard',   emoji: '🛰️' }
  };
  const MODE_LABEL = { pk: '联机 PK', ai: '人机对抗', solo: '单人练习' };
  const POOL_LABEL = { choice: '四选一', type: '填空' };
  const AI_LEVEL_KEYS = ['rookie', 'pilot', 'captain', 'ace'];

  const S = {
    profile: { id: '', name: '飞行员', avatar: '✈️' },
    tierMax: 2, inputMode: 'choice', aiLevel: 'pilot', sound: true,
    ws: null, connected: false, screen: 'lobby', game: null,
    scope: 'all', modalCb: null, modalAvatar: null, reconnectTimer: null
  };

  /* ---------------- 工具 ---------------- */
  function genPid() {
    const chars = 'abcdef0123456789';
    let out = 'u_';
    for (let i = 0; i < 12; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
  }
  function loadLocal() {
    try {
      const d = JSON.parse(localStorage.getItem('airport_duel_v1') || '{}');
      S.profile.id = d.pid && /^[A-Za-z0-9_-]{4,32}$/.test(d.pid) ? d.pid : genPid();
      if (d.name) S.profile.name = d.name;
      if (d.avatar) S.profile.avatar = d.avatar;
      if (d.tierMax) S.tierMax = d.tierMax;
      if (d.inputMode) S.inputMode = d.inputMode;
      if (d.aiLevel) S.aiLevel = d.aiLevel;
      if (typeof d.sound === 'boolean') S.sound = d.sound;
    } catch (e) {}
  }
  function saveLocal() {
    try {
      localStorage.setItem('airport_duel_v1', JSON.stringify({
        pid: S.profile.id, name: S.profile.name, avatar: S.profile.avatar, tierMax: S.tierMax,
        inputMode: S.inputMode, aiLevel: S.aiLevel, sound: S.sound
      }));
    } catch (e) {}
  }
  function showScreen(name) {
    S.screen = name;
    document.querySelectorAll('.screen').forEach(function (s) {
      s.classList.toggle('active', s.id === 'screen-' + name);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function toast(msg) {
    let t = $('toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'toast';
      Object.assign(t.style, {
        position: 'fixed', left: '50%', bottom: '28px', transform: 'translateX(-50%)', zIndex: 120,
        padding: '11px 20px', borderRadius: '11px', background: 'rgba(13,27,48,.96)',
        border: '1px solid rgba(56,225,255,.4)', boxShadow: '0 12px 40px rgba(0,0,0,.45)',
        fontSize: '13px', fontWeight: '600', color: '#e9f4ff', transition: 'opacity .25s, transform .25s'
      });
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = '1';
    t.style.transform = 'translateX(-50%) translateY(0)';
    clearTimeout(t._h);
    t._h = setTimeout(function () {
      t.style.opacity = '0';
      t.style.transform = 'translateX(-50%) translateY(10px)';
    }, 2600);
  }

  /* ---------------- 音效 ---------------- */
  let actx;
  function tone(freq, dur, type, vol, delay) {
    if (!S.sound) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = type || 'sine';
      o.frequency.value = freq;
      const t0 = actx.currentTime + (delay || 0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(vol || 0.09, t0 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(actx.destination);
      o.start(t0); o.stop(t0 + dur + 0.02);
    } catch (e) {}
  }
  const sfx = {
    right: function () { tone(660, .12, 'sine', .09); tone(990, .18, 'sine', .08, .09); },
    wrong: function () { tone(190, .2, 'sawtooth', .05); tone(140, .24, 'sawtooth', .04, .08); },
    tick:  function () { tone(880, .04, 'square', .025); },
    win:   function () { [523, 659, 784, 1046].forEach(function (f, i) { tone(f, .22, 'triangle', .08, i * .1); }); },
    start: function () { tone(440, .1, 'triangle', .07); tone(660, .15, 'triangle', .07, .1); }
  };

  /* ---------------- 彩带 ---------------- */
  function confetti() {
    const c = $('confetti');
    c.hidden = false;
    c.width = window.innerWidth; c.height = window.innerHeight;
    const ctx = c.getContext('2d');
    const colors = ['#38e1ff', '#ffb547', '#3ee6a8', '#9b8cff', '#ff5c7a', '#ffffff'];
    const parts = Array.from({ length: 110 }, function () {
      return {
        x: Math.random() * c.width, y: -Math.random() * c.height * .5,
        vx: (Math.random() - .5) * 3, vy: 2.2 + Math.random() * 3.4,
        w: 5 + Math.random() * 6, h: 8 + Math.random() * 8,
        rot: Math.random() * 6, vr: (Math.random() - .5) * .18,
        color: colors[Math.floor(Math.random() * colors.length)]
      };
    });
    const start = performance.now();
    function frame(now) {
      ctx.clearRect(0, 0, c.width, c.height);
      parts.forEach(function (p) {
        p.x += p.vx; p.y += p.vy; p.rot += p.vr;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
        ctx.fillStyle = p.color; ctx.globalAlpha = Math.max(0, 1 - (now - start) / 3600);
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); ctx.restore();
      });
      if (now - start < 3600) requestAnimationFrame(frame);
      else { c.hidden = true; ctx.clearRect(0, 0, c.width, c.height); }
    }
    requestAnimationFrame(frame);
  }

  /* ---------------- WebSocket ---------------- */
  function wsSend(obj) {
    if (S.ws && S.ws.readyState === WebSocket.OPEN) {
      S.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }
  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try { ws = new WebSocket(proto + '//' + location.host + '/ws'); }
    catch (e) { scheduleReconnect(); return; }
    S.ws = ws;
    ws.onopen = function () {
      S.connected = true;
      $('wsStatus').classList.remove('off');
      $('wsStatusText').textContent = '已连接';
      wsSend({ t: 'hello', pid: S.profile.id, name: S.profile.name, avatar: S.profile.avatar });
      clearTimeout(S.reconnectTimer);
    };
    ws.onmessage = function (ev) {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      handleWs(m);
    };
    ws.onclose = function () {
      S.connected = false;
      $('wsStatus').classList.add('off');
      $('wsStatusText').textContent = '重连中…';
      scheduleReconnect();
    };
    ws.onerror = function () {};
  }
  function scheduleReconnect() {
    clearTimeout(S.reconnectTimer);
    S.reconnectTimer = setTimeout(connectWs, 2200);
  }
  setInterval(function () { if (S.connected) wsSend({ t: 'ping' }); }, 20000);

  function handleWs(m) {
    switch (m.t) {
      case 'welcome':
        // welcome 早于 hello 返回，此时服务端还没收到我们的 pid；本地已持久化时以本地为准
        if (!S.profile.id && m.pid) S.profile.id = m.pid;
        loadMyRating();
        $('onlineCount').textContent = m.online;
        break;
      case 'presence':
        $('onlineCount').textContent = m.online;
        break;
      case 'profile':
        S.profile.name = m.name; S.profile.avatar = m.avatar;
        if (m.pid) S.profile.id = m.pid;   // 服务端回显的权威身份
        renderProfile(); saveLocal(); loadMyRating();
        break;
      case 'queue':
        $('queueSub').textContent = m.message || '正在匹配…';
        showScreen('queue');
        break;
      case 'room':
        $('roomCode').textContent = m.code;
        $('seat1Avatar').textContent = m.you.avatar;
        $('seat1Name').textContent = m.you.name + '（你）';
        $('seat2').classList.remove('filled');
        $('seat2').querySelector('.seat-avatar').textContent = '?';
        $('seat2').querySelector('b').textContent = '等待对手';
        $('seat2').querySelector('small').textContent = '分享房间号邀请';
        $('roomSub').textContent = '两人到齐后自动开始 10 题对决';
        showScreen('room');
        break;
      case 'room_update':
        $('seat2').classList.add('filled');
        $('seat2').querySelector('.seat-avatar').textContent = m.opponent.avatar;
        $('seat2').querySelector('b').textContent = m.opponent.name;
        $('seat2').querySelector('small').textContent = '已就位，即将起飞…';
        $('roomSub').textContent = '对手已加入，比赛马上开始！';
        break;
      case 'match_start':
        beginGame(m.ai ? 'ai' : 'pk', m);
        break;
      case 'question':
        onPkQuestion(m);
        break;
      case 'answer_ack':
        onPkAck(m);
        break;
      case 'opponent_progress':
        if (S.game && S.game.index === m.index) setStatus('opp', '已作答 ✓', 'answered');
        break;
      case 'round_result':
        onPkRoundResult(m);
        break;
      case 'match_end':
        onPkMatchEnd(m);
        break;
      case 'emote':
        showEmote(m.emoji, m.from);
        break;
      case 'opponent_left':
        toast('对手已离开房间');
        stopGame(); showScreen('lobby');
        break;
      case 'left_room':
        stopGame(); showScreen('lobby');
        break;
      case 'error':
        toast(m.message || '操作失败');
        break;
    }
  }

  /* ---------------- 游戏核心 ---------------- */
  function beginGame(mode, payload) {
    stopGame();
    const g = {
      mode: mode,                 // 'pk' | 'ai' —— 两种模式都由服务端出题、计时、判分
      online: true,
      index: 0, total: Game.QUESTIONS_PER_MATCH,
      questions: [], currentQ: null,
      me: { name: S.profile.name, avatar: S.profile.avatar, score: 0, streak: 0, results: [] },
      opp: {
        name: payload ? payload.opponent.name : '对手',
        avatar: payload ? payload.opponent.avatar : '🎯',
        score: 0, streak: 0, results: []
      },
      locked: false, startTime: 0, myAnswer: null, oppAnswer: null,
      roundMs: Game.ROUND_MS, botTimer: null, nextTimer: null, tickTimer: null, ddTimer: null
    };
    S.game = g;
    S.lastMode = mode;
    g.me.id = S.profile.id;
    $('gameModeBadge').textContent = mode === 'pk'
      ? '⚡ 联机 PK'
      : '🤖 人机对抗 · ' + (payload && payload.ai ? payload.ai.name : LEVELS[S.aiLevel].name);
    $('emoteBar').style.display = mode === 'pk' ? 'flex' : 'none';
    $('hintChip').style.display = S.tierMax === 3 ? 'none' : 'inline-flex';
    renderScores();
    renderProgress();
    showScreen('game');
    sfx.start();
  }

  // 人机对局也交给服务端：只上报“我选了什么”，分数由服务器算
  function startAiMatch() {
    stopGame();
    if (!S.connected) { toast('连接失败，请稍候重试'); return; }
    $('queueSub').textContent = '正在载入 AI 机长…';
    showScreen('queue');
    wsSend({ t: 'ai_start', aiLevel: S.aiLevel, tierMax: S.tierMax, inputMode: S.inputMode });
  }

  function currentQuestion() {
    const g = S.game;
    if (!g) return null;
    // 所有模式都由服务端下发题目，客户端不再自己生成题库
    return g.currentQ || null;
  }

  function renderProgress() {
    const g = S.game;
    const dots = $('progressDots');
    dots.innerHTML = '';
    for (let i = 0; i < g.total; i++) {
      const d = document.createElement('i');
      if (i < g.index) d.className = 'done';
      else if (i === g.index) d.className = 'current';
      dots.appendChild(d);
    }
    $('questionCounter').textContent = '第 ' + (g.index + 1) + ' / ' + g.total + ' 题';
  }

  function renderScores() {
    const g = S.game;
    if (!g) return;
    $('meCardName').textContent = g.me.name;
    $('meCardAvatar').textContent = g.me.avatar;
    $('oppCardName').textContent = g.opp.name;
    $('oppCardAvatar').textContent = g.opp.avatar;
    $('meScore').textContent = g.me.score;
    $('oppScore').textContent = g.opp.score;
    $('meStreak').textContent = g.me.streak > 1 ? '🔥 连对 ' + g.me.streak : '';
    $('oppStreak').textContent = g.opp.streak > 1 ? '🔥 连对 ' + g.opp.streak : '';
    const sum = Math.max(1, g.me.score + g.opp.score);
    $('meBar').style.width = Math.max(6, g.me.score / sum * 100) + '%';
    $('oppBar').style.width = Math.max(6, g.opp.score / sum * 100) + '%';
  }
  function setStatus(who, text, cls) {
    const e = $(who === 'me' ? 'meStatus' : 'oppStatus');
    e.textContent = text;
    e.className = 'pc-status' + (cls ? ' ' + cls : '');
  }

  function placeLabel(o) {
    if (o.intl) return o.city === o.country ? o.country : o.city + ' · ' + o.country;
    const p = o.province || '';
    if (p === o.city || p === o.city + '市') return p;
    return o.city + ' · ' + p;
  }

  function showQuestion(q) {
    const g = S.game;
    if (!g || !q) return;
    stopNextCountdown();
    g.locked = false;
    g.roundEnded = false;
    g.myAnswer = null;
    g.oppAnswer = null;
    g.startTime = performance.now();
    g.lastTick = Math.ceil(g.roundMs / 1000);

    $('roundPanel').hidden = true;
    $('questionStage').hidden = false;
    $('hintChip').innerHTML = (q.intl ? '🌐 线索：' : '📍 线索：') + '<b id="hintProvince"></b>';
    $('hintProvince').textContent = q.province;
    $('qPrompt').innerHTML = '这是哪座机场？<small>根据三字码抢答，越快得分越高</small>';
    renderProgress();
    renderScores();
    setStatus('me', '思考中', '');
    setStatus('opp', '思考中', '');

    const tiles = $('codeTiles').querySelectorAll('.tile');
    q.code.split('').forEach(function (ch, i) {
      const span = tiles[i].querySelector('span');
      span.textContent = ch;
      tiles[i].classList.remove('flip');
      void tiles[i].offsetWidth;
      tiles[i].classList.add('flip');
    });

    renderAnswerArea(q);
    startTimer();
  }

  function renderAnswerArea(q) {
    const area = $('answerArea');
    area.innerHTML = '';
    if (S.inputMode === 'choice') {
      const grid = document.createElement('div');
      grid.className = 'options-grid';
      q.options.forEach(function (o, i) {
        const b = document.createElement('button');
        b.className = 'opt';
        b.dataset.code = o.code;
        b.innerHTML = '<span class="key">' + 'ABCD'[i] + '</span><span class="txt"><b>' + o.name + '</b><small>' + placeLabel(o) + '</small></span>';
        b.addEventListener('click', function () { submitAnswer(o.code); });
        grid.appendChild(b);
      });
      area.appendChild(grid);
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'type-area';
      const inp = document.createElement('input');
      inp.id = 'typeInput';
      inp.placeholder = '输入机场名、城市或英文，如「浦东」';
      inp.autocomplete = 'off';
      const btn = document.createElement('button');
      btn.className = 'btn btn-primary';
      btn.textContent = '提交';
      function go() {
        const text = inp.value.trim();
        if (!text) return;
        const hits = q.options.filter(function (o) { return Game.matchAnswer(text, Data.byCode[o.code]); });
        const fb = $('typeFeedback');
        if (hits.length > 1) {
          if (fb) {
            fb.textContent = '✗ 匹配到多座机场：' + hits.map(function (o) { return o.short; }).join(' / ') + '，请写得更具体';
            fb.className = 'type-feedback bad';
          }
          return;
        }
        submitAnswer(hits.length === 1 ? hits[0].code : null, text);
      }
      btn.addEventListener('click', go);
      inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
      wrap.appendChild(inp); wrap.appendChild(btn);
      area.appendChild(wrap);
      const tip = document.createElement('div');
      tip.className = 'type-tip';
      tip.textContent = '支持全称 / 简称 / 城市 / 英文名，例如「北京首都」「希思罗」「Heathrow」';
      area.appendChild(tip);
      const fb = document.createElement('div');
      fb.className = 'type-feedback';
      fb.id = 'typeFeedback';
      area.appendChild(fb);
      setTimeout(function () { inp.focus(); }, 60);
    }
  }

  function startTimer() {
    const g = S.game;
    clearInterval(g.tickTimer);
    g.tickTimer = setInterval(function () {
      if (S.game !== g || !g.startTime) return;
      const left = Math.max(0, g.roundMs - (performance.now() - g.startTime));
      $('timerFill').style.width = (left / g.roundMs * 100) + '%';
      $('timerFill').classList.toggle('warn', left < 5000);
      $('timerText').textContent = (left / 1000).toFixed(1) + 's';
      const sec = Math.ceil(left / 1000);
      if (sec < g.lastTick && sec <= 5 && sec > 0) sfx.tick();
      g.lastTick = sec;
      if (left <= 0 && !g.roundEnded) {
        clearInterval(g.tickTimer);
        g.locked = true;
        lockInputs();
        setStatus('me', '等待结算…', '');
      }
    }, 80);
  }

  function lockInputs() {
    $('answerArea').querySelectorAll('button,input').forEach(function (e) { e.disabled = true; });
  }

  function submitAnswer(choiceCode, rawText) {
    const g = S.game;
    if (!g || g.locked) return;
    const q = currentQuestion();
    if (!q) return;
    g.locked = true;
    lockInputs();
    // 本地只做“已提交”的即时反馈；对错、用时、得分全部以服务端回执为准
    setStatus('me', '已提交，等待判卷…', '');
    g.myAnswer = { choice: choiceCode || '', correct: false, elapsedMs: 0, pending: true };
    wsSend({ t: 'answer', index: g.index, choice: choiceCode || '' });
    if (rawText !== undefined) {
      const fb = $('typeFeedback');
      if (fb) { fb.textContent = '已提交，等待服务器判定…'; fb.className = 'type-feedback'; }
    }
  }

  function revealChoice(q, chosen) {
    $('answerArea').querySelectorAll('.opt').forEach(function (b) {
      if (b.dataset.code === q.code) b.classList.add('correct');
      else if (b.dataset.code === chosen) b.classList.add('wrong');
      else b.classList.add('dim');
    });
  }

  function onPkQuestion(m) {
    const g = S.game;
    if (!g) return;
    g.index = m.index;
    g.currentQ = {
      code: m.code, answer: null, options: m.options, province: m.province,
      tier: m.tier, roundMs: m.roundMs
    };
    g.roundMs = m.roundMs;
    g.roundEnded = false;
    showQuestion(g.currentQ);
  }
  function onPkAck(m) {
    const g = S.game;
    if (!g) return;
    const r = m.result;
    g.myAnswer = r;
    g.me.results[m.index] = r;
    g.me.score = m.score;
    g.me.streak = m.streak;
    if (g.currentQ) revealChoice(g.currentQ, r.choice);
    setStatus('me', r.choice === '' ? '超时' : (r.correct ? '✓ +' + r.points : '✗ 0 分'),
      r.correct ? 'answered' : 'timeout');
    const fb = $('typeFeedback');
    if (fb) {
      fb.textContent = r.correct
        ? '✓ 命中！+' + r.points + ' 分（服务器计时 ' + (r.elapsedMs / 1000).toFixed(1) + 's）'
        : '✗ 没对上，看看正确答案吧';
      fb.className = 'type-feedback ' + (r.correct ? 'ok' : 'bad');
    }
    if (r.correct) sfx.right(); else sfx.wrong();
    renderScores();
    if (r.correct) $('cardMe').classList.add('flash');
    setTimeout(function () { $('cardMe').classList.remove('flash'); }, 700);
  }
  function onPkRoundResult(m) {
    const g = S.game;
    if (!g) return;
    g.roundEnded = true;
    clearInterval(g.tickTimer);
    clearTimeout(g.nextTimer);
    g.currentQ.answer = m.answer;
    m.players.forEach(function (p) {
      const side = p.id === S.profile.id ? 'me' : 'opp';
      g[side].score = p.score;
      g[side].streak = p.streak;
      const res = { choice: p.choice, correct: p.correct, elapsedMs: p.elapsedMs, points: p.points, first: p.first };
      g[side].results[m.index] = res;
      setStatus(side, p.choice === null ? '超时' : (p.correct ? '✓ +' + p.points : '✗ 0 分'), p.correct ? 'answered' : 'timeout');
    });
    renderScores();
    showRoundResult(m.answer, m.nextIn);
  }
  function onPkMatchEnd(m) {
    const g = S.game;
    if (!g) return;
    clearInterval(g.tickTimer); clearTimeout(g.nextTimer); clearTimeout(g.botTimer);
    if (g.ddTimer) { clearInterval(g.ddTimer); g.ddTimer = null; }
    const rating = (m.ratings && m.ratings[S.profile.id]) || null;
    const oppRating = m.opponent && m.opponent.pid && m.ratings ? m.ratings[m.opponent.pid] : null;
    showResult({
      win: m.youWon,
      forfeit: m.forfeit,
      you: m.you, opponent: m.opponent,
      rating: rating, oppRating: oppRating,
      pool: m.pool, poolLabel: m.poolLabel,
      rated: m.rated, settlement: m.settlement,
      ai: m.ai, blocked: m.settlement && m.settlement.blocked
    });
    S.game = null;
    loadMyRating();
  }

  function showRoundResult(answer, nextIn) {
    const g = S.game;
    $('questionStage').hidden = false;
    $('roundPanel').hidden = false;
    $('rpAnswer').textContent = answer.code + ' · ' + answer.name + '（' + answer.city + '）';
    $('rpFact').textContent = '✈️ ' + answer.fact;
    const details = $('rpDetails');
    details.innerHTML = '';
    [['me', g.me], ['opp', g.opp]].forEach(function (pair) {
      const r = pair[1].results[g.index];
      const ok = !!(r && r.correct);
      const pts = r && typeof r.points === 'number' ? r.points : 0;
      const div = document.createElement('div');
      div.className = 'rp-item ' + (ok ? 'good' : 'bad');
      div.innerHTML = '<span>' + (pair[0] === 'me' ? '我' : '对手') + (r && r.first ? ' · ⚡先手' : '') +
        '</span><b>' + (ok ? '+' + pts + ' 分 · ' + (r.elapsedMs / 1000).toFixed(1) + 's' : '0 分') + '</b>';
      details.appendChild(div);
    });
    startNextCountdown(nextIn);
  }

  // 真正的「下一题倒计时」：每 100ms 刷新剩余时间
  function stopNextCountdown() {
    const g = S.game;
    if (g && g.ddTimer) { clearInterval(g.ddTimer); g.ddTimer = null; }
    $('rpNext').classList.remove('soon');
  }

  function startNextCountdown(nextIn) {
    const g = S.game;
    if (!g) return;
    stopNextCountdown();
    const el = $('rpNext');
    const isLast = g.index + 1 >= g.total;
    const endsAt = performance.now() + nextIn;
    function paint() {
      const left = Math.max(0, endsAt - performance.now());
      const secs = (left / 1000).toFixed(1);
      if (left <= 0) {
        clearInterval(g.ddTimer); g.ddTimer = null;
        el.textContent = isLast ? '🚁 正在结算最终成绩…' : '🛫 下一题开始！';
        el.classList.remove('soon');
        return;
      }
      el.textContent = (isLast ? '🚁 即将结算 · ' : '下一题倒计时 ') + secs + (isLast ? 's…' : ' 秒…');
      el.classList.toggle('soon', left < 1200);
    }
    paint();
    g.ddTimer = setInterval(paint, 100);
  }

  function statsOf(side) {
    const rs = side.results;
    const ok = rs.filter(function (r) { return r.correct; });
    const avg = ok.length ? Math.round(ok.reduce(function (s, r) { return s + r.elapsedMs; }, 0) / ok.length) : 0;
    let streak = 0, maxStreak = 0;
    rs.forEach(function (r) { streak = r.correct ? streak + 1 : 0; maxStreak = Math.max(maxStreak, streak); });
    return { score: side.score, correct: ok.length, total: rs.length, avgMs: avg, maxStreak: maxStreak };
  }

  function showResult(r) {
    stopGame();
    const win = r.win;
    $('verdictIcon').textContent = win === true ? '🏆' : win === false ? '🛬' : '🤝';
    $('verdictTitle').textContent = (win === true ? (r.forfeit ? '对手中途离场 · 你赢了！' : '胜利！')
      : win === false ? (r.forfeit ? '你中途离场 · 对手获胜' : '惜败，再来一局？')
      : '势均力敌 · 平局');
    $('verdictTitle').classList.toggle('lose', win === false);
    $('verdictSub').textContent = (r.you.score >= 2000 ? 'ACE PERFORMANCE' : 'MATCH COMPLETE');
    $('resMeName').textContent = r.you.name;
    $('resMeScore').textContent = r.you.score;
    $('resOppName').textContent = r.opponent.name;
    $('resOppScore').textContent = r.opponent.score;
    const acc = r.you.total ? Math.round(r.you.correct / r.you.total * 100) : 0;
    const boxes = [
      [r.you.correct + ' / ' + r.you.total, '答对题数'],
      [acc + '%', '正确率'],
      [(r.you.avgMs / 1000).toFixed(1) + 's', '平均反应'],
      [r.you.maxStreak, '最高连对']
    ];
    $('resultStats').innerHTML = boxes.map(function (b) {
      return '<div class="stat-box"><strong>' + b[0] + '</strong><small>' + b[1] + '</small></div>';
    }).join('');
    renderRatingCard(r);
    showScreen('result');
    if (win === true) { sfx.win(); confetti(); }
  }

  function ratingTag(rd) {
    return rd > 110 ? '<em class="prov">适应期</em>' : '<em class="stable">稳定</em>';
  }

  function renderRatingCard(r) {
    const box = $('ratingCard');
    const toast = $('rankToast');
    const BLOCK_REASON = {
      suspicious_timing: '⚠️ 检测到异常作答速度（多题反应 < 0.45s），本局不计 Rating',
      rate_limited: '⚠️ 结算过于频繁，本局未计入 Rating',
      unrated_room: '私人房对局 · 不计 Rating',
      forfeit: '中途离场 · 本局不计 Rating',
      same_player: '同一账号双开对局 · 不计 Rating',
      duplicate: '该局已经结算过 · 不重复计分',
      no_players: '缺少数机场次 · 不计 Rating'
    };
    if (!r.rating) {
      if (r.blocked) {
        box.hidden = false;
        box.innerHTML = '<div class="rc-head"><span class="rc-pool">本局未计入 Rating</span></div>' +
          '<div class="rc-meta">' + (BLOCK_REASON[r.blocked] || BLOCK_REASON.no_players) + '</div>';
        box.classList.add('blocked');
      } else {
        box.hidden = true;
        box.classList.remove('blocked');
      }
      toast.textContent = r.rated === false ? '私人房对局 · 不计 Rating' : '';
      return;
    }
    box.classList.remove('blocked');
    const rt = r.rating;
    const cb = rt.combined;
    const delta = typeof rt.delta === 'number' ? rt.delta : (rt.after - rt.before);
    const sign = delta >= 0 ? '+' : '';
    const cls = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
    box.hidden = false;
    box.innerHTML =
      '<div class="rc-head">' +
        '<span class="rc-pool">' + (r.poolLabel || POOL_LABEL[r.pool] || 'Rating') + '池</span>' +
        '<span class="rc-after">' + Math.round(rt.after) + '</span>' +
        '<span class="rc-delta ' + cls + '">' + sign + (Math.round(delta * 10) / 10) + '</span>' +
      '</div>' +
      '<div class="rc-meta">' +
        '<span>RD ' + Math.round(rt.rd) + '</span>' + ratingTag(rt.rd) +
        (rt.rank ? '<span>总榜 #' + rt.rank + '</span>' : '') +
        (rt.weight && rt.weight !== 1 ? '<span class="wtag" title="题库难度 × 对局模式">赋分 ×' +
          (Math.round(rt.weight * 100) / 100) + '</span>' : '') +
        (rt.games ? '<span>已赛 ' + rt.games + ' 场</span>' : '') +
      '</div>' +
      (cb ? '<div class="rc-combined">综合分 ' + cb.after +
        ' <b class="' + (cb.delta > 0 ? 'up' : cb.delta < 0 ? 'down' : 'flat') + '">' +
        (cb.delta > 0 ? '+' : '') + cb.delta + '</b>' +
        (cb.rank ? ' · 全服 #' + cb.rank : '') + '</div>' : '') +
      (rt.rawDelta !== undefined && rt.weight !== 1
        ? '<div class="rc-raw">原始 Δ' + (rt.rawDelta > 0 ? '+' : '') + (Math.round(rt.rawDelta * 10) / 10) +
          ' × ' + (Math.round(rt.weight * 100) / 100) + ' = ' + sign + (Math.round(delta * 10) / 10) + '</div>'
        : '');
    toast.textContent = r.ai
      ? '对手 ' + r.ai.name + ' · Rating ' + Math.round(r.ai.rating) + ' · 已按 Glicko-2 结算'
      : r.oppRating
        ? '对手本轮 Rating ' + Math.round(r.oppRating.after) + ' · 已按 Glicko-2 结算'
        : '';
  }

  function stopGame() {
    const g = S.game;
    if (g) {
      clearInterval(g.tickTimer); clearTimeout(g.nextTimer); clearTimeout(g.botTimer);
      if (g.ddTimer) { clearInterval(g.ddTimer); g.ddTimer = null; }
    }
    S.game = null;
  }
  function showEmote(emoji, from) {
    const d = document.createElement('div');
    d.className = 'emote-bubble';
    d.innerHTML = emoji + '<small>' + from + '</small>';
    $('emoteFloat').appendChild(d);
    setTimeout(function () { d.remove(); }, 2100);
  }

  /* ---------------- 排行榜（Glicko-2 综合榜） ---------------- */
  const RANK = { period: 'all' };
  const PERIOD_TITLE = { all: '总榜', week: '近 7 天', today: '今日' };

  function loadRank() {
    document.querySelectorAll('#rankPeriod button').forEach(function (b) {
      b.classList.toggle('selected', b.dataset.period === RANK.period);
    });
    fetch('/api/leaderboard?period=' + RANK.period + '&limit=50')
      .then(function (r) { return r.json(); })
      .then(function (d) {
        renderRank(d.entries || []);
        $('rankNote').textContent = RANK.period === 'all'
          ? '全服综合榜 · 四选一 / 填空两条平行路径，打哪科算哪科 · 填空分值更高 · 同分看场次与 RD'
          : '按' + PERIOD_TITLE[RANK.period] + '赋分后的综合分变化排序';
        if (d.weights) renderWeightLegend(d.weights);
      })
      .catch(function () { renderRank([]); });
  }

  function renderWeightLegend(w) {
    const box = $('weightLegend');
    if (!box || !w) return;
    const pct = function (v) { return '×' + (Math.round(v * 100) / 100); };
    const inputW = w.input || { choice: 1, type: 1.25 };
    box.innerHTML = '<span>分值</span>' +
      '<b>四选一 ' + pct(inputW.choice) + '</b>' +
      '<b>填空 ' + pct(inputW.type) + '</b><i>·</i>' +
      '<b>常见 ' + pct(w.difficulty.easy) + '</b>' +
      '<b>进阶 ' + pct(w.difficulty.normal) + '</b>' +
      '<b>全库 ' + pct(w.difficulty.hard) + '</b><i>·</i>' +
      '<b>人机 ' + pct(w.mode.ai) + '</b>';
  }

  function fmtDelta(v) {
    const n = Math.round(Number(v) || 0);
    return '<span class="' + (n > 0 ? 'up' : n < 0 ? 'down' : 'flat') + '">' + (n > 0 ? '+' : '') + n + '</span>';
  }

  function renderRank(list) {
    const byPeriod = RANK.period !== 'all';
    const pod = $('podium');
    pod.innerHTML = '';
    const medals = ['🥇', '🥈', '🥉'];
    [1, 0, 2].forEach(function (i) {
      const e = list[i];
      const div = document.createElement('div');
      div.className = 'pod' + (i === 0 ? ' first' : '');
      if (!e) {
        div.innerHTML = '<span class="medal">' + medals[i] + '</span><div class="pname">虚位以待</div><div class="pscore">—</div>';
      } else {
        const main = byPeriod ? (e.delta > 0 ? '+' : '') + e.delta : e.combined;
        const comps = '四选一 ' + e.pools.choice.rating + ' / 填空 ' + e.pools.type.rating;
        const meta = (e.provisional ? '适应期 · ' : '') + 'RD ' + e.rd +
          (byPeriod ? ' · ' + e.periodGames + ' 场（本期）' : ' · ' + e.games + ' 场');
        div.innerHTML = '<span class="medal">' + medals[i] + '</span><div class="pname">' + esc(e.name) + '</div>' +
          '<div class="pscore">' + main + '</div>' +
          '<div class="pcomps">' + comps + '</div>' +
          '<div class="pmeta">' + meta + '</div>';
      }
      pod.appendChild(div);
    });

    const tbl = $('rankTable');
    let html = '<div class="rt-row head"><span>#</span><span>飞行员</span>' +
      '<span>' + (byPeriod ? '综合分 · Δ' : '综合分') + '</span>' +
      '<span>四选一</span><span>填空</span><span>RD</span>' +
      '<span class="hide-sm">胜场</span><span class="hide-sm">正确率</span><span class="hide-sm">场次</span></div>';
    if (!list.length) {
      html += '<div class="rt-empty">还没有记录 · 打一局就会被雷达记录 ✈️</div>';
    }
    list.forEach(function (e) {
      const isMe = S.profile.id && e.pid === S.profile.id;
      const acc = byPeriod ? e.periodAccuracy : e.accuracy;
      const games = byPeriod ? e.periodGames : e.games;
      const wins = byPeriod ? e.periodWins : e.wins;
      const cell = function (piece, delta) {
        if (!piece.played) return '<span class="rt-pool miss">—</span>';
        return '<span class="rt-pool">' + piece.rating +
          (byPeriod ? '<i class="d ' + (delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat') + '">' +
            (delta > 0 ? '+' : '') + (delta || 0) + '</i>' : '') + '</span>';
      };
      const coverage = e.coverage === 1
        ? '<i class="prov-tag">只打' + (e.pools.choice.played ? '四选一' : '填空') + '</i>'
        : '';
      html += '<div class="rt-row' + (isMe ? ' me' : '') + '">' +
        '<span class="rt-rank' + (e.rank <= 3 ? ' top' : '') + '">' + (e.rank <= 3 ? medals[e.rank - 1] : e.rank) + '</span>' +
        '<span class="rt-name"><span>' + esc(e.name) + '</span>' + (isMe ? '<em>你</em>' : '') +
          (e.provisional ? '<i class="prov-tag">适应期</i>' : '') + coverage + '</span>' +
        '<span class="rt-score">' + e.combined + (byPeriod ? '<i class="dchip ' +
          (e.delta > 0 ? 'up' : e.delta < 0 ? 'down' : 'flat') + '">' +
          (e.delta > 0 ? '+' : '') + e.delta + '</i>' : '') + '</span>' +
        cell(e.pools.choice, e.pools.choice.delta) +
        cell(e.pools.type, e.pools.type.delta) +
        '<span class="rt-rd">' + e.rd + '</span>' +
        '<span class="hide-sm">' + (wins || 0) + '</span>' +
        '<span class="hide-sm">' + (acc || 0) + '%</span>' +
        '<span class="hide-sm">' + games + '</span></div>';
    });
    tbl.innerHTML = html;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* 大厅：我的综合分 + 两个分值 */
  let myRatingData = null;
  function loadMyRating() {
    if (!S.profile.id) return;
    fetch('/api/player?pid=' + encodeURIComponent(S.profile.id)).then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok) return;
        myRatingData = d;
        renderMyRating();
        renderLevelRatings(d.ai);
      }).catch(function () {});
  }
  function renderMyRating() {
    const box = $('myRating');
    if (!box || !myRatingData) return;
    const cc = $('combinedCard');
    if (cc && myRatingData.combined) {
      const c = myRatingData.combined;
      cc.hidden = false;
      cc.innerHTML = '<div class="cc-head">我的综合分</div>' +
        '<div class="cc-score">' + (c.games ? c.score : '1500') + '</div>' +
        '<div class="cc-sub">' + (c.games
          ? (c.rank ? '全服 #' + c.rank + ' · ' : '') + 'RD ' + c.rd +
            ' · ' + (c.coverage === 2 ? '两科综合' : '按当前科目计算')
          : '任选一科打一局即可上榜') + '</div>';
    }
    const rows = ['choice', 'type'].map(function (pool) {
      const p = myRatingData.pools[pool];
      const active = S.inputMode === pool;
      const tag = p.newPlayer ? '<i class="prov-tag">未开赛</i>'
        : (p.provisional ? '<i class="prov-tag">适应期</i>' : '');
      return '<div class="mr-row' + (active ? ' active' : '') + '">' +
        '<span class="mr-pool">' + POOL_LABEL[pool] + '</span>' +
        '<span class="mr-rating">' + p.rating + '</span>' +
        '<span class="mr-meta">RD ' + p.rd + ' · ' + p.games + ' 场</span>' +
        tag + '</div>';
    }).join('');
    box.innerHTML = '<div class="mr-head">分项分值 <small>各占综合分 50%</small></div>' + rows;
  }
  function renderLevelRatings(ai) {
    if (!ai) return;
    document.querySelectorAll('#levelList .level-item').forEach(function (b) {
      const cfg = ai[b.dataset.level];
      if (!cfg) return;
      const small = b.querySelector('small');
      if (small && !small.dataset.withRating) {
        small.dataset.withRating = '1';
        small.textContent = small.textContent + ' · R' + cfg.rating;
      }
    });
  }

  function loadRankPreview() {
    fetch('/api/leaderboard?period=all&limit=1').then(function (r) { return r.json(); }).then(function (d) {
      const top = (d.entries || [])[0];
      $('rankPreview').innerHTML = top
        ? '<div><div class="rp-label">综合分榜首</div><div class="rp-name">🥇 ' + esc(top.name) + '</div></div>' +
          '<div class="rp-score">' + top.combined + '<small> ' + top.pools.choice.rating + '/' + top.pools.type.rating + '</small></div>'
        : '<div><div class="rp-label">综合分榜首</div><div class="rp-name">虚位以待</div></div>';
    }).catch(function () {});
  }

  /* ---------------- 弹窗 ---------------- */
  function openModal(cfg) {
    $('modalTitle').textContent = cfg.title;
    $('modalDesc').textContent = cfg.desc || '';
    $('modalInput').value = cfg.value || '';
    $('modalInput').placeholder = cfg.placeholder || '';
    $('modalInput').maxLength = cfg.maxlength || 16;
    S.modalCb = cfg.onConfirm;
    $('modal').hidden = false;
    setTimeout(function () { $('modalInput').focus(); $('modalInput').select(); }, 40);
  }
  function closeModal() { $('modal').hidden = true; S.modalCb = null; }
  function profileModal() {
    openModal({
      title: '飞行员档案',
      desc: '昵称会显示在对战计分板与排行榜中',
      value: S.profile.name,
      onConfirm: function (v) {
        S.profile.name = (v || '').trim().slice(0, 16) || S.profile.name;
        S.profile.avatar = AVATARS[Math.floor(Math.random() * AVATARS.length)];
        renderProfile(); saveLocal();
        wsSend({ t: 'hello', pid: S.profile.id, name: S.profile.name, avatar: S.profile.avatar });
        toast('档案已更新');
      }
    });
  }

  /* ---------------- 渲染与事件绑定 ---------------- */
  function renderProfile() {
    $('myName').textContent = S.profile.name;
    $('myAvatar').textContent = S.profile.avatar;
    $('soundBtn').textContent = S.sound ? '🔊' : '🔇';
    document.querySelectorAll('#tierSeg button').forEach(function (b) {
      b.classList.toggle('selected', Number(b.dataset.tier) === S.tierMax);
    });
    document.querySelectorAll('#inputSeg button').forEach(function (b) {
      b.classList.toggle('selected', b.dataset.input === S.inputMode);
    });
    document.querySelectorAll('#levelList .level-item').forEach(function (b) {
      b.classList.toggle('selected', b.dataset.level === S.aiLevel);
    });
  }

  function bind() {
    $('brandHome').addEventListener('click', function () { stopGame(); wsSend({ t: 'leave' }); showScreen('lobby'); });
    $('profileBtn').addEventListener('click', profileModal);
    $('soundBtn').addEventListener('click', function () { S.sound = !S.sound; renderProfile(); saveLocal(); });

    function quickMatch() {
      if (!S.connected) return toast('正在连接服务器，请稍候…');
      if (!wsSend({ t: 'quick', tierMax: S.tierMax, inputMode: S.inputMode })) toast('连接失败，请稍候重试');
    }
    $('quickBtn').addEventListener('click', quickMatch);
    $('heroQuickBtn').addEventListener('click', quickMatch);
    $('cancelQueueBtn').addEventListener('click', function () { wsSend({ t: 'leave' }); showScreen('lobby'); });

    $('createRoomBtn').addEventListener('click', function () {
      if (!S.connected) return toast('正在连接服务器，请稍候…');
      wsSend({ t: 'create', tierMax: S.tierMax, inputMode: S.inputMode });
    });
    $('joinRoomBtn').addEventListener('click', function () {
      if (!S.connected) return toast('正在连接服务器，请稍候…');
      openModal({
        title: '加入好友房间', desc: '输入 6 位房间号，即可与好友同步开赛',
        placeholder: '例如 A7K9P2', maxlength: 6,
        onConfirm: function (v) {
          const code = v.trim().toUpperCase();
          if (code.length !== 6) { toast('请输入 6 位房间号'); return; }
          wsSend({ t: 'join', code: code });
        }
      });
    });
    $('roomCodeBox').addEventListener('click', function () {
      const code = $('roomCode').textContent;
      if (navigator.clipboard) navigator.clipboard.writeText(code).then(function () { toast('房间号已复制'); }).catch(function () { toast('房间号：' + code); });
      else toast('房间号：' + code);
    });
    $('leaveRoomBtn').addEventListener('click', function () { wsSend({ t: 'leave' }); showScreen('lobby'); });

    document.querySelectorAll('#levelList .level-item').forEach(function (b) {
      b.addEventListener('click', function () { S.aiLevel = b.dataset.level; renderProfile(); saveLocal(); });
    });
    $('heroAiBtn').addEventListener('click', startAiMatch);
    $('startAiBtn').addEventListener('click', startAiMatch);

    document.querySelectorAll('#tierSeg button').forEach(function (b) {
      b.addEventListener('click', function () { S.tierMax = Number(b.dataset.tier); renderProfile(); saveLocal(); });
    });
    document.querySelectorAll('#inputSeg button').forEach(function (b) {
      b.addEventListener('click', function () {
        S.inputMode = b.dataset.input; renderProfile(); saveLocal();
        renderMyRating(); loadRankPreview();   // 池切换后同步我的 Rating / 榜首展示
      });
    });
    $('openRankBtn').addEventListener('click', function () { showScreen('rank'); loadRank(); });
    document.querySelectorAll('#rankPeriod button').forEach(function (b) {
      b.addEventListener('click', function () { RANK.period = b.dataset.period; loadRank(); });
    });
    $('rankBackBtn').addEventListener('click', function () { showScreen('lobby'); loadRankPreview(); });

    $('quitGameBtn').addEventListener('click', function () {
      const g = S.game;
      if (g && g.mode === 'pk') wsSend({ t: 'leave' });
      stopGame(); showScreen('lobby');
    });
    $('emoteBar').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-emoji]');
      if (b) wsSend({ t: 'emote', emoji: b.dataset.emoji });
    });
    $('rematchBtn').addEventListener('click', function () {
      if (S.lastMode === 'pk') quickMatch();
      else startAiMatch();
    });
    $('resultLobbyBtn').addEventListener('click', function () { showScreen('lobby'); loadRankPreview(); });

    $('modalClose').addEventListener('click', closeModal);
    $('modalCancel').addEventListener('click', closeModal);
    $('modal').addEventListener('click', function (e) { if (e.target === $('modal')) closeModal(); });
    $('modalConfirm').addEventListener('click', function () {
      const cb = S.modalCb;
      const val = $('modalInput').value;
      closeModal();
      if (cb) cb(val);
    });
    $('modalInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') $('modalConfirm').click();
      if (e.key === 'Escape') closeModal();
    });

  }

  /* ---------------- 启动 ---------------- */
  loadLocal();
  $('airportCount').textContent = Data.airports.length;
  renderProfile();
  bind();
  connectWs();
  loadRankPreview();
  loadMyRating();

  let demoIdx = 0;
  function rotateDemo() {
    const a = Data.byCode[DEMO[demoIdx % DEMO.length]];
    demoIdx++;
    $('demoCode').textContent = a.code;
    $('demoCaption').textContent = a.name;
  }
  rotateDemo();
  setInterval(rotateDemo, 3200);
})();
