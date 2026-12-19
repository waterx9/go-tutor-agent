/**
 * Go Tutor Agent v1.2 — Frontend Workspace Controller
 * Modules: Live KataGo Sparring & Real-Time Coach | Fox Review & Socratic Q&A | Joseki Lab | Weekly Report & MLE Calibration
 */
(function () {
  const state = {
    activeTab: 'sparring',

    // Live Sparring
    sparringSession: null,
    sparringBusy: false,
    sparringAnchors: [],
    sparringQaId: null,
    sparringCoachVisible: localStorage.getItem('sparring_coach_visible') !== 'false',
    sparringCoachEventSource: null,
    sparringSelectedTurnMoveNo: null, // Click a move in coach feed to ask on board BEFORE that move
    sparringTurnQaMap: {},            // moveNo -> [{ question, payload, error, loading }]

    // Fox Review & Q&A
    currentGame: null,
    currentMoveNo: 0,
    currentPosition: null,
    qaId: null,
    targetNodeId: null,
    anchors: [],
    llmConfigured: false,
    reviewCommentReqId: 0,

    // Joseki Lab & Free Opening Study
    josekiStudy: {
      moves: [],        // [{ c: 'B'|'W', m: 'Q16' }, ...]
      snapshots: [],    // [studyPayloadAt0, studyPayloadAt1, ...]
      viewIndex: 0,
      busy: false,
      reqId: 0,
      catalogLoaded: false,
      interactionMode: 'sparring',
      anchors: [],
      qaId: null
    },

    // Unified Variation Stepper (← / → step-by-step replay)
    varPlayer: {
      active: false,
      fullSeq: [],
      step: 0,
      label: '',
      tab: 'sparring',
      baseMoveNo: null
    }
  };

  const boardCanvas = new window.GoBoardCanvas(document.getElementById('goBoardCanvas'), {
    onPointClick: handleBoardClick,
    onRegionSelect: handleRegionSelect
  });

  // ==================== INITIALIZATION ====================
  async function init() {
    bindNavigation();
    bindVariationStepper();
    bindSparringControls();
    bindReviewControls();
    bindQaControls();
    bindJosekiControls();
    bindReportAndSettings();

    await refreshStatus();
    await loadGamesDropdown();
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options
    });
    const data = await res.json();
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  async function refreshStatus() {
    try {
      const st = await api('/api/status');
      const engBadge = document.getElementById('engineBadge');
      if (st.engine.mode === 'katago_gpu' || st.engine.mode === 'katago_tensorrt') {
        engBadge.textContent = '🟢 KataGo GPU 双模型 (b18 + humanSL)';
        engBadge.style.color = '#86efac';
      } else {
        engBadge.textContent = '🟡 内置战术评估引擎 (未检测到 katago.exe)';
        engBadge.style.color = '#fcd34d';
      }
      document.getElementById('userRankBadge').textContent =
        `${st.user.name} · 野狐 ${st.user.fox_rank} (${st.user.human_profile} / 陪练 ${st.user.plus2_profile})`;

      const subEl = document.getElementById('topbarSubtitle');
      if (subEl) {
        subEl.textContent = `野狐 ${st.user.fox_rank} 自学工作台 ｜ KataGo 拟人陪练 · 实时教练讲解 · 引擎出事实`;
      }

      // Dynamically rebuild sparring opponent selector around user's current fox_rank & human_profile
      const oppSel = document.getElementById('sparringOppSelect');
      if (oppSel) {
        const prevVal = oppSel.value || 'human_plus2';
        const catalog = st.profiles_catalog || {};
        const plus2Label = catalog[st.user.plus2_profile] || st.user.plus2_profile;
        const userLabel = catalog[st.user.human_profile] || st.user.human_profile;
        const plus4Label = catalog[st.user.plus4_profile] || st.user.plus4_profile;

        const opts = [
          { value: 'human_plus2', text: `推荐陪练：高于我 2 档 (${plus2Label})` },
          { value: 'human_user', text: `同级切磋：匹配野狐 ${st.user.fox_rank} (${userLabel})` },
          { value: 'human_plus4', text: `高压冲段：高于我 4 档 (${plus4Label})` }
        ];
        for (const [k, label] of Object.entries(catalog)) {
          opts.push({ value: k, text: k === 'objective' ? label : `指定陪练：${label}` });
        }

        oppSel.innerHTML = opts
          .map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.text)}</option>`)
          .join('');
        if (opts.some((o) => o.value === prevVal)) {
          oppSel.value = prevVal;
        } else {
          oppSel.value = 'human_plus2';
        }
      }

      const llmBadge = document.getElementById('llmBadge');
      state.llmConfigured = Boolean(st.llm && st.llm.configured);
      if (st.llm.configured) {
        const modeText =
          st.llm.sparring_llm_mode === 'every_move'
            ? '全手精讲'
            : st.llm.sparring_llm_mode === 'off'
              ? '仅反问'
              : '关键手+反问';
        llmBadge.textContent = `✨ LLM 已接入 (${st.llm.render_model} · ${modeText})`;
        llmBadge.style.color = '#d8b4fe';
        llmBadge.style.borderColor = 'rgba(168, 85, 247, 0.45)';
      } else {
        llmBadge.textContent = '⚪ 未配置 LLM Key (点击配置)';
        llmBadge.style.color = '#93a3bc';
      }

      document.getElementById('cfgUserName').value = st.user.name;
      document.getElementById('cfgFoxRank').value = st.user.fox_rank;
      document.getElementById('cfgLlmBaseUrl').value = st.llm.base_url;
      document.getElementById('cfgFastModel').value = st.llm.fast_model;
      document.getElementById('cfgRenderModel').value = st.llm.render_model;
      document.getElementById('cfgSparringLlmMode').value = st.llm.sparring_llm_mode || 'key_moves';
      const keyInput = document.getElementById('cfgLlmApiKey');
      if (keyInput) {
        keyInput.placeholder = st.llm.configured
          ? '已保存本地 Key（留空保持不变，输入新 Key 可覆盖）'
          : '输入 Key 后自动持久化到 data/llm_config.json';
      }
    } catch (err) {
      console.error(err);
    }
  }

  // ==================== TAB NAVIGATION ====================
  function bindNavigation() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    const llmBadge = document.getElementById('llmBadge');
    if (llmBadge) {
      llmBadge.addEventListener('click', () => switchTab('report'));
    }
  }

  function switchTab(tab) {
    exitVariationPreview({ restoreBoard: false });
    state.activeTab = tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${tab}`));

    const sparCtrl = document.getElementById('sparringBoardControls');
    const revCtrl = document.getElementById('reviewBoardControls');
    const josCtrl = document.getElementById('josekiBoardControls');

    if (tab === 'sparring') {
      sparCtrl.classList.remove('hidden');
      revCtrl.classList.add('hidden');
      if (josCtrl) josCtrl.classList.add('hidden');
      if (state.sparringSession) {
        renderSparringSession(state.sparringSession);
      } else {
        boardCanvas.setState({
          activeBbox: null,
          interactionMode: 'sparring',
          stones: { B: [], W: [] },
          lastMoveWinrateDelta: null,
          overlaySequence: [],
          candidates: [],
          ownership: null
        });
      }
    } else if (tab === 'review') {
      sparCtrl.classList.add('hidden');
      revCtrl.classList.remove('hidden');
      if (josCtrl) josCtrl.classList.add('hidden');
      boardCanvas.setState({ activeBbox: null, interactionMode: 'navigate', overlaySequence: [] });
      if (state.currentGame) jumpToMove(state.currentMoveNo);
    } else if (tab === 'joseki') {
      sparCtrl.classList.add('hidden');
      revCtrl.classList.add('hidden');
      if (josCtrl) josCtrl.classList.remove('hidden');
      enterJosekiStudyTab();
    } else if (tab === 'report') {
      sparCtrl.classList.add('hidden');
      revCtrl.classList.add('hidden');
      if (josCtrl) josCtrl.classList.add('hidden');
      loadWeeklyReport();
    }
  }

  // ==================== SHARED BOARD INTERACTION ====================
  function handleRegionSelect(points) {
    if (points.length === 0) return;
    const label = `框选区域(${points[0]}..${points[points.length - 1]} 共${points.length}点)`;
    if (state.activeTab === 'sparring') {
      state.sparringAnchors = state.sparringAnchors.filter((a) => a.kind !== 'region');
      state.sparringAnchors.push({ kind: 'region', points, label });
      renderSparringAnchors();
    } else if (state.activeTab === 'review') {
      state.anchors = state.anchors.filter((a) => a.kind !== 'region');
      state.anchors.push({ kind: 'region', points, label });
      renderAnchorsBar();
    } else if (state.activeTab === 'joseki') {
      state.josekiStudy.anchors = state.josekiStudy.anchors.filter((a) => a.kind !== 'region');
      state.josekiStudy.anchors.push({ kind: 'region', points, label });
      renderJosekiAnchors();
    }
  }

  function handleBoardClick(coord) {
    if (state.activeTab === 'sparring') {
      handleSparringBoardClick(coord);
      return;
    }

    if (state.activeTab === 'joseki') {
      handleJosekiStudyClick(coord);
      return;
    }

    if (state.activeTab === 'review') {
      const mode = boardCanvas.interactionMode;
      if (mode === 'group' && state.currentPosition) {
        const dragon = (state.currentPosition.dragons || []).find((d) => d.stones.includes(coord));
        if (dragon) {
          state.anchors = state.anchors.filter((a) => a.kind !== 'group');
          state.anchors.push({
            kind: 'group',
            point: coord,
            label: `${dragon.color === 'B' ? '黑' : '白'}龙 ${dragon.dragon_id} (${dragon.stones_count}子)`
          });
          boardCanvas.setState({ selectedDragon: dragon });
          renderAnchorsBar();
        }
      } else if (mode === 'trial') {
        const occupied =
          state.currentPosition &&
          ((state.currentPosition.stones.B || []).includes(coord) ||
            (state.currentPosition.stones.W || []).includes(coord));
        if (!occupied) {
          const existing = state.anchors.find((a) => a.kind === 'trial_sequence');
          let moves = existing ? [...existing.moves] : [];
          if (moves.includes(coord)) {
            moves = moves.filter((m) => m !== coord);
          } else if (moves.length >= 3) {
            moves = [coord];
          } else {
            moves.push(coord);
          }
          state.anchors = state.anchors.filter((a) => a.kind !== 'trial_move' && a.kind !== 'trial_sequence');
          if (moves.length > 0) {
            state.anchors.push({
              kind: 'trial_sequence',
              moves,
              coord: moves[0],
              label: moves.length === 1 ? `试下 ${moves[0]}` : `试下序列 ${moves.join(' → ')}`
            });
          }
          boardCanvas.setState({ trialMove: moves[0] || null, trialSequence: moves });
          renderAnchorsBar();
        }
      }
    }
  }

  function renderAnchorsBar() {
    const bar = document.getElementById('activeAnchorsBar');
    if (state.anchors.length === 0) {
      bar.innerHTML = '当前锚点：<span class="muted-sm">默认自动绑定「当前实战手 + 引擎推荐手」</span>';
      return;
    }
    bar.innerHTML =
      '当前显式锚点：' +
      state.anchors.map((a) => `<span class="anchor-chip">${escapeHtml(a.label)}</span>`).join('');
  }

  function renderSparringAnchors() {
    const el = document.getElementById('sparringAnchorsLabel');
    const chips = [];
    if (state.sparringSelectedTurnMoveNo !== null) {
      const k = state.sparringSelectedTurnMoveNo;
      chips.push(
        `<span class="anchor-chip" style="background:rgba(56,189,248,0.22);color:#7dd3fc">📌 已选中第 ${k} 手（基于第 ${Math.max(0, k - 1)} 手盘面提问 · 再次点击取消）</span>`
      );
    }
    for (const a of state.sparringAnchors) {
      chips.push(`<span class="anchor-chip">${escapeHtml(a.label)}</span>`);
    }
    if (chips.length === 0) {
      el.innerHTML = '默认针对当前实战盘面（点击上方任意一手可针对该手前盘面提问）';
      return;
    }
    el.innerHTML = chips.join('');
  }

  // ==================== MODULE 1: LIVE KATAGO SPARRING & REAL-TIME COACH ====================
  function applySparringCoachVisibility() {
    const feed = document.getElementById('sparringCoachFeed');
    const notice = document.getElementById('sparringCoachHiddenNotice');
    const statusEl = document.getElementById('sparringLiveStatus');
    const visible = state.sparringCoachVisible;
    if (feed) feed.classList.toggle('hidden', !visible);
    if (notice) notice.classList.toggle('hidden', visible);
    if (statusEl && !state.sparringBusy) {
      statusEl.textContent = visible ? '就绪（实时解说显示中）' : '🙈 解说已隐藏（后台持续记录中）';
    }
    if (visible && feed) {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function bindSparringControls() {
    document.getElementById('btnStartSparring').addEventListener('click', startNewSparring);

    const chkCoach = document.getElementById('chkSparringCoach');
    if (chkCoach) {
      chkCoach.checked = state.sparringCoachVisible;
      applySparringCoachVisibility();
      chkCoach.addEventListener('change', (e) => {
        state.sparringCoachVisible = e.target.checked;
        localStorage.setItem('sparring_coach_visible', String(state.sparringCoachVisible));
        applySparringCoachVisibility();
      });
    }

    document.getElementById('chkSparringOwnership').addEventListener('change', (e) =>
      boardCanvas.setState({ showOwnership: e.target.checked })
    );
    document.getElementById('chkSparringDragons').addEventListener('change', (e) =>
      boardCanvas.setState({ showDragons: e.target.checked })
    );

    document.querySelectorAll('.sparring-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.sparring-mode-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        boardCanvas.setState({ interactionMode: btn.dataset.smode });
      });
    });

    document.getElementById('btnSparringClearAnchors').addEventListener('click', () => {
      state.sparringAnchors = [];
      boardCanvas.setState({ selectedRegion: [], selectedDragon: null, trialMove: null, trialSequence: [] });
      renderSparringAnchors();
    });

    document.getElementById('btnSparringExitVar').addEventListener('click', () => {
      exitVariationPreview({ restoreBoard: true });
    });

    document.getElementById('btnSparringUndo').addEventListener('click', async () => {
      if (!state.sparringSession || state.sparringBusy) return;
      try {
        setSparringBusy(true, '正在悔棋并回滚至上一回合...');
        const data = await api(`/api/sparring/${encodeURIComponent(state.sparringSession.session_id)}/undo`, {
          method: 'POST',
          body: '{}'
        });
        document.getElementById('sparringHintBox').classList.add('hidden');
        renderSparringSession(data.session);
      } catch (err) {
        alert(err.message);
      } finally {
        setSparringBusy(false);
      }
    });

    document.getElementById('btnSparringPass').addEventListener('click', () => {
      if (!state.sparringSession || state.sparringBusy) return;
      submitSparringMove('PASS');
    });

    document.getElementById('btnHintL1').addEventListener('click', () => requestSparringHint(1));
    document.getElementById('btnHintL2').addEventListener('click', () => requestSparringHint(2));

    document.getElementById('btnSparringScore').addEventListener('click', () => finishSparring('score'));
    document.getElementById('btnSparringResign').addEventListener('click', () => {
      if (confirm('确认中盘认输？')) finishSparring('resign');
    });

    document.getElementById('btnSaveSparringReview').addEventListener('click', async () => {
      if (!state.sparringSession) return;
      const btn = document.getElementById('btnSaveSparringReview');
      btn.disabled = true;
      btn.textContent = '正在生成双视角复盘报告...';
      try {
        const data = await api(`/api/sparring/${encodeURIComponent(state.sparringSession.session_id)}/save-review`, {
          method: 'POST',
          body: '{}'
        });
        switchTab('review');
        await onGameReviewed(data.report);
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '📊 一键转入整局复盘';
      }
    });

    document.getElementById('sparringQaForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.sparringSession) return;
      const input = document.getElementById('sparringQaInput');
      const q = input.value.trim();
      if (!q) return;
      input.value = '';
      await submitSparringQa(q);
    });
  }

  async function startNewSparring() {
    const modeSel = document.getElementById('sparringModeSelect');
    const trainingMode = modeSel ? modeSel.value : 'full';
    const userColor = document.getElementById('sparringColorSelect').value;
    const oppProfile = document.getElementById('sparringOppSelect').value;
    const loadingText =
      trainingMode === 'middlegame'
        ? 'KataGo 正在随机生成均势中盘局面...'
        : trainingMode === 'endgame'
          ? 'KataGo 正在随机生成均势官子局面...'
          : '正在启动对局...';
    try {
      setSparringBusy(true, loadingText);
      document.getElementById('sparringHintBox').classList.add('hidden');
      document.getElementById('sparringQaList').innerHTML = '';
      state.sparringAnchors = [];
      state.sparringQaId = null;
      state.sparringSelectedTurnMoveNo = null;
      state.sparringTurnQaMap = {};
      renderSparringAnchors();

      const data = await api('/api/sparring/start', {
        method: 'POST',
        body: JSON.stringify({
          user_color: userColor,
          opponent_profile: oppProfile,
          training_mode: trainingMode
        })
      });
      renderSparringSession(data.session);
      connectSparringCoachStream(data.session.session_id);
    } catch (err) {
      alert(err.message);
    } finally {
      setSparringBusy(false);
    }
  }

  function handleSparringBoardClick(coord) {
    const s = state.sparringSession;
    if (!s) return;

    const mode = boardCanvas.interactionMode;
    if (mode === 'group') {
      const dragon = (s.dragons || []).find((d) => d.stones.includes(coord));
      if (dragon) {
        state.sparringAnchors = state.sparringAnchors.filter((a) => a.kind !== 'group');
        state.sparringAnchors.push({
          kind: 'group',
          point: coord,
          label: `${dragon.color === 'B' ? '黑' : '白'}龙 ${dragon.dragon_id} (${dragon.stones_count}子)`
        });
        boardCanvas.setState({ selectedDragon: dragon });
        renderSparringAnchors();
      }
      return;
    }

    if (mode === 'trial') {
      const occupied = (s.stones.B || []).includes(coord) || (s.stones.W || []).includes(coord);
      if (!occupied) {
        const existing = state.sparringAnchors.find((a) => a.kind === 'trial_sequence');
        let moves = existing ? [...existing.moves] : [];
        if (moves.includes(coord)) {
          moves = moves.filter((m) => m !== coord);
        } else if (moves.length >= 3) {
          moves = [coord];
        } else {
          moves.push(coord);
        }
        state.sparringAnchors = state.sparringAnchors.filter(
          (a) => a.kind !== 'trial_move' && a.kind !== 'trial_sequence'
        );
        if (moves.length > 0) {
          state.sparringAnchors.push({
            kind: 'trial_sequence',
            moves,
            coord: moves[0],
            label: moves.length === 1 ? `试下 ${moves[0]}` : `试下序列 ${moves.join(' → ')}`
          });
        }
        boardCanvas.setState({ trialMove: moves[0] || null, trialSequence: moves });
        renderSparringAnchors();
      }
      return;
    }

    if (mode === 'sparring') {
      if (state.sparringBusy || s.status !== 'playing') return;
      if (s.to_play !== s.user_color) return;
      const occupied = (s.stones.B || []).includes(coord) || (s.stones.W || []).includes(coord);
      if (occupied) return;
      // Exit variation overlay if user clicks to resume play
      exitVariationPreview({ restoreBoard: false });
      submitSparringMove(coord);
    }
  }

  function connectSparringCoachStream(sessionId) {
    if (state.sparringCoachEventSource) {
      try { state.sparringCoachEventSource.close(); } catch {}
      state.sparringCoachEventSource = null;
    }
    if (!sessionId) return;
    const es = new EventSource(`/api/sparring/${encodeURIComponent(sessionId)}/coach-stream`);
    es.addEventListener('coach_update', (evt) => {
      try {
        const payload = JSON.parse(evt.data);
        applyBackgroundCoachUpdate(payload);
      } catch {
        // Ignore malformed SSE chunk
      }
    });
    state.sparringCoachEventSource = es;
  }

  function applyBackgroundCoachUpdate(payload) {
    const s = state.sparringSession;
    if (!s || payload.session_id !== s.session_id) return;

    // Merge ONLY coach analysis & turns without touching live board stones or active variation overlay!
    if (Array.isArray(payload.turns)) s.turns = payload.turns;
    if (payload.live_stats) s.live_stats = payload.live_stats;
    if (payload.analysis) s.analysis = payload.analysis;
    if (Array.isArray(payload.dragons)) s.dragons = payload.dragons;
    if (payload.score_bill) s.score_bill = payload.score_bill;

    const isPlaying = s.status === 'playing';
    const selfLead = s.user_color === 'B' ? s.analysis.scoreLead : -s.analysis.scoreLead;
    const leadText =
      selfLead >= 1.5
        ? `你领先 +${selfLead.toFixed(1)} 目`
        : selfLead <= -1.5
          ? `你落后 ${selfLead.toFixed(1)} 目`
          : `均势 ${selfLead >= 0 ? '+' : ''}${selfLead.toFixed(1)} 目`;
    document.getElementById('sparringScoreTag').textContent = leadText;

    const st = s.live_stats;
    document.getElementById('sparringStatsStrip').innerHTML = `
      对手: <strong>${escapeHtml(s.opponent_label)}</strong> ｜
      你已落子 <strong>${st.user_moves}</strong> 手 ｜
      好手率: <strong style="color:#86efac">${st.good_rate}%</strong> ｜
      大勺(≥4目): <strong style="color:${st.blunders > 0 ? '#fca5a5' : '#86efac'}">${st.blunders} 次</strong> ｜
      均手损益: <strong>${st.avg_loss} 目</strong>
      ${!isPlaying ? ` ｜ <strong>最终结果: ${s.result}</strong>` : ''}
    `;

    if (s.score_bill) {
      document.getElementById('sparringBillCard').classList.remove('hidden');
      const fmt = (v) => (v > 0 ? `+${v}` : `${v}`);
      document.getElementById('sparringBillGrid').innerHTML = `
        <div class="bill-item"><div class="lbl">确定实地差</div><div class="val">${fmt(s.score_bill.territory_diff)} 目</div></div>
        <div class="bill-item"><div class="lbl">厚薄与潜力差</div><div class="val">${fmt(s.score_bill.potential_diff)} 目</div></div>
        <div class="bill-item"><div class="lbl">死子与提子收入</div><div class="val">${fmt(s.score_bill.dead_and_captures_diff)} 目</div></div>
        <div class="bill-item"><div class="lbl">贴目调整</div><div class="val">${fmt(s.score_bill.komi_black_penalty)} 目</div></div>
      `;
    }

    if (state.activeTab === 'sparring' && !state.varPlayer.active && payload.analysis && payload.analysis.ownership_grid) {
      boardCanvas.setState({
        ownership: payload.analysis.ownership_grid,
        dragons: payload.dragons || []
      });
    }

    _renderSparringCoachFeed(s);
  }

  async function submitSparringMove(coord) {
    const s = state.sparringSession;
    if (!s) return;
    state.sparringQaId = null; // New move starts fresh Q&A context
    setSparringBusy(true, `已落子 ${coord}，对手正在思考应手...`);
    document.getElementById('sparringHintBox').classList.add('hidden');

    try {
      const res = await fetch(`/api/sparring/${encodeURIComponent(s.session_id)}/move/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ coord, coach_enabled: true, async_coach: true })
      });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() || '';

        for (const blk of blocks) {
          let evtType = 'message';
          let evtData = '';
          for (const ln of blk.split('\n')) {
            if (ln.startsWith('event:')) evtType = ln.slice(6).trim();
            else if (ln.startsWith('data:')) evtData += ln.slice(5).trim();
          }
          if (!evtData) continue;
          const payload = JSON.parse(evtData);

          if (evtType === 'stage') {
            document.getElementById('sparringLiveStatus').textContent = state.sparringCoachVisible
              ? payload.label
              : '对手思考与后台记录中...';
          } else if (evtType === 'error_msg') {
            alert(payload.error);
          } else if (evtType === 'result' && payload.session) {
            renderSparringSession(payload.session);
          }
        }
      }
    } catch (err) {
      alert(err.message);
    } finally {
      setSparringBusy(false);
    }
  }

  function setSparringBusy(busy, statusText = '') {
    state.sparringBusy = busy;
    boardCanvas.setState({ sparringWaiting: busy });
    const badge = document.getElementById('sparringTurnBadge');
    if (busy) {
      badge.className = 'turn-badge thinking';
      badge.textContent = statusText || 'KataGo 思考中...';
      document.getElementById('sparringLiveStatus').textContent = statusText || '引擎分析中...';
    }
  }

  function renderSparringSession(s) {
    state.sparringSession = s;
    const isPlaying = s.status === 'playing';
    const userSideZh = s.user_color === 'B' ? '执黑' : '执白';

    const modePrefix = s.training_mode && s.training_mode !== 'full' ? `[${s.training_mode_label}] ` : '';
    document.getElementById('boardTitle').textContent =
      `${modePrefix}对弈中 (${userSideZh}) vs ${s.opponent_label} · 第 ${s.move_no} 手`;
    document.getElementById('boardMeta').textContent =
      `提子 黑:${s.captures.B} 白:${s.captures.W} ｜ 贴目 ${s.komi} 目`;

    const badge = document.getElementById('sparringTurnBadge');
    if (!isPlaying) {
      badge.className = 'turn-badge finished';
      badge.textContent = `🏁 终局结果: ${s.result}`;
    } else {
      badge.className = 'turn-badge';
      badge.textContent = s.to_play === s.user_color ? `轮到你 (${userSideZh}) 落子` : '对手思考中...';
    }

    const lead = s.analysis.scoreLead;
    document.getElementById('sparringScoreTag').textContent =
      lead > 0.5 ? `黑领先 +${lead.toFixed(1)} 目` : lead < -0.5 ? `白领先 +${Math.abs(lead).toFixed(1)} 目` : '均势 0.0 目';

    document.getElementById('sparringLiveStatus').textContent =
      `第 ${s.move_no} 手就绪`;

    // Enable controls (disable Undo at the generated starting move_no for middlegame/endgame training)
    const minUndoMove = typeof s.start_move_no === 'number' ? s.start_move_no : (s.user_color === 'W' ? 1 : 0);
    document.getElementById('btnSparringUndo').disabled = s.move_no <= minUndoMove;
    document.getElementById('btnSparringPass').disabled = !isPlaying;
    document.getElementById('btnHintL1').disabled = !isPlaying;
    document.getElementById('btnHintL2').disabled = !isPlaying;
    document.getElementById('btnSparringScore').disabled = !isPlaying || s.move_no < 4;
    document.getElementById('btnSparringResign').disabled = !isPlaying;
    document.getElementById('sparringQaInput').disabled = false;
    document.getElementById('btnSparringQaSend').disabled = false;
    document.getElementById('btnSaveSparringReview').classList.toggle('hidden', s.move_no < 4);

    // Live performance strip
    const st = s.live_stats;
    document.getElementById('sparringStatsStrip').innerHTML = `
      对手: <strong>${escapeHtml(s.opponent_label)}</strong> ｜
      你已落子 <strong>${st.user_moves}</strong> 手 ｜
      好手率: <strong style="color:#86efac">${st.good_rate}%</strong> ｜
      大勺(≥4目): <strong style="color:${st.blunders > 0 ? '#fca5a5' : '#86efac'}">${st.blunders} 次</strong> ｜
      均手损益: <strong>${st.avg_loss} 目</strong>
      ${!isPlaying ? ` ｜ <strong>最终结果: ${s.result}</strong>` : ''}
    `;

    // Update 4D Score Bill
    if (s.score_bill) {
      document.getElementById('sparringBillCard').classList.remove('hidden');
      const fmt = (v) => (v > 0 ? `+${v}` : `${v}`);
      document.getElementById('sparringBillGrid').innerHTML = `
        <div class="bill-item"><div class="lbl">确定实地差</div><div class="val">${fmt(s.score_bill.territory_diff)} 目</div></div>
        <div class="bill-item"><div class="lbl">厚薄与潜力差</div><div class="val">${fmt(s.score_bill.potential_diff)} 目</div></div>
        <div class="bill-item"><div class="lbl">死子与提子收入</div><div class="val">${fmt(s.score_bill.dead_and_captures_diff)} 目</div></div>
        <div class="bill-item"><div class="lbl">贴目调整</div><div class="val">${fmt(s.score_bill.komi_black_penalty)} 目</div></div>
      `;
    }

    // Render board (keep current interaction mode unless not in sparring tab)
    if (state.activeTab === 'sparring') {
      boardCanvas.setState({
        activeBbox: null,
        userStoneColor: s.user_color,
        stones: s.stones,
        lastMove: s.last_move,
        ownership: s.analysis.ownership_grid,
        dragons: s.dragons || [],
        candidates: [],
        overlaySequence: []
      });
    }

    // Render Coach Commentary Feed (newest at bottom, auto-scroll)
    _renderSparringCoachFeed(s);
  }

  function _renderSparringCoachFeed(s) {
    const feed = document.getElementById('sparringCoachFeed');
    if (!s.turns || s.turns.length === 0) {
      feed.innerHTML = '<div class="empty-tip">棋盘已就绪！点击左侧任意星位/小目落子开局，教练将实时跟盘点评。</div>';
      applySparringCoachVisibility();
      return;
    }

    const prevScrollTop = feed.scrollTop;
    const wasNearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;

    feed.innerHTML = s.turns
      .map((t) => {
        const who = t.actor === 'user' ? `你 (${t.color === 'B' ? '黑' : '白'})` : `KataGo (${t.color === 'B' ? '黑' : '白'})`;
        const tagClass = `tag-${t.eval_tag || 'normal'}`;
        const isSelected = state.sparringSelectedTurnMoveNo === t.move_no;
        const hasVar = t.actor === 'user' && Array.isArray(t.best_variation) && t.best_variation.length > 0;
        const srcBadge = t.render_source === 'llm_validated'
          ? '<span class="anchor-chip" style="background:rgba(168,85,247,0.22);color:#e9d5ff">✨ LLM 精讲</span>'
          : t.render_source === 'pending'
            ? '<span class="muted-sm">⏳ 后台分析中...</span>'
            : t.render_source === 'muted'
              ? '<span class="muted-sm">🔇 静音</span>'
              : '<span class="muted-sm">⚡ 模板</span>';
        const leadMeta = t.render_source === 'pending'
          ? '分析中'
          : `黑目差 ${t.score_lead_black > 0 ? '+' : ''}${t.score_lead_black}`;
        const selBadge = isSelected
          ? '<span class="coach-select-badge">📌 提问已锁定此手前盘面</span>'
          : '';
        return `
          <div class="coach-card ${tagClass}${isSelected ? ' selected' : ''}" data-turn-move="${t.move_no}" title="${isSelected ? '再次点击取消选中，提问回归当前盘面' : '点击选中此手，基于此手落下前的盘面进行提问'}">
            <div class="coach-card-head">
              <span><strong>第 ${t.move_no} 手 · ${who} → ${t.coord}</strong> ${srcBadge}${selBadge}</span>
              <span>${leadMeta}</span>
            </div>
            <div>${escapeHtml(t.commentary)}</div>
            ${
              hasVar
                ? `<div class="var-pills">
                    <button class="var-btn" data-spvar='${JSON.stringify(t.best_variation)}' data-spcolor="${t.color}" data-spmove="${t.move_no}">▶ 棋盘演示正着 VAR_1 (${t.best_variation.length}手: ${t.best_variation.slice(0, 6).join('→')}${t.best_variation.length > 6 ? '…' : ''})</button>
                   </div>`
                : ''
            }
            <div class="inline-turn-qa hidden" data-turn-qa="${t.move_no}"></div>
          </div>
        `;
      })
      .join('');

    // Re-hydrate any inline Q&A boxes attached to specific turns (persists across background coach_update!)
    feed.querySelectorAll('[data-turn-qa]').forEach((box) => {
      const mNo = parseInt(box.dataset.turnQa, 10);
      const items = state.sparringTurnQaMap[mNo];
      if (!Array.isArray(items) || items.length === 0) return;
      box.classList.remove('hidden');
      for (const item of items) {
        const userDiv = document.createElement('div');
        userDiv.className = 'qa-msg user';
        userDiv.innerHTML = `<strong>你 (第 ${mNo} 手前盘面):</strong> ${escapeHtml(item.question)}`;
        box.appendChild(userDiv);

        const agentDiv = document.createElement('div');
        agentDiv.className = 'qa-msg agent';
        if (item.loading) {
          agentDiv.innerHTML = '<span class="muted-sm">正在基于该手落下前盘面取证...</span>';
        } else if (item.error) {
          agentDiv.className = 'qa-msg anchor-warn';
          agentDiv.textContent = item.error;
        } else if (item.payload) {
          renderFinalQaResult(agentDiv, item.payload, true);
        }
        box.appendChild(agentDiv);
      }
    });

    // Click-to-select / click-again-to-deselect turn card for targeted Q&A
    feed.querySelectorAll('.coach-card[data-turn-move]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button, details, summary, .inline-turn-qa')) return;
        const mNo = parseInt(card.dataset.turnMove, 10);
        if (!Number.isFinite(mNo)) return;
        if (state.sparringSelectedTurnMoveNo === mNo) {
          state.sparringSelectedTurnMoveNo = null;
        } else {
          state.sparringSelectedTurnMoveNo = mNo;
        }
        state.sparringQaId = null; // Switching target move resets Q&A session context
        renderSparringAnchors();
        _renderSparringCoachFeed(state.sparringSession);
      });
    });

    feed.querySelectorAll('[data-spvar]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const line = JSON.parse(btn.dataset.spvar);
        const startC = btn.dataset.spcolor || 'B';
        const turnMoveNo = parseInt(btn.dataset.spmove, 10);

        // CRITICAL: Roll back board base stones to move (turnMoveNo - 1) so the blunder stone
        // and any subsequent AI reply are completely hidden during correct-variation replay!
        let baseStones = s.stones;
        let baseLastMove = s.last_move;
        if (Number.isFinite(turnMoveNo) && turnMoveNo >= 1) {
          try {
            const snap = await api(`/api/sparring/${encodeURIComponent(s.session_id)}/board?move=${turnMoveNo - 1}`);
            baseStones = snap.board.stones;
            baseLastMove = snap.board.last_move;
          } catch (err) {
            console.error('Failed to load historical board snapshot:', err);
          }
        }

        startVariationPreview(line, startC, {
          label: `第 ${turnMoveNo} 手正解 VAR_1`,
          baseStones,
          baseLastMove,
          baseMoveNo: Number.isFinite(turnMoveNo) && turnMoveNo >= 1 ? turnMoveNo - 1 : null,
          tab: 'sparring'
        });
      });
    });

    if (state.sparringSelectedTurnMoveNo !== null) {
      feed.scrollTop = prevScrollTop;
    } else if (wasNearBottom) {
      feed.scrollTop = feed.scrollHeight;
    } else {
      feed.scrollTop = prevScrollTop;
    }
    applySparringCoachVisibility();
  }

  async function requestSparringHint(level) {
    if (!state.sparringSession) return;
    const box = document.getElementById('sparringHintBox');
    box.classList.remove('hidden');
    box.textContent = level === 1 ? '教练正在评估全局急所方向...' : '教练正在计算双视角最佳选点...';
    try {
      const data = await api(`/api/sparring/${encodeURIComponent(state.sparringSession.session_id)}/hint`, {
        method: 'POST',
        body: JSON.stringify({ level })
      });
      const h = data.hint;
      box.innerHTML = escapeHtml(h.hint);
      if (level === 2 && h.pv && h.pv.length > 0) {
        const btn = document.createElement('button');
        btn.className = 'btn-xs';
        btn.style.marginLeft = '8px';
        btn.textContent = '▶ 在棋盘预览推荐变化';
        btn.addEventListener('click', () => {
          startVariationPreview(h.pv, state.sparringSession.to_play, {
            label: '二级提示推荐变化',
            tab: 'sparring'
          });
        });
        box.appendChild(btn);
      }
    } catch (err) {
      box.textContent = err.message;
    }
  }

  async function finishSparring(action) {
    if (!state.sparringSession) return;
    try {
      setSparringBusy(true, action === 'resign' ? '正在结束对局...' : '正在用客观主模型数子结算...');
      const data = await api(`/api/sparring/${encodeURIComponent(state.sparringSession.session_id)}/finish`, {
        method: 'POST',
        body: JSON.stringify({ action })
      });
      renderSparringSession(data.session);
    } catch (err) {
      alert(err.message);
    } finally {
      setSparringBusy(false);
    }
  }

  async function submitSparringQa(question) {
    const selectedMoveNo = state.sparringSelectedTurnMoveNo;

    // Priority 1: User clicked a specific move K in the coach analysis list -> analyze board BEFORE move K (K-1)
    //             and display the Q&A answer box directly underneath move K's card!
    if (selectedMoveNo !== null) {
      const baseMoveNo = Math.max(0, selectedMoveNo - 1);
      if (!state.sparringTurnQaMap[selectedMoveNo]) {
        state.sparringTurnQaMap[selectedMoveNo] = [];
      }
      const entry = { question, loading: true, payload: null, error: null };
      state.sparringTurnQaMap[selectedMoveNo].push(entry);
      _renderSparringCoachFeed(state.sparringSession);

      // Scroll the selected move card into view so the user sees the inline Q&A box immediately
      const targetCard = document.querySelector(`.coach-card[data-turn-move="${selectedMoveNo}"]`);
      if (targetCard) targetCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

      try {
        const data = await api('/api/qa/ask', {
          method: 'POST',
          body: JSON.stringify({
            qa_id: state.sparringQaId,
            sparring_id: state.sparringSession.session_id,
            sparring_move_no: baseMoveNo,
            question,
            anchors: state.sparringAnchors
          })
        });
        if (data.qa_id) state.sparringQaId = data.qa_id;
        entry.loading = false;
        entry.payload = data;
      } catch (err) {
        entry.loading = false;
        entry.error = err.message;
      }
      _renderSparringCoachFeed(state.sparringSession);
      const updatedCard = document.querySelector(`.coach-card[data-turn-move="${selectedMoveNo}"]`);
      if (updatedCard) updatedCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }

    // Default (no move selected): analyze current live board (or active rolled-back variation) and render in #sparringQaList
    const list = document.getElementById('sparringQaList');
    const activeBaseMove =
      state.varPlayer.active &&
      state.varPlayer.tab === 'sparring' &&
      typeof state.varPlayer.baseMoveNo === 'number'
        ? state.varPlayer.baseMoveNo
        : null;
    const displayMoveNo = activeBaseMove !== null ? `${activeBaseMove} 手前盘面` : `第 ${state.sparringSession.move_no} 手`;

    const userDiv = document.createElement('div');
    userDiv.className = 'qa-msg user';
    userDiv.innerHTML = `<strong>你 (${displayMoveNo}):</strong> ${escapeHtml(question)}`;
    list.appendChild(userDiv);

    const agentDiv = document.createElement('div');
    agentDiv.className = 'qa-msg agent';
    agentDiv.innerHTML = '<span class="muted-sm">正在基于当前对弈盘面取证...</span>';
    list.appendChild(agentDiv);
    list.scrollTop = list.scrollHeight;

    try {
      const data = await api('/api/qa/ask', {
        method: 'POST',
        body: JSON.stringify({
          qa_id: state.sparringQaId,
          sparring_id: state.sparringSession.session_id,
          sparring_move_no: activeBaseMove,
          question,
          anchors: state.sparringAnchors
        })
      });
      if (data.qa_id) state.sparringQaId = data.qa_id;
      renderFinalQaResult(agentDiv, data, true);
      list.scrollTop = list.scrollHeight;
    } catch (err) {
      agentDiv.className = 'qa-msg anchor-warn';
      agentDiv.textContent = err.message;
    }
  }

  // ==================== MODULE 2: FOX REVIEW & SOCRATIC Q&A ====================
  function bindReviewControls() {
    document.getElementById('btnLoadDemoSgf').addEventListener('click', async () => {
      const btn = document.getElementById('btnLoadDemoSgf');
      btn.disabled = true;
      btn.textContent = '正在双视角复盘分析...';
      try {
        const data = await api('/api/review/demo', { method: 'POST', body: '{}' });
        await onGameReviewed(data.report);
        await refreshStatus();
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '⚡ 一键载入野狐实测样本 (KM[375])';
      }
    });

    document.getElementById('sgfFileInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const base64 = btoa(binary);

      try {
        document.getElementById('reviewSummaryBar').textContent = `正在解析并双视角复盘 ${file.name}...`;
        const data = await api('/api/review/import', {
          method: 'POST',
          body: JSON.stringify({ sgf_base64: base64 })
        });
        await onGameReviewed(data.report);
        await refreshStatus();
      } catch (err) {
        alert(err.message);
      }
      e.target.value = '';
    });

    document.getElementById('savedGamesSelect').addEventListener('change', async (e) => {
      const gid = e.target.value;
      if (!gid) return;
      const data = await api(`/api/games/${encodeURIComponent(gid)}`);
      await onGameReviewed(data.report);
    });

    document.getElementById('btnFirstMove').addEventListener('click', () => {
      const minMove = (state.currentGame && state.currentGame.start_move_no) || 0;
      jumpToMove(minMove);
    });
    document.getElementById('btnPrev10').addEventListener('click', () => jumpToMove(state.currentMoveNo - 10));
    document.getElementById('btnPrevMove').addEventListener('click', () => jumpToMove(state.currentMoveNo - 1));
    document.getElementById('btnNextMove').addEventListener('click', () => jumpToMove(state.currentMoveNo + 1));
    document.getElementById('btnNext10').addEventListener('click', () => jumpToMove(state.currentMoveNo + 10));
    document.getElementById('btnLastMove').addEventListener('click', () => {
      if (state.currentGame) jumpToMove(state.currentGame.total_moves);
    });
    document.getElementById('moveSlider').addEventListener('input', (e) => jumpToMove(parseInt(e.target.value, 10)));

    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;

      // Priority 1: When a variation demonstration is active, ← / → step through the variation path!
      if (state.varPlayer.active) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          stepVarPreview(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          stepVarPreview(1);
          return;
        }
        if (e.key === 'Home') {
          e.preventDefault();
          setVarPreviewStep(1);
          return;
        }
        if (e.key === 'End') {
          e.preventDefault();
          setVarPreviewStep(state.varPlayer.fullSeq.length);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          exitVariationPreview({ restoreBoard: true });
          return;
        }
      }

      // Priority 2: Normal main-game navigation in Review or Joseki Study tab
      if (state.activeTab === 'joseki') {
        const js = state.josekiStudy;
        if (js.snapshots.length > 0) {
          if (e.key === 'ArrowLeft') jumpJosekiStudyMove(js.viewIndex - 1);
          if (e.key === 'ArrowRight') jumpJosekiStudyMove(js.viewIndex + 1);
          if (e.key === 'Home') jumpJosekiStudyMove(0);
          if (e.key === 'End') jumpJosekiStudyMove(js.snapshots.length - 1);
        }
        return;
      }
      if (state.activeTab !== 'review' || !state.currentGame) return;
      const minMove = state.currentGame.start_move_no || 0;
      if (e.key === 'ArrowLeft') jumpToMove(state.currentMoveNo - 1);
      if (e.key === 'ArrowRight') jumpToMove(state.currentMoveNo + 1);
      if (e.key === 'Home') jumpToMove(minMove);
      if (e.key === 'End') jumpToMove(state.currentGame.total_moves);
    });

    document.getElementById('btnClearOverlay').addEventListener('click', () => {
      exitVariationPreview({ restoreBoard: true });
    });

    document.getElementById('chkCandidates').addEventListener('change', (e) =>
      boardCanvas.setState({ showCandidates: e.target.checked })
    );
    document.getElementById('chkOwnership').addEventListener('change', (e) =>
      boardCanvas.setState({ showOwnership: e.target.checked })
    );
    document.getElementById('chkDragons').addEventListener('change', (e) =>
      boardCanvas.setState({ showDragons: e.target.checked })
    );

    document.querySelectorAll('.anchor-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.anchor-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        boardCanvas.setState({ interactionMode: btn.dataset.mode });
      });
    });

    document.getElementById('btnClearAnchors').addEventListener('click', () => {
      state.anchors = [];
      boardCanvas.setState({ selectedRegion: [], selectedDragon: null, trialMove: null, trialSequence: [] });
      renderAnchorsBar();
    });

    const curveCanvas = document.getElementById('scoreCurveCanvas');
    curveCanvas.addEventListener('click', (e) => {
      if (!state.currentGame) return;
      const rect = curveCanvas.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const minMove = state.currentGame.start_move_no || 0;
      const span = Math.max(0, state.currentGame.total_moves - minMove);
      jumpToMove(minMove + Math.round(ratio * span), { fromCurve: true });
    });
  }

  async function loadGamesDropdown() {
    const data = await api('/api/games');
    const sel = document.getElementById('savedGamesSelect');
    sel.innerHTML = '<option value="">历史复盘记录...</option>';
    for (const g of data.games) {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = `${g.played_at} ${g.black_name}(${g.black_rank}) vs ${g.white_name}(${g.white_rank}) [${g.result}]`;
      sel.appendChild(opt);
    }
  }

  async function onGameReviewed(report) {
    state.currentGame = report;
    state.qaId = null;
    state.targetNodeId = null;
    document.getElementById('qaBranchBadge').textContent = '节点: root';
    document.getElementById('qaChatList').innerHTML = '';

    await loadGamesDropdown();
    const minMove = report.start_move_no || 0;
    const slider = document.getElementById('moveSlider');
    slider.min = String(minMove);
    slider.max = String(report.total_moves);

    const s = report.summary;
    const josekiText =
      report.joseki_hits && report.joseki_hits.length > 0
        ? `命中定式: ${report.joseki_hits.map((h) => `${h.corner}「${h.joseki_name}」`).join('、')}`
        : '前序未命中标准定式库';
    document.getElementById('reviewSummaryBar').innerHTML = `
      <strong>黑 ${escapeHtml(report.black_name)} (${report.black_rank}) vs 白 ${escapeHtml(report.white_name)} (${report.white_rank})</strong>
      ｜ 结果: <strong>${report.result}</strong> ｜ 贴目: <strong>${report.komi} 目</strong><br/>
      大勺(≥6目): <strong>${s.big_blunders} 处</strong> ｜ 均手损失: <strong>${s.avg_loss} 目</strong> ｜ 头号短板: <strong>${s.top_issue}</strong> ｜ ${josekiText}<br/>
      <span class="muted-sm">⏱ 用时诊断: ${escapeHtml(report.time_diagnostics.note)}</span>
    `;

    const listEl = document.getElementById('blundersList');
    if (!report.points || report.points.length === 0) {
      listEl.innerHTML = '<div class="empty-tip">本局发挥非常稳定，未检出明显失误点！</div>';
    } else {
      listEl.innerHTML = report.points
        .map(
          (pt, idx) => `
          <div class="blunder-item">
            <div class="blunder-top">
              <div>
                <strong>#${idx + 1} · 第 ${pt.move} 手 (${pt.coord})</strong>
                <span class="tag-issue">${escapeHtml(pt.type)}</span>
              </div>
              <div class="loss-metrics">
                ${
                  pt.winrate_drop_pct !== undefined
                    ? `胜率骤降 -${pt.winrate_drop_pct}% (${pt.winrate_before_pct}%→${pt.winrate_after_pct}%) ｜ `
                    : ''
                }客观亏 ${pt.obj_loss} 目 ｜ 实战亏 ${pt.prac_loss} 目
              </div>
            </div>
            <div>${escapeHtml(pt.plain)}</div>
            <div class="muted-sm">
              AI 最佳: <strong>${pt.ai_best}</strong>
              ｜ 同段位学得会的好手: <strong>${pt.human_recommend}</strong>
              ${pt.is_ai_only_tesuji ? ' <span class="anchor-chip">AI高难手顺已平滑替换</span>' : ''}
              ｜ 证据ID: <code>${pt.evidence_id}</code>
            </div>
            <div class="blunder-actions">
              <button class="btn-xs" data-jump="${pt.move}">📍 跳至第 ${pt.move} 手</button>
              <button class="btn-xs" data-showline='${JSON.stringify(pt.best_line)}' data-linemove="${pt.move - 1}">▶ 演示正解线</button>
            </div>
          </div>
        `
        )
        .join('');

      listEl.querySelectorAll('[data-jump]').forEach((b) =>
        b.addEventListener('click', () => jumpToMove(parseInt(b.dataset.jump, 10)))
      );
      listEl.querySelectorAll('[data-showline]').forEach((b) =>
        b.addEventListener('click', async () => {
          const baseM = parseInt(b.dataset.linemove, 10);
          const line = JSON.parse(b.dataset.showline);
          await jumpToMove(baseM);
          previewSequenceOnBoard(line, state.currentPosition ? state.currentPosition.to_play : 'B');
        })
      );
    }

    const firstBlunderMove = report.points && report.points[0] ? report.points[0].move : report.total_moves;
    await jumpToMove(firstBlunderMove);
  }

  async function jumpToMove(moveNo, opts = {}) {
    if (!state.currentGame) return;
    exitVariationPreview({ restoreBoard: false });
    const minMove = state.currentGame.start_move_no || 0;
    const clamped = Math.max(minMove, Math.min(state.currentGame.total_moves, moveNo));
    if (clamped !== state.currentMoveNo) {
      state.qaId = null;
      state.targetNodeId = null;
    }
    state.currentMoveNo = clamped;
    const reqId = ++state.reviewCommentReqId;
    document.getElementById('moveSlider').value = String(clamped);
    document.getElementById('moveCounterLabel').textContent = `${clamped} / ${state.currentGame.total_moves}`;
    document.getElementById('btnClearOverlay').classList.add('hidden');

    const data = await api(`/api/games/${encodeURIComponent(state.currentGame.game_id)}/position?move=${clamped}`);
    if (reqId !== state.reviewCommentReqId) return; // User already jumped to another move
    const pos = data.position;
    state.currentPosition = pos;

    document.getElementById('boardTitle').textContent =
      `${state.currentGame.black_name} vs ${state.currentGame.white_name} · 第 ${clamped} 手 ${pos.played_coord ? `(${pos.played_coord})` : '(开局)'}`;
    document.getElementById('boardMeta').textContent =
      `提子 黑:${pos.captures.B} 白:${pos.captures.W} ｜ 贴目 ${pos.komi} 目 ｜ 轮${pos.to_play === 'B' ? '黑' : '白'}下`;

    const wrBlack = Number(((pos.analysis.winrate ?? 0.5) * 100).toFixed(1));
    const wrWhite = Number((100 - wrBlack).toFixed(1));
    document.getElementById('currentScoreTag').textContent =
      `黑胜率 ${wrBlack.toFixed(1)}% ｜ 白胜率 ${wrWhite.toFixed(1)}%`;

    boardCanvas.setState({
      activeBbox: null,
      stones: pos.stones,
      lastMove: pos.played_coord,
      lastMoveWinrateDelta: pos.played_winrate_delta_pct ?? null,
      candidates: pos.analysis.moveInfos || [],
      rootWinrateBlack: pos.analysis.winrate ?? 0.5,
      currentToPlay: pos.to_play,
      ownership: pos.analysis.ownership_grid,
      dragons: pos.dragons || [],
      overlaySequence: []
    });

    const willAutoLlm = Boolean(
      opts.fromCurve &&
      clamped >= 1 &&
      state.llmConfigured &&
      pos.move_commentary &&
      pos.move_commentary.source !== 'llm_coach'
    );
    renderReviewMoveCommentary(pos.move_commentary, { llmLoading: willAutoLlm });
    renderScoreBill(pos.score_bill);
    drawScoreCurve();

    // Highlight matching blunder item in the list if present
    document.querySelectorAll('#blundersList .blunder-item').forEach((el) => {
      const jumpBtn = el.querySelector('[data-jump]');
      const m = jumpBtn ? parseInt(jumpBtn.dataset.jump, 10) : -1;
      el.classList.toggle('active-move', m === clamped);
    });

    if (willAutoLlm) {
      fetchReviewMoveLlmCommentary(state.currentGame.game_id, clamped, reqId);
    }
  }

  function renderReviewMoveCommentary(mc, { llmLoading = false } = {}) {
    const card = document.getElementById('reviewMoveCommentCard');
    if (!card) return;
    if (!mc) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden', 'tag-good', 'tag-inaccuracy', 'tag-blunder', 'tag-opening');
    const tag = mc.eval_tag || 'opening';
    card.classList.add(`tag-${tag}`);

    const titleEl = document.getElementById('reviewMoveCommentTitle');
    const badgeEl = document.getElementById('reviewMoveEvalBadge');
    const metricsEl = document.getElementById('reviewMoveMetrics');
    const bodyEl = document.getElementById('reviewMoveCommentBody');
    const actionsEl = document.getElementById('reviewMoveCommentActions');

    if (mc.move_no === 0 || tag === 'opening') {
      titleEl.textContent = '📍 起始盘面点评';
      badgeEl.textContent = '开局';
      badgeEl.className = 'move-eval-badge';
      metricsEl.textContent = '';
    } else {
      const sideZh = mc.color === 'B' ? '黑' : '白';
      const roleZh = mc.is_user_move ? '你方' : '对手';
      titleEl.textContent = `第 ${mc.move_no} 手 · ${sideZh} ${mc.coord || 'PASS'}（${roleZh}）`;
      const tagMap = {
        good: { label: '✅ 好手/正着', cls: 'tag-good' },
        inaccuracy: { label: '⚠️ 稍缓', cls: 'tag-inaccuracy' },
        blunder: { label: '❌ 问题手', cls: 'tag-blunder' }
      };
      const meta = tagMap[tag] || { label: '点评', cls: '' };
      badgeEl.textContent = meta.label;
      badgeEl.className = `move-eval-badge ${meta.cls}`;

      const parts = [];
      if (typeof mc.winrate_delta_pct === 'number') {
        const sign = mc.winrate_delta_pct >= 0 ? '+' : '';
        parts.push(`胜率 ${sign}${mc.winrate_delta_pct}%`);
      }
      if (typeof mc.obj_loss === 'number' && mc.obj_loss > 0) {
        parts.push(`客观亏 ${mc.obj_loss} 目`);
      }
      parts.push(mc.source === 'llm_coach' ? '✨ LLM精讲' : '⚡ 引擎快评');
      metricsEl.textContent = parts.join(' ｜ ');
    }

    bodyEl.textContent = mc.commentary || '';

    const btns = [];
    if (mc.move_no >= 1 && Array.isArray(mc.best_line) && mc.best_line.length > 0 && mc.coord !== mc.ai_best) {
      btns.push(
        `<button class="btn-xs" id="btnReviewShowBestLine">▶ 演示正解变化 (${escapeHtml(mc.ai_best || mc.best_line[0])} 起)</button>`
      );
    }
    if (mc.move_no >= 1 && state.llmConfigured) {
      if (llmLoading) {
        btns.push(`<span class="muted-sm">⏳ 正在生成 LLM 深度点评...</span>`);
      } else if (mc.source !== 'llm_coach') {
        btns.push(`<button class="btn-xs" id="btnReviewAskLlm">✨ LLM 深度点评此手</button>`);
      }
    }
    actionsEl.innerHTML = btns.join('');

    const btnShow = document.getElementById('btnReviewShowBestLine');
    if (btnShow) {
      btnShow.addEventListener('click', async () => {
        const targetBase = Math.max(0, mc.move_no - 1);
        await jumpToMove(targetBase);
        previewSequenceOnBoard(mc.best_line, state.currentPosition ? state.currentPosition.to_play : mc.color || 'B');
      });
    }

    const btnLlm = document.getElementById('btnReviewAskLlm');
    if (btnLlm && state.currentGame) {
      btnLlm.addEventListener('click', () => {
        const reqId = state.reviewCommentReqId;
        renderReviewMoveCommentary(mc, { llmLoading: true });
        fetchReviewMoveLlmCommentary(state.currentGame.game_id, mc.move_no, reqId);
      });
    }
  }

  async function fetchReviewMoveLlmCommentary(gameId, moveNo, reqId) {
    try {
      const res = await api(`/api/games/${encodeURIComponent(gameId)}/move-commentary`, {
        method: 'POST',
        body: JSON.stringify({ move_no: moveNo })
      });
      if (reqId !== state.reviewCommentReqId) return; // Stale response; user moved on
      if (res && res.move_commentary) {
        if (state.currentPosition && state.currentPosition.move_no === moveNo) {
          state.currentPosition.move_commentary = res.move_commentary;
        }
        renderReviewMoveCommentary(res.move_commentary, { llmLoading: false });
      }
    } catch {
      if (reqId !== state.reviewCommentReqId) return;
      if (state.currentPosition && state.currentPosition.move_commentary) {
        renderReviewMoveCommentary(state.currentPosition.move_commentary, { llmLoading: false });
      }
    }
  }

  function renderScoreBill(bill) {
    if (!bill) return;
    const card = document.getElementById('scoreBillCard');
    card.classList.remove('hidden');
    const fmt = (v) => (v > 0 ? `+${v}` : `${v}`);
    document.getElementById('scoreBillGrid').innerHTML = `
      <div class="bill-item"><div class="lbl">确定实地差</div><div class="val">${fmt(bill.territory_diff)} 目</div></div>
      <div class="bill-item"><div class="lbl">厚薄与潜力差</div><div class="val">${fmt(bill.potential_diff)} 目</div></div>
      <div class="bill-item"><div class="lbl">死子与提子收入</div><div class="val">${fmt(bill.dead_and_captures_diff)} 目</div></div>
      <div class="bill-item"><div class="lbl">贴目调整</div><div class="val">${fmt(bill.komi_black_penalty)} 目</div></div>
    `;
  }

  function drawScoreCurve() {
    if (!state.currentGame || !state.currentGame.score_curve) return;
    const canvas = document.getElementById('scoreCurveCanvas');
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // 50% Winrate midline
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.30)';
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Y-axis reference labels (100% / 50% / 0%)
    ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
    ctx.font = '10px "Segoe UI", sans-serif';
    ctx.fillText('100%', 4, 10);
    ctx.fillText('50%', 4, h / 2 - 3);
    ctx.fillText('0%', 4, h - 3);

    const curve = state.currentGame.score_curve;
    if (curve.length < 2) return;

    // Area fill under Black winrate curve
    ctx.beginPath();
    curve.forEach((pt, idx) => {
      const x = (idx / (curve.length - 1)) * w;
      const wr = Math.max(0, Math.min(1, pt.winrateBlack ?? 0.5));
      const y = (1 - wr) * (h - 6) + 3;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
    ctx.fill();

    // Black winrate line (KataGo highest-strength objective model)
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    curve.forEach((pt, idx) => {
      const x = (idx / (curve.length - 1)) * w;
      const wr = Math.max(0, Math.min(1, pt.winrateBlack ?? 0.5));
      const y = (1 - wr) * (h - 6) + 3;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Current move vertical cursor (aligned to start_move_no for middlegame/endgame training!)
    const minMove = state.currentGame.start_move_no || 0;
    const curIdx = Math.max(0, state.currentMoveNo - minMove);
    const curX = (curIdx / Math.max(1, curve.length - 1)) * w;
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(curX, 0);
    ctx.lineTo(curX, h);
    ctx.stroke();
  }

  // ==================== UNIFIED VARIATION STEPPER (← / →) ====================
  function bindVariationStepper() {
    const btnFirst = document.getElementById('btnVarFirst');
    const btnPrev = document.getElementById('btnVarPrev');
    const btnNext = document.getElementById('btnVarNext');
    const btnLast = document.getElementById('btnVarLast');
    const btnExit = document.getElementById('btnVarExit');
    if (btnFirst) btnFirst.addEventListener('click', () => setVarPreviewStep(1));
    if (btnPrev) btnPrev.addEventListener('click', () => stepVarPreview(-1));
    if (btnNext) btnNext.addEventListener('click', () => stepVarPreview(1));
    if (btnLast) btnLast.addEventListener('click', () => setVarPreviewStep(state.varPlayer.fullSeq.length));
    if (btnExit) btnExit.addEventListener('click', () => exitVariationPreview({ restoreBoard: true }));
  }

  function startVariationPreview(moves, startColor = 'B', opts = {}) {
    let c = startColor || 'B';
    const seq = (moves || [])
      .filter((m) => m && m !== 'PASS')
      .map((coord, i) => {
        const item = { color: c, coord, num: i + 1 };
        c = c === 'B' ? 'W' : 'B';
        return item;
      });
    if (seq.length === 0) return;

    state.varPlayer = {
      active: true,
      fullSeq: seq,
      step: seq.length, // Show full path immediately; press → to step from move 1, or ← to step back!
      label: opts.label || '变化演示',
      tab: opts.tab || state.activeTab,
      baseMoveNo: typeof opts.baseMoveNo === 'number' ? opts.baseMoveNo : null
    };

    const patch = { overlaySequence: seq };
    if (opts.baseStones) patch.stones = opts.baseStones;
    if (opts.baseLastMove !== undefined) patch.lastMove = opts.baseLastMove;
    boardCanvas.setState(patch);

    if (state.varPlayer.tab === 'sparring') {
      document.getElementById('btnSparringExitVar').classList.remove('hidden');
    } else if (state.varPlayer.tab === 'joseki') {
      const btn = document.getElementById('btnJosekiExitVar');
      if (btn) btn.classList.remove('hidden');
    } else {
      document.getElementById('btnClearOverlay').classList.remove('hidden');
    }
    _renderVarStepperBar();
  }

  function setVarPreviewStep(targetStep) {
    if (!state.varPlayer.active) return;
    const maxLen = state.varPlayer.fullSeq.length;
    state.varPlayer.step = Math.max(0, Math.min(maxLen, targetStep));
    boardCanvas.setState({
      overlaySequence: state.varPlayer.fullSeq.slice(0, state.varPlayer.step)
    });
    _renderVarStepperBar();
  }

  function stepVarPreview(delta) {
    if (!state.varPlayer.active) return;
    const maxLen = state.varPlayer.fullSeq.length;
    // Convenient UX: if already showing all moves and user presses →, start stepping from move 1!
    if (delta > 0 && state.varPlayer.step >= maxLen) {
      setVarPreviewStep(1);
      return;
    }
    setVarPreviewStep(state.varPlayer.step + delta);
  }

  function exitVariationPreview({ restoreBoard = true } = {}) {
    if (!state.varPlayer.active) return;
    const prevTab = state.varPlayer.tab;
    state.varPlayer = { active: false, fullSeq: [], step: 0, label: '', tab: state.activeTab, baseMoveNo: null };

    const bar = document.getElementById('variationStepperBar');
    if (bar) bar.classList.add('hidden');
    const spBtn = document.getElementById('btnSparringExitVar');
    if (spBtn) spBtn.classList.add('hidden');
    const revBtn = document.getElementById('btnClearOverlay');
    if (revBtn) revBtn.classList.add('hidden');
    const josBtn = document.getElementById('btnJosekiExitVar');
    if (josBtn) josBtn.classList.add('hidden');

    if (restoreBoard) {
      if (prevTab === 'sparring' && state.sparringSession) {
        boardCanvas.setState({
          stones: state.sparringSession.stones,
          lastMove: state.sparringSession.last_move,
          overlaySequence: []
        });
      } else if (prevTab === 'review' && state.currentPosition) {
        boardCanvas.setState({
          stones: state.currentPosition.stones,
          lastMove: state.currentPosition.played_coord,
          lastMoveWinrateDelta: state.currentPosition.played_winrate_delta_pct ?? null,
          overlaySequence: []
        });
      } else if (prevTab === 'joseki') {
        const snap = state.josekiStudy.snapshots[state.josekiStudy.viewIndex];
        if (snap) {
          boardCanvas.setState({
            stones: snap.stones,
            lastMove: snap.last_move,
            lastMoveWinrateDelta: snap.played_winrate_delta_pct ?? null,
            overlaySequence: []
          });
        } else {
          boardCanvas.setState({ overlaySequence: [] });
        }
      } else {
        boardCanvas.setState({ overlaySequence: [] });
      }
    }
  }

  function _renderVarStepperBar() {
    const bar = document.getElementById('variationStepperBar');
    if (!bar) return;
    if (!state.varPlayer.active) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    const { label, step, fullSeq } = state.varPlayer;
    const curItem = step > 0 ? fullSeq[step - 1] : null;
    const curMoveText = curItem ? ` (${curItem.color === 'B' ? '黑' : '白'} ${curItem.coord})` : ' (起始盘面)';
    document.getElementById('varStepperLabel').textContent = `变化演示：${label}`;
    document.getElementById('varStepperCounter').textContent = `第 ${step} / ${fullSeq.length} 手${curMoveText}`;
  }

  function previewSequenceOnBoard(moves, startColor = 'B', label = '变化演示') {
    startVariationPreview(moves, startColor, { label, tab: 'review' });
  }

  // ==================== SOCRATIC Q&A ====================
  function bindQaControls() {
    document.querySelectorAll('.chip-q').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.getElementById('qaInput').value = chip.dataset.q;
        submitQaQuestion(chip.dataset.q);
      });
    });

    document.getElementById('qaForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('qaInput');
      const q = input.value.trim();
      if (!q) return;
      input.value = '';
      submitQaQuestion(q);
    });
  }

  async function submitQaQuestion(question) {
    const chatList = document.getElementById('qaChatList');
    const userDiv = document.createElement('div');
    userDiv.className = 'qa-msg user';
    userDiv.innerHTML = `<strong>你 (手数 ${state.currentMoveNo}):</strong> ${escapeHtml(question)}`;
    chatList.appendChild(userDiv);

    const agentDiv = document.createElement('div');
    agentDiv.className = 'qa-msg agent';
    agentDiv.innerHTML = '<span class="muted-sm">正在归约命题并调用引擎取证...</span>';
    chatList.appendChild(agentDiv);
    chatList.scrollTop = chatList.scrollHeight;

    try {
      const res = await fetch('/api/qa/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          qa_id: state.qaId,
          game_id: state.currentGame ? state.currentGame.game_id : null,
          move_no: state.currentMoveNo,
          question,
          anchors: state.anchors,
          target_node_id: state.targetNodeId
        })
      });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let streamedText = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const block of events) {
          const lines = block.split('\n');
          let evtType = 'message';
          let evtData = '';
          for (const ln of lines) {
            if (ln.startsWith('event:')) evtType = ln.slice(6).trim();
            else if (ln.startsWith('data:')) evtData += ln.slice(5).trim();
          }
          if (!evtData) continue;
          const payload = JSON.parse(evtData);

          if (evtType === 'token') {
            streamedText += payload.text;
            agentDiv.innerHTML = `<div>${escapeHtml(streamedText)}</div>`;
          } else if (evtType === 'result') {
            renderFinalQaResult(agentDiv, payload, false);
          } else if (evtType === 'deep_recheck') {
            const noteEl = document.createElement('div');
            noteEl.className = 'deep-note';
            noteEl.textContent = `🔍 ${payload.note}`;
            agentDiv.appendChild(noteEl);
          }
        }
      }
      chatList.scrollTop = chatList.scrollHeight;
    } catch (err) {
      agentDiv.className = 'qa-msg anchor-warn';
      agentDiv.textContent = `请求出错: ${err.message}`;
    }
  }

  function renderFinalQaResult(container, payload, qaContext = false) {
    const isSparringInline = qaContext === true || qaContext === 'sparring';
    const isJosekiStudy = qaContext === 'joseki';
    if (!isSparringInline && !isJosekiStudy && payload.qa_id) state.qaId = payload.qa_id;

    if (payload.needs_anchor) {
      container.className = 'qa-msg anchor-warn';
      container.innerHTML = `<strong>📍 需要空间锚点定位：</strong> ${escapeHtml(payload.prompt)}`;
      return;
    }

    if (!isSparringInline && !isJosekiStudy && payload.branch_state) {
      document.getElementById('qaBranchBadge').textContent = `节点: ${payload.branch_state.current_node}`;
    }

    const verdictLabels = {
      user_right: '你的判断正确',
      user_wrong: '直觉有偏差',
      partial: '对了一半',
      agent_right: '引擎推荐更优',
      both_ok: '两分均可',
      suboptimal: '略缓次选',
      unknown: '证据不足/超纲'
    };

    const varButtons = (payload.variations || [])
      .map(
        (v) =>
          `<button class="var-btn" data-varid="${v.id}" data-varmoves='${JSON.stringify(v.moves)}'>▶ 棋盘演示 ${v.id}: ${escapeHtml(v.label)} (${v.moves.join('→')})</button>`
      )
      .join('');

    const evJson = JSON.stringify(payload.evidence || [], null, 2);
    const srcTag = payload.render_source === 'llm_validated'
      ? '<span class="anchor-chip" style="background:rgba(168,85,247,0.22);color:#e9d5ff;margin-left:6px">✨ LLM 精讲</span>'
      : '<span class="muted-sm" style="margin-left:6px">⚡ 槽位模板</span>';

    container.innerHTML = `
      <div>
        <strong>${escapeHtml(payload.title || '教练解析')}</strong>
        <span class="verdict-badge verdict-${payload.verdict}">${verdictLabels[payload.verdict] || payload.verdict}</span>
        ${srcTag}
        <span class="muted-sm" style="float:right">${payload.latency_ms}ms</span>
      </div>
      <div style="margin-top:6px">${escapeHtml(payload.answer)}</div>
      ${varButtons ? `<div class="var-pills">${varButtons}</div>` : ''}
      <details class="evidence-drawer">
        <summary>展开可追溯原始证据 (${(payload.evidence || []).map((e) => e.id).join(', ') || '无'})</summary>
        <pre class="evidence-pre">${escapeHtml(evJson)}</pre>
      </details>
    `;

    container.querySelectorAll('.var-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const moves = JSON.parse(btn.dataset.varmoves);
        const varId = btn.dataset.varid || 'VAR_1';
        const baseBoard = payload.base_board || null;

        if (isSparringInline) {
          const startC = (baseBoard && baseBoard.to_play) || (state.sparringSession ? state.sparringSession.to_play : 'B');
          startVariationPreview(moves, startC, {
            label: varId,
            baseStones: baseBoard ? baseBoard.stones : undefined,
            baseLastMove: baseBoard ? baseBoard.last_move : undefined,
            baseMoveNo: baseBoard && typeof baseBoard.move_no === 'number' ? baseBoard.move_no : null,
            tab: 'sparring'
          });
        } else if (isJosekiStudy) {
          const curSnap = state.josekiStudy.snapshots[state.josekiStudy.viewIndex];
          const startC = (baseBoard && baseBoard.to_play) || (curSnap ? curSnap.to_play : 'B');
          startVariationPreview(moves, startC, {
            label: varId,
            baseStones: baseBoard ? baseBoard.stones : (curSnap ? curSnap.stones : undefined),
            baseLastMove: baseBoard ? baseBoard.last_move : (curSnap ? curSnap.last_move : undefined),
            tab: 'joseki'
          });
        } else {
          // Always render onto the exact base_board that KataGo analyzed (e.g. move N-1, hiding the current played stone!)
          // Do NOT overwrite state.targetNodeId on preview click so follow-up questions stay anchored at the base board!
          const startColor = (baseBoard && baseBoard.to_play) || (state.currentPosition ? state.currentPosition.to_play : 'B');
          startVariationPreview(moves, startColor, {
            label: varId,
            baseStones: baseBoard ? baseBoard.stones : undefined,
            baseLastMove: baseBoard ? baseBoard.last_move : undefined,
            baseMoveNo: baseBoard && typeof baseBoard.move_no === 'number' ? baseBoard.move_no : null,
            tab: 'review'
          });
        }
      });
    });
  }

  // ==================== MODULE 3: JOSEKI LAB & FREE OPENING STUDY ====================
  const OPENING_PRESETS = {
    empty: [],
    star_komoku: [
      { c: 'B', m: 'Q16' },
      { c: 'W', m: 'D4' },
      { c: 'B', m: 'Q3' },
      { c: 'W', m: 'D16' }
    ],
    nirensei: [
      { c: 'B', m: 'Q16' },
      { c: 'W', m: 'D4' },
      { c: 'B', m: 'Q4' },
      { c: 'W', m: 'D16' }
    ],
    chinese: [
      { c: 'B', m: 'Q16' },
      { c: 'W', m: 'D4' },
      { c: 'B', m: 'Q3' },
      { c: 'W', m: 'D16' },
      { c: 'B', m: 'R10' }
    ]
  };

  function bindJosekiControls() {
    const levelSel = document.getElementById('josekiLevelFilter');
    if (levelSel) levelSel.addEventListener('change', loadJosekiCatalog);

    const chkCand = document.getElementById('chkJosekiCandidates');
    if (chkCand) {
      chkCand.addEventListener('change', (e) =>
        boardCanvas.setState({ showCandidates: e.target.checked })
      );
    }
    const chkOwn = document.getElementById('chkJosekiOwnership');
    if (chkOwn) {
      chkOwn.addEventListener('change', (e) =>
        boardCanvas.setState({ showOwnership: e.target.checked })
      );
    }
    const chkDrag = document.getElementById('chkJosekiDragons');
    if (chkDrag) {
      chkDrag.addEventListener('change', (e) =>
        boardCanvas.setState({ showDragons: e.target.checked })
      );
    }

    const btnUndo = document.getElementById('btnJosekiUndo');
    if (btnUndo) {
      btnUndo.addEventListener('click', () => {
        const js = state.josekiStudy;
        if (js.busy || js.viewIndex <= 0) return;
        js.moves = js.moves.slice(0, js.viewIndex - 1);
        js.snapshots = js.snapshots.slice(0, js.viewIndex);
        js.viewIndex = js.snapshots.length - 1;
        renderJosekiStudySnapshot(js.snapshots[js.viewIndex]);
      });
    }

    const btnPass = document.getElementById('btnJosekiPass');
    if (btnPass) {
      btnPass.addEventListener('click', () => handleJosekiStudyClick('PASS'));
    }

    const btnReset = document.getElementById('btnJosekiReset');
    if (btnReset) {
      btnReset.addEventListener('click', () => loadJosekiPresetSequence([]));
    }

    const btnExitVar = document.getElementById('btnJosekiExitVar');
    if (btnExitVar) {
      btnExitVar.addEventListener('click', () => exitVariationPreview({ restoreBoard: true }));
    }

    document.querySelectorAll('.joseki-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const seq = OPENING_PRESETS[btn.dataset.preset] || [];
        loadJosekiPresetSequence(seq);
      });
    });

    const curveCanvas = document.getElementById('josekiCurveCanvas');
    if (curveCanvas) {
      curveCanvas.addEventListener('click', (e) => {
        const js = state.josekiStudy;
        if (js.snapshots.length < 2) return;
        const rect = curveCanvas.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const idx = Math.round(ratio * (js.snapshots.length - 1));
        jumpJosekiStudyMove(idx);
      });
    }

    const chkAutoLlm = document.getElementById('chkJosekiAutoLlm');
    if (chkAutoLlm) {
      const savedPref = localStorage.getItem('joseki_auto_llm');
      if (savedPref !== null) chkAutoLlm.checked = savedPref !== 'false';
      chkAutoLlm.addEventListener('change', (e) => {
        localStorage.setItem('joseki_auto_llm', String(e.target.checked));
      });
    }

    document.querySelectorAll('.joseki-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.joseki-mode-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.josekiStudy.interactionMode = btn.dataset.jmode;
        boardCanvas.setState({ interactionMode: btn.dataset.jmode });
      });
    });

    const btnClearAnchors = document.getElementById('btnJosekiClearAnchors');
    if (btnClearAnchors) {
      btnClearAnchors.addEventListener('click', () => {
        state.josekiStudy.anchors = [];
        boardCanvas.setState({ selectedRegion: [], selectedDragon: null, trialMove: null, trialSequence: [] });
        renderJosekiAnchors();
      });
    }

    document.querySelectorAll('.joseki-quick-q').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById('josekiQaInput');
        if (input) input.value = btn.dataset.q;
        submitJosekiQa(btn.dataset.q);
      });
    });

    const qaForm = document.getElementById('josekiQaForm');
    if (qaForm) {
      qaForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = document.getElementById('josekiQaInput');
        const q = input ? input.value.trim() : '';
        if (!q) return;
        input.value = '';
        submitJosekiQa(q);
      });
    }
  }

  async function enterJosekiStudyTab() {
    const js = state.josekiStudy;
    if (!js.catalogLoaded) {
      js.catalogLoaded = true;
      loadJosekiCatalog().catch(() => {});
    }
    if (js.snapshots.length === 0) {
      await loadJosekiPresetSequence([]);
    } else {
      renderJosekiStudySnapshot(js.snapshots[js.viewIndex]);
    }
  }

  async function loadJosekiPresetSequence(seqMoves = []) {
    const js = state.josekiStudy;
    if (js.busy) return;
    exitVariationPreview({ restoreBoard: false });
    js.busy = true;
    const reqId = ++js.reqId;
    js.moves = [];
    js.snapshots = [];
    js.viewIndex = 0;

    const badge = document.getElementById('josekiTurnBadge');
    if (badge) badge.textContent = '⏳ 正在初始化开局棋盘...';

    try {
      const rootRes = await api('/api/joseki/study-analyze', {
        method: 'POST',
        body: JSON.stringify({ moves: [], komi: 7.5 })
      });
      if (reqId !== js.reqId) return;
      js.snapshots.push(rootRes.study);

      const running = [];
      for (const mv of seqMoves) {
        running.push({ c: mv.c, m: mv.m });
        const stepRes = await api('/api/joseki/study-analyze', {
          method: 'POST',
          body: JSON.stringify({ moves: running, komi: 7.5 })
        });
        if (reqId !== js.reqId) return;
        js.moves = [...running];
        js.snapshots.push(stepRes.study);
      }

      js.viewIndex = js.snapshots.length - 1;
      renderJosekiStudySnapshot(js.snapshots[js.viewIndex]);
    } catch (err) {
      alert(err.message);
    } finally {
      js.busy = false;
    }
  }

  async function handleJosekiStudyClick(coord) {
    const js = state.josekiStudy;
    const currentSnap = js.snapshots[js.viewIndex];
    const mode = js.interactionMode || 'sparring';

    // Handle spatial anchor modes (group / trial / region) without placing a real move
    if (coord !== 'PASS' && mode !== 'sparring') {
      if (mode === 'group' && currentSnap) {
        const dragon = (currentSnap.dragons || []).find((d) => d.stones.includes(coord));
        if (dragon) {
          js.anchors = js.anchors.filter((a) => a.kind !== 'group');
          js.anchors.push({
            kind: 'group',
            point: coord,
            label: `${dragon.color === 'B' ? '黑' : '白'}棋 (${dragon.stones_count}子)`
          });
          boardCanvas.setState({ selectedDragon: dragon });
          renderJosekiAnchors();
        }
      } else if (mode === 'trial' && currentSnap) {
        const occupied =
          (currentSnap.stones.B || []).includes(coord) ||
          (currentSnap.stones.W || []).includes(coord);
        if (!occupied) {
          const existing = js.anchors.find((a) => a.kind === 'trial_sequence');
          let moves = existing ? [...existing.moves] : [];
          if (moves.includes(coord)) {
            moves = moves.filter((m) => m !== coord);
          } else if (moves.length >= 3) {
            moves = [...moves.slice(1), coord];
          } else {
            moves.push(coord);
          }
          js.anchors = js.anchors.filter((a) => a.kind !== 'trial_sequence' && a.kind !== 'trial_move');
          if (moves.length > 0) {
            js.anchors.push({
              kind: 'trial_sequence',
              moves,
              label: `试下序列 ${moves.join('→')}`
            });
          }
          boardCanvas.setState({ trialMove: moves[0] || null, trialSequence: moves });
          renderJosekiAnchors();
        }
      }
      return;
    }

    if (js.busy) return;
    exitVariationPreview({ restoreBoard: false });

    // Clear Q&A session & anchors when branching/playing a new move
    js.qaId = null;
    js.anchors = [];
    boardCanvas.setState({ selectedRegion: [], selectedDragon: null, trialMove: null, trialSequence: [] });
    renderJosekiAnchors();

    // If user is inspecting an earlier move and plays a stone, branch from that ply
    const baseMoves = js.moves.slice(0, js.viewIndex);
    const nextColor = currentSnap ? currentSnap.to_play : (baseMoves.length % 2 === 0 ? 'B' : 'W');

    if (coord !== 'PASS' && currentSnap && currentSnap.stones) {
      const occupied =
        (currentSnap.stones.B || []).includes(coord) ||
        (currentSnap.stones.W || []).includes(coord);
      if (occupied) return;
    }

    const nextMoves = [...baseMoves, { c: nextColor, m: coord }];
    js.busy = true;
    const reqId = ++js.reqId;

    const badge = document.getElementById('josekiTurnBadge');
    if (badge) {
      badge.textContent = `⏳ KataGo 正在评估 ${nextColor === 'B' ? '黑' : '白'} ${coord}...`;
    }

    try {
      const res = await api('/api/joseki/study-analyze', {
        method: 'POST',
        body: JSON.stringify({ moves: nextMoves, komi: 7.5 })
      });
      if (reqId !== js.reqId) return;

      const snap = res.study;
      js.moves = nextMoves;
      js.snapshots = [...js.snapshots.slice(0, js.viewIndex + 1), snap];
      js.viewIndex = js.snapshots.length - 1;

      const autoLlmChk = document.getElementById('chkJosekiAutoLlm');
      const shouldAutoLlm = Boolean(
        autoLlmChk &&
        autoLlmChk.checked &&
        state.llmConfigured &&
        snap.move_no >= 1
      );

      renderJosekiStudySnapshot(snap, { llmLoading: shouldAutoLlm });

      if (shouldAutoLlm) {
        fetchJosekiStudyLlm(nextMoves, js.viewIndex, reqId);
      }
    } catch (err) {
      if (badge) {
        badge.textContent = `⚠️ ${err.message}`;
      }
    } finally {
      js.busy = false;
    }
  }

  function jumpJosekiStudyMove(index) {
    const js = state.josekiStudy;
    if (js.snapshots.length === 0) return;
    exitVariationPreview({ restoreBoard: false });
    const clamped = Math.max(0, Math.min(js.snapshots.length - 1, index));
    if (clamped !== js.viewIndex) {
      js.qaId = null;
      js.anchors = [];
      boardCanvas.setState({ selectedRegion: [], selectedDragon: null, trialMove: null, trialSequence: [] });
      renderJosekiAnchors();
    }
    js.viewIndex = clamped;
    renderJosekiStudySnapshot(js.snapshots[clamped]);
  }

  function renderJosekiStudySnapshot(snap, { llmLoading = false } = {}) {
    if (!snap) return;
    const js = state.josekiStudy;
    const chkCand = document.getElementById('chkJosekiCandidates');
    const chkOwn = document.getElementById('chkJosekiOwnership');
    const chkDrag = document.getElementById('chkJosekiDragons');

    const wrBlack = Number((snap.winrate_black ?? 50).toFixed(1));
    const wrWhite = Number((100 - wrBlack).toFixed(1));
    const lead = Number((snap.score_lead_black ?? 0).toFixed(1));
    const leadText = lead > 0.2 ? `黑领先 +${lead} 目` : lead < -0.2 ? `白领先 +${Math.abs(lead)} 目` : '均势 0.0 目';

    document.getElementById('boardTitle').textContent =
      `定式与开局自由研究 · 第 ${snap.move_no} 手 ${snap.last_move ? `(${snap.last_color === 'B' ? '黑' : '白'} ${snap.last_move})` : '(空盘)'}`;
    document.getElementById('boardMeta').textContent =
      `提子 黑:${snap.captures.B} 白:${snap.captures.W} ｜ 贴目 ${snap.komi} 目 ｜ ${leadText} ｜ 轮${snap.to_play === 'B' ? '黑' : '白'}落子`;

    const badge = document.getElementById('josekiTurnBadge');
    if (badge) {
      badge.textContent = snap.to_play === 'B' ? '⚫ 轮黑落子（自行摆黑白）' : '⚪ 轮白落子（自行摆黑白）';
    }
    const wrTag = document.getElementById('josekiWinrateTag');
    if (wrTag) {
      wrTag.textContent = `黑胜率 ${wrBlack.toFixed(1)}% ｜ 白胜率 ${wrWhite.toFixed(1)}% ｜ ${leadText}`;
    }
    const btnUndo = document.getElementById('btnJosekiUndo');
    if (btnUndo) btnUndo.disabled = js.viewIndex <= 0;

    boardCanvas.setState({
      activeBbox: null, // Normal full 19x19 board!
      interactionMode: js.interactionMode || 'sparring',
      stones: snap.stones,
      lastMove: snap.last_move,
      lastMoveWinrateDelta: snap.played_winrate_delta_pct ?? null,
      candidates: snap.candidates || [],
      rootWinrateBlack: wrBlack / 100,
      currentToPlay: snap.to_play,
      showCandidates: chkCand ? chkCand.checked : true,
      showOwnership: chkOwn ? chkOwn.checked : false,
      showDragons: chkDrag ? chkDrag.checked : false,
      ownership: snap.ownership_grid || null,
      dragons: snap.dragons || [],
      overlaySequence: []
    });

    const qaStatusEl = document.getElementById('josekiQaStatus');
    if (qaStatusEl) {
      qaStatusEl.textContent = snap.move_no === 0
        ? '基于开局空盘（黑先）'
        : `基于第 ${snap.move_no} 手盘面（轮${snap.to_play === 'B' ? '黑' : '白'}）`;
    }

    renderJosekiStudyCommentary(snap.move_commentary, { llmLoading, wrBlack });
    renderJosekiStudyHistory();
    drawJosekiWinrateCurve();
  }

  function renderJosekiStudyCommentary(mc, { llmLoading = false, wrBlack = 50 } = {}) {
    const card = document.getElementById('josekiCommentCard');
    if (!card || !mc) return;
    card.classList.remove('tag-good', 'tag-inaccuracy', 'tag-blunder', 'tag-opening');
    const tag = mc.eval_tag || 'opening';
    card.classList.add(`tag-${tag}`);

    const titleEl = document.getElementById('josekiCommentTitle');
    const badgeEl = document.getElementById('josekiEvalBadge');
    const metricsEl = document.getElementById('josekiMetrics');
    const bodyEl = document.getElementById('josekiCommentBody');
    const actionsEl = document.getElementById('josekiCommentActions');

    if (mc.move_no === 0 || tag === 'opening') {
      titleEl.textContent = '📍 开局空盘 · 黑先';
      badgeEl.textContent = '开局';
      badgeEl.className = 'move-eval-badge';
      metricsEl.textContent = `黑胜率 ${wrBlack.toFixed(1)}%`;
    } else {
      const sideZh = mc.color === 'B' ? '黑' : '白';
      titleEl.textContent = `第 ${mc.move_no} 手 · ${sideZh} ${mc.coord || 'PASS'}`;
      const tagMap = {
        good: { label: '✅ 好手/正着', cls: 'tag-good' },
        inaccuracy: { label: '⚠️ 稍缓', cls: 'tag-inaccuracy' },
        blunder: { label: '❌ 问题手', cls: 'tag-blunder' }
      };
      const meta = tagMap[tag] || { label: '点评', cls: '' };
      badgeEl.textContent = meta.label;
      badgeEl.className = `move-eval-badge ${meta.cls}`;

      const parts = [];
      if (typeof mc.winrate_delta_pct === 'number') {
        const sign = mc.winrate_delta_pct >= 0 ? '+' : '';
        parts.push(`胜率 ${sign}${mc.winrate_delta_pct}%`);
      }
      if (typeof mc.obj_loss === 'number' && mc.obj_loss > 0) {
        parts.push(`亏 ${mc.obj_loss} 目`);
      }
      parts.push(mc.source === 'llm_coach' ? '✨ LLM精讲' : '⚡ 引擎快评');
      metricsEl.textContent = parts.join(' ｜ ');
    }

    bodyEl.textContent = mc.rule_commentary || mc.commentary || '';

    // Dedicated LLM Commentary UI Box
    const llmBox = document.getElementById('josekiLlmBox');
    const llmStatus = document.getElementById('josekiLlmStatus');
    const llmBody = document.getElementById('josekiLlmBody');
    if (llmBox && llmStatus && llmBody) {
      if (mc.move_no === 0 || tag === 'opening') {
        llmBox.classList.add('hidden');
      } else if (llmLoading) {
        llmBox.classList.remove('hidden');
        llmStatus.textContent = '生成中...';
        llmBody.textContent = '⏳ 正在结合 9 维棋理分析生成 LLM 深度点评，棋盘可继续自由操作...';
      } else if (mc.llm_commentary || mc.source === 'llm_coach') {
        llmBox.classList.remove('hidden');
        llmStatus.textContent = '已通过防幻觉校验';
        llmBody.textContent = mc.llm_commentary || mc.commentary || '';
      } else if (!state.llmConfigured) {
        llmBox.classList.remove('hidden');
        llmStatus.textContent = '未接入 API Key';
        llmBody.textContent = '当前未配置 LLM API Key，仅显示 KataGo 引擎快评；在「周报与配置」页面填入后即可自动显示 LLM 教练深度点评。';
      } else {
        llmBox.classList.add('hidden');
      }
    }

    const btns = [];
    if (mc.move_no >= 1 && Array.isArray(mc.best_line) && mc.best_line.length > 0 && mc.coord !== mc.ai_best) {
      btns.push(
        `<button class="btn-xs" id="btnJosekiShowBest">▶ 演示引擎正着变化 (${escapeHtml(mc.ai_best || mc.best_line[0])} 起)</button>`
      );
    }
    if (mc.move_no >= 1 && state.llmConfigured && !llmLoading) {
      btns.push(
        `<button class="btn-xs" id="btnJosekiAskLlm">${mc.source === 'llm_coach' ? '🔄 重新生成 LLM 点评' : '✨ 生成 LLM 深度点评'}</button>`
      );
    }
    actionsEl.innerHTML = btns.join('');

    const btnShow = document.getElementById('btnJosekiShowBest');
    if (btnShow) {
      btnShow.addEventListener('click', () => {
        const js = state.josekiStudy;
        const prevSnap = js.snapshots[Math.max(0, mc.move_no - 1)];
        startVariationPreview(mc.best_line, prevSnap ? prevSnap.to_play : mc.color || 'B', {
          label: `第 ${mc.move_no} 手引擎正着`,
          baseStones: prevSnap ? prevSnap.stones : undefined,
          baseLastMove: prevSnap ? prevSnap.last_move : null,
          tab: 'joseki'
        });
      });
    }

    const btnLlm = document.getElementById('btnJosekiAskLlm');
    if (btnLlm) {
      btnLlm.addEventListener('click', () => {
        const js = state.josekiStudy;
        const targetIdx = js.viewIndex;
        const movesSlice = js.moves.slice(0, targetIdx);
        const reqId = ++js.reqId;
        renderJosekiStudyCommentary(mc, { llmLoading: true, wrBlack });
        fetchJosekiStudyLlm(movesSlice, targetIdx, reqId);
      });
    }
  }

  async function fetchJosekiStudyLlm(movesSlice, targetIdx, reqId) {
    const js = state.josekiStudy;
    try {
      const res = await api('/api/joseki/study-analyze', {
        method: 'POST',
        body: JSON.stringify({ moves: movesSlice, komi: 7.5, use_llm: true })
      });
      if (reqId !== js.reqId) return;
      if (res && res.study && js.snapshots[targetIdx]) {
        js.snapshots[targetIdx] = res.study;
        if (js.viewIndex === targetIdx) {
          renderJosekiStudySnapshot(res.study, { llmLoading: false });
        }
      }
    } catch {
      if (reqId !== js.reqId) return;
      const snap = js.snapshots[js.viewIndex];
      if (snap) renderJosekiStudyCommentary(snap.move_commentary, { llmLoading: false, wrBlack: snap.winrate_black });
    }
  }

  function renderJosekiAnchors() {
    const bar = document.getElementById('josekiAnchorsBar');
    if (!bar) return;
    const anchors = state.josekiStudy.anchors || [];
    if (anchors.length === 0) {
      bar.innerHTML = '当前锚点：<span class="muted-sm">默认针对当前开局研究盘面（可用左侧框选/点龙/试下辅助定位）</span>';
      return;
    }
    bar.innerHTML =
      '当前锚点：' +
      anchors.map((a) => `<span class="anchor-chip">${escapeHtml(a.label)}</span>`).join('');
  }

  async function submitJosekiQa(question) {
    const js = state.josekiStudy;
    const snap = js.snapshots[js.viewIndex];
    if (!snap) return;

    const list = document.getElementById('josekiQaList');
    const isAboutLastMove =
      js.viewIndex >= 1 &&
      /(这步|这手|刚才|上一手|亏在哪|为什么不好|为什么不如)/.test(question) &&
      !js.anchors.some((a) => a.kind === 'trial_sequence');

    let customSetup;
    let displayLabel;
    if (isAboutLastMove) {
      const prevSnap = js.snapshots[js.viewIndex - 1];
      customSetup = {
        moves: js.moves.slice(0, js.viewIndex - 1).map((m) => ({ c: m.c, m: m.m })),
        toPlay: prevSnap ? prevSnap.to_play : snap.last_color || 'B',
        userColor: snap.last_color || 'B',
        komi: snap.komi ?? 7.5,
        playedCoord: snap.last_move || null
      };
      displayLabel = `第 ${snap.move_no} 手 (${snap.last_color === 'B' ? '黑' : '白'} ${snap.last_move})`;
    } else {
      customSetup = {
        moves: js.moves.slice(0, js.viewIndex).map((m) => ({ c: m.c, m: m.m })),
        toPlay: snap.to_play || 'B',
        userColor: snap.to_play || 'B',
        komi: snap.komi ?? 7.5,
        playedCoord: null
      };
      displayLabel = snap.move_no === 0 ? '开局空盘' : `第 ${snap.move_no} 手后盘面`;
    }

    const userDiv = document.createElement('div');
    userDiv.className = 'qa-msg user';
    userDiv.innerHTML = `<strong>你 (${escapeHtml(displayLabel)}):</strong> ${escapeHtml(question)}`;
    list.appendChild(userDiv);

    const agentDiv = document.createElement('div');
    agentDiv.className = 'qa-msg agent';
    agentDiv.innerHTML = '<span class="muted-sm">正在基于当前开局研究盘面取证与 LLM 推演...</span>';
    list.appendChild(agentDiv);
    list.scrollTop = list.scrollHeight;

    try {
      const data = await api('/api/qa/ask', {
        method: 'POST',
        body: JSON.stringify({
          qa_id: js.qaId,
          custom_setup: customSetup,
          question,
          anchors: js.anchors
        })
      });
      if (data.qa_id) js.qaId = data.qa_id;
      renderFinalQaResult(agentDiv, data, 'joseki');
      list.scrollTop = list.scrollHeight;
    } catch (err) {
      agentDiv.className = 'qa-msg anchor-warn';
      agentDiv.textContent = err.message;
    }
  }

  function renderJosekiStudyHistory() {
    const js = state.josekiStudy;
    const listEl = document.getElementById('josekiHistoryList');
    const statusEl = document.getElementById('josekiStudyStatus');
    if (!listEl) return;

    const totalMoves = Math.max(0, js.snapshots.length - 1);
    if (statusEl) {
      statusEl.textContent = `当前第 ${js.viewIndex} / ${totalMoves} 手`;
    }

    if (totalMoves === 0) {
      listEl.innerHTML = '<div class="empty-tip">尚未落子，点击棋盘任意位置开始研究开局布局。</div>';
      return;
    }

    const rows = [];
    for (let i = 1; i < js.snapshots.length; i++) {
      const s = js.snapshots[i];
      const mc = s.move_commentary || {};
      const sideZh = s.last_color === 'B' ? '⚫ 黑' : '⚪ 白';
      const delta = typeof s.played_winrate_delta_pct === 'number' ? s.played_winrate_delta_pct : 0;
      const deltaCls = delta >= 0 ? 'wr-delta-pos' : 'wr-delta-neg';
      const deltaStr = `${delta >= 0 ? '+' : ''}${delta}%`;
      const tagIcon = mc.eval_tag === 'blunder' ? '❌' : mc.eval_tag === 'inaccuracy' ? '⚠️' : '✅';
      rows.push(`
        <div class="joseki-hist-row tag-${mc.eval_tag || 'good'} ${i === js.viewIndex ? 'active' : ''}" data-jidx="${i}">
          <span><strong>#${i}</strong> ${sideZh} <strong>${escapeHtml(s.last_move || 'PASS')}</strong></span>
          <span class="muted-sm">黑胜率 ${Number(s.winrate_black).toFixed(1)}%</span>
          <span class="${deltaCls}">胜率 ${deltaStr} ${tagIcon}</span>
        </div>
      `);
    }
    listEl.innerHTML = rows.join('');
    listEl.querySelectorAll('.joseki-hist-row').forEach((row) => {
      row.addEventListener('click', () => jumpJosekiStudyMove(parseInt(row.dataset.jidx, 10)));
    });
    listEl.scrollTop = listEl.scrollHeight;
  }

  function drawJosekiWinrateCurve() {
    const canvas = document.getElementById('josekiCurveCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // 50% Winrate midline
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.30)';
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
    ctx.font = '10px "Segoe UI", sans-serif';
    ctx.fillText('100%', 4, 10);
    ctx.fillText('50%', 4, h / 2 - 3);
    ctx.fillText('0%', 4, h - 3);

    const snaps = state.josekiStudy.snapshots;
    if (snaps.length < 2) return;

    ctx.beginPath();
    snaps.forEach((s, idx) => {
      const x = (idx / (snaps.length - 1)) * w;
      const wr = Math.max(0, Math.min(1, (s.winrate_black ?? 50) / 100));
      const y = (1 - wr) * (h - 6) + 3;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
    ctx.fill();

    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    snaps.forEach((s, idx) => {
      const x = (idx / (snaps.length - 1)) * w;
      const wr = Math.max(0, Math.min(1, (s.winrate_black ?? 50) / 100));
      const y = (1 - wr) * (h - 6) + 3;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Active move cursor
    const curX = (state.josekiStudy.viewIndex / Math.max(1, snaps.length - 1)) * w;
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(curX, 0);
    ctx.lineTo(curX, h);
    ctx.stroke();
  }

  async function loadJosekiCatalog() {
    const levelSel = document.getElementById('josekiLevelFilter');
    const level = levelSel ? levelSel.value : '';
    const data = await api(`/api/joseki${level ? `?level=${encodeURIComponent(level)}` : ''}`);
    const listEl = document.getElementById('josekiCatalogList');
    if (!listEl) return;
    listEl.innerHTML = (data.items || [])
      .map(
        (j) => `
        <div class="joseki-card-item" data-jid="${j.joseki_id}">
          <div><strong>${escapeHtml(j.joseki_name)}</strong></div>
          <div class="muted-sm">${j.corner_type} ｜ 适用 ${j.level} · 点击摆上棋盘</div>
        </div>
      `
      )
      .join('');

    listEl.querySelectorAll('.joseki-card-item').forEach((el) => {
      el.addEventListener('click', async () => {
        const treeData = await api(`/api/joseki/${encodeURIComponent(el.dataset.jid)}/tree`);
        const flat = treeData.tree && treeData.tree.flat_nodes;
        if (flat && flat.length > 0) {
          const leaf = flat[flat.length - 1];
          await loadJosekiPresetSequence(leaf.seq_moves || []);
        }
      });
    });
  }

  // ==================== MODULE 4: WEEKLY REPORT, CALIBRATION & SETTINGS ====================
  function bindReportAndSettings() {
    document.getElementById('btnRunCalibration').addEventListener('click', async () => {
      const box = document.getElementById('calibrationResultBox');
      box.textContent = '正在采样已导入对局的中盘选点计算各档位对数似然 log P...';
      try {
        const data = await api('/api/calibration/run', { method: 'POST', body: '{}' });
        const cal = data.calibration;
        await refreshStatus();

        if (!cal.calibrated) {
          box.textContent = cal.reason;
          return;
        }
        const vals = cal.scores.map((s) => s.avg_log_likelihood);
        const minV = Math.min(...vals);
        const maxV = Math.max(...vals);

        const bars = cal.scores
          .map((s) => {
            const pct = maxV > minV ? Math.max(8, ((s.avg_log_likelihood - minV) / (maxV - minV)) * 100) : 50;
            const isBest = s.profile === cal.selected_profile;
            return `
            <div class="cal-bar-row">
              <span style="width:74px;font-weight:${isBest ? '700' : '400'};color:${isBest ? '#38bdf8' : '#93a3bc'}">${s.profile}</span>
              <div class="cal-bar-track"><div class="cal-bar-fill" style="width:${pct.toFixed(0)}%;background:${isBest ? '#22c55e' : '#38bdf8'}"></div></div>
              <span style="width:68px;text-align:right">${s.avg_log_likelihood}</span>
            </div>
          `;
          })
          .join('');

        box.innerHTML = `
          <div style="margin-bottom:8px">
            校准完成（采样 <strong>${cal.samples}</strong> 手中盘着法）→
            最佳匹配基准: <strong>${cal.selected_profile}</strong> ｜
            实战陪练/推荐档位 (+2): <strong>${cal.plus2_profile}</strong>
          </div>
          ${bars}
        `;
      } catch (err) {
        box.textContent = err.message;
      }
    });

    document.getElementById('btnRefreshReport').addEventListener('click', loadWeeklyReport);

    const toggleMaskBtn = document.getElementById('btnToggleKeyMask');
    if (toggleMaskBtn) {
      toggleMaskBtn.addEventListener('click', () => {
        const keyEl = document.getElementById('cfgLlmApiKey');
        if (keyEl) keyEl.classList.toggle('masked-secret');
      });
    }

    document.getElementById('settingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const keyEl = document.getElementById('cfgLlmApiKey');
      const apiKeyInput = keyEl.value.trim();
      const llmPayload = {
        baseUrl: document.getElementById('cfgLlmBaseUrl').value.trim(),
        fastModel: document.getElementById('cfgFastModel').value.trim(),
        renderModel: document.getElementById('cfgRenderModel').value.trim(),
        sparringLlmMode: document.getElementById('cfgSparringLlmMode').value
      };
      // Only overwrite apiKey if user typed something (preserves existing saved key when editing other fields)
      if (apiKeyInput) llmPayload.apiKey = apiKeyInput;

      const saveRes = await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('cfgUserName').value,
          fox_rank: document.getElementById('cfgFoxRank').value,
          llm: llmPayload
        })
      });
      // Clear key field from DOM immediately after saving so it doesn't linger in memory/autofill
      keyEl.value = '';
      keyEl.classList.add('masked-secret');
      const u = saveRes.user;
      document.getElementById('cfgSaveMsg').textContent = u
        ? `✅ 已保存！当前野狐 ${u.fox_rank} → 自动匹配 humanSL 基准 ${u.human_profile}（推荐陪练 ${u.plus2_profile}）`
        : '✅ 配置已持久化保存';
      await refreshStatus();
    });

    document.getElementById('btnTestLlm').addEventListener('click', async () => {
      const msgEl = document.getElementById('cfgSaveMsg');
      msgEl.textContent = '正在向 LLM API 发送连通性测试...';
      try {
        const apiKeyInput = document.getElementById('cfgLlmApiKey').value.trim();
        const res = await api('/api/config/test-llm', {
          method: 'POST',
          body: JSON.stringify({
            llm: {
              baseUrl: document.getElementById('cfgLlmBaseUrl').value.trim(),
              renderModel: document.getElementById('cfgRenderModel').value.trim(),
              ...(apiKeyInput ? { apiKey: apiKeyInput } : {})
            }
          })
        });
        msgEl.textContent = `✅ LLM 连通成功！模型 ${res.result.model}，耗时 ${res.result.latency_ms}ms`;
      } catch (err) {
        msgEl.textContent = `❌ 连通失败：${err.message}`;
      }
    });
  }

  async function loadWeeklyReport() {
    const box = document.getElementById('weeklyReportBox');
    const data = await api('/api/report/weekly');
    const r = data.report;

    const clusterRows =
      (r.issue_clusters || []).length > 0
        ? r.issue_clusters
            .map(
              (c) =>
                `<div>• <strong>${escapeHtml(c.type)}</strong>：出现 ${c.count} 次 ｜ 平均客观亏 ${c.avg_obj_loss} 目（实战亏 ${c.avg_prac_loss} 目）</div>`
            )
            .join('')
        : '<div class="muted-sm">暂无漏洞聚类数据</div>';

    const misRows =
      (r.top_misconceptions || []).length > 0
        ? r.top_misconceptions
            .map(
              (m) =>
                `<div>• <strong>${escapeHtml(m.misconception_tag)}</strong>（触发 ${m.total_count} 次）— 例：「${escapeHtml(m.example_question)}」</div>`
            )
            .join('')
        : '<div class="muted-sm">反问疑问本尚无记录</div>';

    const sp = r.sparring_stats || {};
    box.innerHTML = `
      <div><strong>周期 ${r.period}</strong> ｜ 已复盘 <strong>${r.games_reviewed}</strong> 局 ｜ 均手损失 <strong>${r.avg_move_loss}</strong> 目 ｜ 累计大勺 <strong>${r.total_big_blunders}</strong> 处 ｜ 定式命中率 <strong>${(r.joseki_hit_rate * 100).toFixed(0)}%</strong></div>
      <div style="margin-top:8px">
        <strong>1. KataGo 拟人对弈表现：</strong>
        对局 ${sp.sessions_count || 0} 盘（完赛 ${sp.finished_count || 0} 盘，胜率 ${((sp.win_rate || 0) * 100).toFixed(0)}%）｜
        累计落子 ${sp.moves_played || 0} 手 ｜ 好手率 <strong>${((sp.good_move_rate || 0) * 100).toFixed(0)}%</strong> ｜
        超段位妙手 ${sp.brilliant_moves || 0} 次 ｜ 均手损益 ${sp.avg_turn_loss || 0} 目
      </div>
      <div style="margin-top:8px"><strong>2. 漏洞聚类排行：</strong>${clusterRows}</div>
      <div style="margin-top:8px"><strong>3. 疑问本高频认知误区：</strong>${misRows}</div>
      <div style="margin-top:8px;padding:8px 10px;background:#121822;border-radius:7px">
        <strong>📌 下周训练处方：</strong><br/>
        ${(r.focus_advice || []).map((t) => escapeHtml(t)).join('<br/>')}
      </div>
    `;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  init();
})();
