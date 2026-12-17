const crypto = require('node:crypto');
const { SIZE, GoBoard, coordToXY, coordToSgf, oppositeColor, neighbors } = require('../go/board');
const { analyzeBoard } = require('../go/analyzer');
const { classifyMoveFeature, decomposeScoreLead, assessSpatialCoherence } = require('../go/features');
const { computeVariationTacticalDiff } = require('../go/tactical_diff');
const { getPlusProfile } = require('../engine/katago');
const { callLlmJson } = require('../engine/llm');
const { validateRenderedOutput } = require('./qa/validator');
const { importAndReviewSgf } = require('./review');
const thresholds = require('../../config/thresholds.json');

// In-memory pub/sub for decoupled background coach updates (sessionId -> Set<callback>)
const _coachListeners = new Map();

function subscribeCoachUpdates(sessionId, listener) {
  if (!_coachListeners.has(sessionId)) {
    _coachListeners.set(sessionId, new Set());
  }
  _coachListeners.get(sessionId).add(listener);
  return () => {
    const set = _coachListeners.get(sessionId);
    if (set) {
      set.delete(listener);
      if (set.size === 0) _coachListeners.delete(sessionId);
    }
  };
}

function _emitCoachUpdate(sessionId, payload) {
  const set = _coachListeners.get(sessionId);
  if (!set) return;
  for (const fn of set) {
    try {
      fn(payload);
    } catch {
      // Ignore broken listener
    }
  }
}

const PROFILE_LABELS = {
  rank_20k: '人类拟人 20k (入门级)',
  rank_18k: '人类拟人 18k (约野狐 13k-14k)',
  rank_16k: '人类拟人 16k (约野狐 11k-12k)',
  rank_14k: '人类拟人 14k (约野狐 9k-10k)',
  rank_12k: '人类拟人 12k (约野狐 7k-8k)',
  rank_10k: '人类拟人 10k (约野狐 5k-6k)',
  rank_8k: '人类拟人 8k (约野狐 3k-4k)',
  rank_6k: '人类拟人 6k (约野狐 1k-2k)',
  rank_4k: '人类拟人 4k (约野狐 1d)',
  rank_2k: '人类拟人 2k (约野狐 3d-4d)',
  rank_1d: '人类拟人 1d (约野狐 5d)',
  rank_2d: '人类拟人 2d (约野狐 6d)',
  rank_3d: '人类拟人 3d (约野狐 7d)',
  rank_4d: '人类拟人 4d (约野狐 8d)',
  rank_5d: '人类拟人 5d (约野狐 9d)',
  objective: 'KataGo 全力九段 (客观主模型)'
};

function resolveOpponentProfile(requested, userBaseProfile = 'rank_16k') {
  if (!requested || requested === 'human_plus2') return getPlusProfile(userBaseProfile, 2);
  if (requested === 'human_user') return userBaseProfile;
  if (requested === 'human_plus4') return getPlusProfile(userBaseProfile, 4);
  return requested;
}

const TRAINING_MODES = {
  full: '全局对弈',
  middlegame: '中盘训练',
  endgame: '收官训练'
};

/**
 * Generate a randomized, balanced (close scoreLead) Middlegame or Endgame starting position
 * directly from KataGo via fast PV-chunked self-play with balance steering.
 */
async function generateBalancedStartPosition(engine, {
  trainingMode = 'middlegame',
  userColor = 'B',
  komi = 7.5
}) {
  const isEndgame = trainingMode === 'endgame';
  let targetMoves = isEndgame
    ? 136 + Math.floor(Math.random() * 16) // 136..151 moves
    : 46 + Math.floor(Math.random() * 10); // 46..55 moves

  // Ensure board.toPlay === userColor after targetMoves (even -> B to play, odd -> W to play)
  const wantParity = userColor === 'B' ? 0 : 1;
  if (targetMoves % 2 !== wantParity) targetMoves += 1;

  const board = new GoBoard();
  const moves = [];

  // 1. Seed diverse 4-corner opening (star / komoku / 3-3) so every generated game has a fresh shape
  const cornerPools = [
    ['Q16', 'R16', 'Q17', 'R15', 'P16'], // Top-Right
    ['D16', 'C16', 'D17', 'C15', 'E16'], // Top-Left
    ['Q4', 'R4', 'Q3', 'R5', 'P4'],      // Bottom-Right
    ['D4', 'C4', 'D3', 'C5', 'E4']       // Bottom-Left
  ];
  // Fisher-Yates shuffle corner order
  for (let i = cornerPools.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [cornerPools[i], cornerPools[j]] = [cornerPools[j], cornerPools[i]];
  }
  for (let i = 0; i < 4 && moves.length < targetMoves; i++) {
    const pool = cornerPools[i];
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (board.isLegal(board.toPlay, pick)) {
      const c = board.toPlay;
      board.play(c, pick);
      moves.push({ moveNo: moves.length + 1, c, m: pick });
    }
  }

  // 2. Fast KataGo PV-chunked self-play with self-balancing steering toward |scoreLead| <= 3.5
  let safetyIters = 0;
  const maxIters = isEndgame ? 65 : 28;
  while (moves.length < targetMoves && safetyIters < maxIters) {
    safetyIters++;
    const remaining = targetMoves - moves.length;
    const res = await engine.analyze({
      board,
      komi,
      visits: 20,
      profile: 'objective',
      includeOwnership: false,
      skipCache: true
    });

    const legalInfos = (res.moveInfos || []).filter(
      (m) => m.move && m.move !== 'PASS' && board.isLegal(board.toPlay, m.move)
    );
    if (legalInfos.length === 0) break;

    let chosen;
    const curLeadAbs = Math.abs(res.scoreLead || 0);
    const balanceLimit = isEndgame ? 2.2 : 3.0;
    if (curLeadAbs <= balanceLimit) {
      // Close position: randomly sample among top-3 balanced moves for high variety
      const topBalanced = legalInfos.slice(0, 4).filter((m) => Math.abs(m.scoreLead || 0) <= balanceLimit + 1.0);
      const pool = topBalanced.length > 0 ? topBalanced.slice(0, 3) : legalInfos.slice(0, 2);
      const totalW = pool.reduce((acc, m, idx) => acc + (idx === 0 ? 0.5 : idx === 1 ? 0.32 : 0.18), 0);
      let r = Math.random() * totalW;
      chosen = pool[0];
      for (let i = 0; i < pool.length; i++) {
        const w = i === 0 ? 0.5 : i === 1 ? 0.32 : 0.18;
        r -= w;
        if (r <= 0) {
          chosen = pool[i];
          break;
        }
      }
    } else {
      // Drifting away from even: steer toward the move that keeps |scoreLead| closest to 0!
      const sortedByBalance = [...legalInfos.slice(0, 8)].sort(
        (a, b) => Math.abs(a.scoreLead || 0) - Math.abs(b.scoreLead || 0)
      );
      chosen = sortedByBalance[0];
    }

    const pv = Array.isArray(chosen.pv) && chosen.pv.length > 0 ? chosen.pv : [chosen.move];
    const maxChunk = remaining > 12
      ? (isEndgame && moves.length >= 100 ? 4 : isEndgame ? 6 : 5)
      : remaining > 4 ? 2 : 1;
    const stepCount = Math.min(maxChunk, pv.length, remaining);

    let applied = 0;
    for (let k = 0; k < stepCount; k++) {
      const m = pv[k];
      if (!m || m === 'PASS' || !board.isLegal(board.toPlay, m)) break;
      const c = board.toPlay;
      board.play(c, m);
      moves.push({ moveNo: moves.length + 1, c, m });
      applied++;
    }
    if (applied === 0) break;
  }

  // Ensure exact parity so it is userColor's turn to play immediately
  if (board.toPlay !== userColor) {
    const fixRes = await engine.analyze({
      board,
      komi,
      visits: 20,
      profile: 'objective',
      includeOwnership: false,
      skipCache: true
    });
    const m = fixRes.moveInfos && fixRes.moveInfos[0] && fixRes.moveInfos[0].move;
    if (m && m !== 'PASS' && board.isLegal(board.toPlay, m)) {
      const c = board.toPlay;
      board.play(c, m);
      moves.push({ moveNo: moves.length + 1, c, m });
    }
  }

  const finalEval = await engine.analyze({
    board,
    komi,
    visits: 80,
    profile: 'objective',
    includeOwnership: true
  });

  return {
    moves,
    board,
    scoreLead: finalEval.scoreLead,
    winrate: finalEval.winrate,
    ownership_grid: finalEval.ownership_grid
  };
}

/**
 * Start a new Live Sparring session against KataGo (humanSL or full strength) with Real-Time Coach.
 * Supports trainingMode: 'full' | 'middlegame' | 'endgame'.
 */
async function startSparringSession(db, engine, {
  userId = 'user_default',
  userColor = 'B',
  opponentProfile = 'human_plus2',
  coachMode = 'realtime',
  trainingMode = 'full',
  komi = 7.5
}) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) || {
    id: userId,
    name: 'Player',
    fox_rank: '12k',
    human_profile: 'rank_16k'
  };

  const uColor = userColor === 'W' ? 'W' : 'B';
  const mode = TRAINING_MODES[trainingMode] ? trainingMode : 'full';
  const resolvedOpp = resolveOpponentProfile(opponentProfile, user.human_profile);
  const sessionId = 'spar_' + crypto.randomUUID().slice(0, 10);
  const now = new Date().toISOString();

  let moves = [];
  let board = new GoBoard();
  let openingAiTurn = null;
  let startMoveNo = 0;

  if (mode === 'middlegame' || mode === 'endgame') {
    const gen = await generateBalancedStartPosition(engine, {
      trainingMode: mode,
      userColor: uColor,
      komi
    });
    moves = gen.moves;
    board = gen.board;
    startMoveNo = moves.length;

    const lastM = moves.length > 0 ? moves[moves.length - 1] : { c: 'W', m: 'PASS' };
    const selfLead = uColor === 'B' ? gen.scoreLead : -gen.scoreLead;
    const leadStr = selfLead >= 0 ? `+${selfLead.toFixed(1)}` : selfLead.toFixed(1);
    const modeZh = TRAINING_MODES[mode];
    const sideZh = uColor === 'B' ? '黑棋' : '白棋';

    openingAiTurn = {
      move_no: startMoveNo,
      actor: 'ai',
      color: lastM.c,
      coord: lastM.m,
      obj_loss: 0,
      eval_tag: 'opening',
      commentary: `🎯 已由 KataGo 随机生成均势【${modeZh}】局面（当前第 ${startMoveNo} 手，本方目差 ${leadStr} 目，胜率约 ${Math.round((uColor === 'B' ? gen.winrate : 1 - gen.winrate) * 100)}%）。轮到你执${sideZh}开始实战训练！`,
      opportunity_alert: false,
      score_lead_black: gen.scoreLead
    };
  } else if (uColor === 'W') {
    // Full game & user chose White: KataGo plays Black's Move 1 immediately
    const aiPick = await _selectHumanLikeOpponentMove(engine, board, komi, resolvedOpp);
    board.play('B', aiPick.move);
    moves.push({ moveNo: 1, c: 'B', m: aiPick.move });
    startMoveNo = 1;

    const afterEval = await engine.analyze({
      board,
      komi,
      visits: 80,
      profile: 'objective',
      includeOwnership: true
    });

    const intentDesc = _describeMoveStyle(board, 'B', aiPick.move, 1);
    const commentary = `对局开始！KataGo（${PROFILE_LABELS[resolvedOpp] || resolvedOpp}）执黑先行落于 ${aiPick.move}（${intentDesc}）。轮到你执白布局。`;

    openingAiTurn = {
      move_no: 1,
      actor: 'ai',
      color: 'B',
      coord: aiPick.move,
      obj_loss: 0,
      eval_tag: 'opening',
      commentary,
      opportunity_alert: false,
      score_lead_black: afterEval.scoreLead
    };
  }

  const sessionStats = {
    training_mode: mode,
    training_mode_label: TRAINING_MODES[mode],
    start_move_no: startMoveNo
  };

  db.prepare(`
    INSERT INTO sparring_sessions
    (id, user_id, user_color, opponent_profile, coach_mode, komi, moves, status, result, stats, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'playing', NULL, ?, ?, ?)
  `).run(
    sessionId,
    userId,
    uColor,
    resolvedOpp,
    coachMode,
    komi,
    JSON.stringify(moves),
    JSON.stringify(sessionStats),
    now,
    now
  );

  if (openingAiTurn) {
    db.prepare(`
      INSERT INTO sparring_turns
      (id, session_id, move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
       evidence_id, best_move, best_variation, opportunity_alert, score_lead_black, created_at)
      VALUES (?, ?, ?, 'ai', ?, ?, 0, 'opening', NULL, ?, NULL, NULL, '[]', 0, ?, ?)
    `).run(
      'spt_' + crypto.randomUUID().slice(0, 10),
      sessionId,
      openingAiTurn.move_no,
      openingAiTurn.color,
      openingAiTurn.coord,
      openingAiTurn.commentary,
      openingAiTurn.score_lead_black,
      now
    );
  }

  return getSparringSessionState(db, engine, sessionId);
}


/**
 * Process User's Move -> Real-time Anti-Hallucination Coach Diagnosis -> KataGo Opponent Reply -> Opportunity Radar.
 */
async function playSparringMove(db, engine, {
  sessionId,
  coord,
  coachEnabled = true,
  asyncCoach = false,
  llmConfig = null,
  onProgress = null
}) {
  const session = db.prepare('SELECT * FROM sparring_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new Error(`对弈会话不存在: ${sessionId}`);
  if (session.status !== 'playing') throw new Error('该对局已结束');

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(session.user_id) || {
    fox_rank: '12k',
    human_profile: 'rank_16k'
  };

  const moves = JSON.parse(session.moves || '[]');
  const boardBeforeUser = GoBoard.fromSetup(null, moves);
  const userColor = session.user_color;
  const aiColor = oppositeColor(userColor);
  const komi = session.komi || 7.5;

  if (boardBeforeUser.toPlay !== userColor) {
    throw new Error('当前不是你的落子回合');
  }

  const upperCoord = String(coord || '').trim().toUpperCase();
  if (!boardBeforeUser.isLegal(userColor, upperCoord)) {
    const err = new Error(`非法落子 (${upperCoord})：该点已被占据、属于禁入自杀点或处于劫争禁手。`);
    err.code = 'ILLEGAL_MOVE';
    throw err;
  }

  const boardAfterUser = boardBeforeUser.clone();
  const userCaptureRes = boardAfterUser.play(userColor, upperCoord);
  const userMoveNo = moves.length + 1;
  moves.push({ moveNo: userMoveNo, c: userColor, m: upperCoord });
  const now = new Date().toISOString();

  // Fast silent sparring path when real-time coach commentary is toggled OFF
  if (!coachEnabled) {
    db.prepare(`
      INSERT INTO sparring_turns
      (id, session_id, move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
       evidence_id, best_move, best_variation, opportunity_alert, render_source, score_lead_black, created_at)
      VALUES (?, ?, ?, 'user', ?, ?, 0, 'silent', NULL, '（实时教练解说已关闭）', NULL, NULL, '[]', 0, 'muted', 0, ?)
    `).run('spt_' + crypto.randomUUID().slice(0, 10), sessionId, userMoveNo, userColor, upperCoord, now);

    if (
      moves.length >= 2 &&
      moves[moves.length - 1].m === 'PASS' &&
      moves[moves.length - 2].m === 'PASS'
    ) {
      const finalEval = await engine.analyze({ board: boardAfterUser, komi, visits: 120, profile: 'objective', includeOwnership: false });
      return _finalizeByScoring(db, engine, sessionId, moves, finalEval.scoreLead);
    }

    if (onProgress) {
      onProgress({
        stage: 'ai_thinking',
        label: `对手 (${PROFILE_LABELS[session.opponent_profile] || session.opponent_profile}) 正在落子...`
      });
    }

    const aiPick = await _selectHumanLikeOpponentMove(
      engine,
      boardAfterUser,
      komi,
      session.opponent_profile,
      null
    );
    const aiCoord = aiPick.move || 'PASS';

    if (upperCoord === 'PASS' && aiCoord === 'PASS') {
      moves.push({ moveNo: userMoveNo + 1, c: aiColor, m: 'PASS' });
      const finalEval = await engine.analyze({ board: boardAfterUser, komi, visits: 120, profile: 'objective', includeOwnership: false });
      return _finalizeByScoring(db, engine, sessionId, moves, finalEval.scoreLead);
    }

    const boardAfterAi = boardAfterUser.clone();
    boardAfterAi.play(aiColor, aiCoord);
    const aiMoveNo = userMoveNo + 1;
    moves.push({ moveNo: aiMoveNo, c: aiColor, m: aiCoord });

    db.prepare(`
      INSERT INTO sparring_turns
      (id, session_id, move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
       evidence_id, best_move, best_variation, opportunity_alert, render_source, score_lead_black, created_at)
      VALUES (?, ?, ?, 'ai', ?, ?, 0, 'silent', NULL, '（实时教练解说已关闭）', NULL, NULL, '[]', 0, 'muted', 0, ?)
    `).run('spt_' + crypto.randomUUID().slice(0, 10), sessionId, aiMoveNo, aiColor, aiCoord, now);

    db.prepare('UPDATE sparring_sessions SET moves = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(moves),
      now,
      sessionId
    );
    return getSparringSessionState(db, engine, sessionId);
  }

  // Decoupled Async Coach Path (Zero timing leak: AI replies immediately at constant speed;
  // full KataGo blunder diagnosis + LLM commentary run completely in the background!)
  if (asyncCoach) {
    if (
      moves.length >= 2 &&
      moves[moves.length - 1].m === 'PASS' &&
      moves[moves.length - 2].m === 'PASS'
    ) {
      const finalEval = await engine.analyze({ board: boardAfterUser, komi, visits: 120, profile: 'objective', includeOwnership: false });
      return _finalizeByScoring(db, engine, sessionId, moves, finalEval.scoreLead);
    }

    if (onProgress) {
      onProgress({
        stage: 'ai_thinking',
        label: `对手 (${PROFILE_LABELS[session.opponent_profile] || session.opponent_profile}) 正在落子...`
      });
    }

    const aiPick = await _selectHumanLikeOpponentMove(
      engine,
      boardAfterUser,
      komi,
      session.opponent_profile,
      null
    );
    const aiCoord = aiPick.move || 'PASS';

    if (upperCoord === 'PASS' && aiCoord === 'PASS') {
      moves.push({ moveNo: userMoveNo + 1, c: aiColor, m: 'PASS' });
      const finalEval = await engine.analyze({ board: boardAfterUser, komi, visits: 120, profile: 'objective', includeOwnership: false });
      return _finalizeByScoring(db, engine, sessionId, moves, finalEval.scoreLead);
    }

    const boardAfterAi = boardAfterUser.clone();
    boardAfterAi.play(aiColor, aiCoord);
    const aiMoveNo = userMoveNo + 1;
    moves.push({ moveNo: aiMoveNo, c: aiColor, m: aiCoord });

    const userTurnId = 'spt_' + crypto.randomUUID().slice(0, 10);
    const aiTurnId = 'spt_' + crypto.randomUUID().slice(0, 10);

    db.prepare(`
      INSERT INTO sparring_turns
      (id, session_id, move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
       evidence_id, best_move, best_variation, opportunity_alert, render_source, score_lead_black, created_at)
      VALUES (?, ?, ?, 'user', ?, ?, 0, 'analyzing', NULL, '后台教练正在分析本手得失...', NULL, NULL, '[]', 0, 'pending', 0, ?)
    `).run(userTurnId, sessionId, userMoveNo, userColor, upperCoord, now);

    db.prepare(`
      INSERT INTO sparring_turns
      (id, session_id, move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
       evidence_id, best_move, best_variation, opportunity_alert, render_source, score_lead_black, created_at)
      VALUES (?, ?, ?, 'ai', ?, ?, 0, 'analyzing', NULL, '后台教练正在解读对手应手...', NULL, NULL, '[]', 0, 'pending', 0, ?)
    `).run(aiTurnId, sessionId, aiMoveNo, aiColor, aiCoord, now);

    db.prepare('UPDATE sparring_sessions SET moves = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(moves),
      now,
      sessionId
    );

    // Fire-and-forget background coach diagnosis & LLM commentary (never blocks AI reply!)
    setImmediate(() => {
      _runBackgroundCoachAnalysis(db, engine, {
        sessionId,
        user,
        userColor,
        aiColor,
        komi,
        upperCoord,
        aiCoord,
        userMoveNo,
        aiMoveNo,
        userTurnId,
        aiTurnId,
        boardBeforeUser,
        boardAfterUser,
        boardAfterAi,
        userCaptureCount: userCaptureRes.captured.length,
        llmConfig
      }).catch(() => {
        // Ignore background errors if session was closed/undone
      });
    });

    return getSparringSessionState(db, engine, sessionId, { skipLiveEval: true });
  }

  if (onProgress) onProgress({ stage: 'evaluating_user', label: '客观主模型正在诊断你的落子得失...' });

  // 1. Evaluate position BEFORE and AFTER user's move (objective + user's own human rank baseline)

  const [evalBefore, evalAfterUser, humanBaselineBefore] = await Promise.all([
    engine.analyze({ board: boardBeforeUser, komi, visits: 120, profile: 'objective', includeOwnership: true }),
    engine.analyze({ board: boardAfterUser, komi, visits: 120, profile: 'objective', includeOwnership: true }),
    engine.analyze({
      board: boardBeforeUser,
      komi,
      visits: 30,
      profile: user.human_profile,
      includeOwnership: false
    })
  ]);

  const bestInfoBefore = (evalBefore.moveInfos && evalBefore.moveInfos[0]) || { move: 'PASS', pv: [] };
  const punishInfoAfter = (evalAfterUser.moveInfos && evalAfterUser.moveInfos[0]) || { move: 'PASS', pv: [] };

  const userLossRaw = userColor === 'B'
    ? evalBefore.scoreLead - evalAfterUser.scoreLead
    : evalAfterUser.scoreLead - evalBefore.scoreLead;
  const userLoss = Number(Math.max(0, userLossRaw).toFixed(1));
  const selfLeadAfterUser = Number(
    (userColor === 'B' ? evalAfterUser.scoreLead : -evalAfterUser.scoreLead).toFixed(1)
  );

  // Check if user played significantly better than a typical peer at their calibrated humanSL rank
  let beatPeerBy = 0;
  const peerTopMove = humanBaselineBefore.moveInfos && humanBaselineBefore.moveInfos[0];
  if (peerTopMove && peerTopMove.move !== upperCoord) {
    const peerLoss = userColor === 'B'
      ? evalBefore.scoreLead - peerTopMove.scoreLead
      : peerTopMove.scoreLead - evalBefore.scoreLead;
    beatPeerBy = Number(Math.max(0, peerLoss - userLoss).toFixed(1));
  }

  // Classify user's move quality & deterministic tactical feature if blunder
  const spCfg = thresholds.sparring;
  let userEvalTag = 'good';
  let userFeature = null;

  if (upperCoord === 'PASS') {
    userEvalTag = userLoss > spCfg.blunder_min_loss ? 'blunder' : 'pass';
  } else if (userLoss <= 0.8 && beatPeerBy >= spCfg.brilliant_beat_human_min && userMoveNo > 8) {
    userEvalTag = 'brilliant';
  } else if (userLoss <= spCfg.good_move_max_loss) {
    userEvalTag = 'good';
  } else if (userLoss < spCfg.blunder_min_loss) {
    userEvalTag = 'inaccuracy';
  } else {
    userEvalTag = 'blunder';
    const { dragons: dBefore } = analyzeBoard(boardBeforeUser, evalBefore.ownership_grid);
    const { dragons: dAfter } = analyzeBoard(boardAfterUser, evalAfterUser.ownership_grid);
    userFeature = classifyMoveFeature({
      moveNo: userMoveNo,
      playerColor: userColor,
      playedCoord: upperCoord,
      objLoss: userLoss,
      bestMove: bestInfoBefore.move,
      topCandidates: evalBefore.moveInfos || [],
      punishLine: punishInfoAfter.pv || [],
      boardBefore: boardBeforeUser,
      dragonsBefore: dBefore,
      dragonsAfter: dAfter
    });
  }

  // Extend best variation PV to 10-12 plies whenever user made an inaccuracy/blunder
  let extendedBestPv = (bestInfoBefore.pv || [bestInfoBefore.move]).slice(0, 12);
  if (
    (userEvalTag === 'blunder' || userEvalTag === 'inaccuracy') &&
    extendedBestPv.length < 10 &&
    bestInfoBefore.move !== 'PASS'
  ) {
    extendedBestPv = await engine.extendPv(boardBeforeUser, extendedBestPv, {
      komi,
      targetLen: 11,
      stepVisits: 90
    });
  }

  // Build Validator-verified commentary for User's move (100% slot-grounded, zero hallucinated numbers/coords)
  const userEvDbId = 'ev_sp_u_' + crypto.randomUUID().slice(0, 8);
  const userEvData = {
    move_no: userMoveNo,
    played: upperCoord,
    best_move: bestInfoBefore.move,
    user_loss: userLoss,
    beat_peer_mu: beatPeerBy,
    self_lead: selfLeadAfterUser,
    captured_cnt: userCaptureRes.captured.length,
    best_pv: extendedBestPv
  };
  db.prepare('INSERT INTO evidence (id, qa_id, kind, payload, created_at) VALUES (?, NULL, ?, ?, ?)').run(
    userEvDbId,
    'sparring_user_move',
    JSON.stringify(userEvData),
    now
  );

  const spMode = (llmConfig && llmConfig.sparringLlmMode) || 'key_moves';
  const llmEnabled = Boolean(llmConfig && llmConfig.apiKey && spMode !== 'off');
  const isUserKeyMove =
    userEvalTag === 'blunder' ||
    userEvalTag === 'brilliant' ||
    (userEvalTag === 'inaccuracy' && userLoss >= 2.5) ||
    spMode === 'every_move';

  const punishPv = (punishInfoAfter.pv || []).slice(0, 6);
  const spatialCoherence =
    upperCoord !== bestInfoBefore.move && bestInfoBefore.move !== 'PASS'
      ? assessSpatialCoherence(bestInfoBefore.move, upperCoord, userFeature, punishPv)
      : null;

  let tacticalDiff = null;
  if (
    (userEvalTag === 'blunder' || (isUserKeyMove && llmEnabled)) &&
    upperCoord !== 'PASS' &&
    bestInfoBefore.move !== 'PASS' &&
    upperCoord !== bestInfoBefore.move
  ) {
    try {
      tacticalDiff = await computeVariationTacticalDiff(engine, {
        board: boardBeforeUser,
        komi,
        perspectiveColor: userColor,
        userBaseProfile: user.human_profile,
        var1Moves: extendedBestPv,
        var2Moves: [upperCoord, ...punishPv.slice(0, 5)],
        var1Role: `引擎正着 ${bestInfoBefore.move}`,
        var2Role: `实战落子 ${upperCoord}`,
        probeCoord: upperCoord,
        includeEndgame: userMoveNo >= 110,
        baseOwnership: evalBefore.ownership_grid,
        baseScoreLead: evalBefore.scoreLead
      });
    } catch {
      tacticalDiff = null;
    }
  }

  if (llmEnabled && isUserKeyMove && onProgress) {
    onProgress({ stage: 'llm_user_commentary', label: '✨ 检测到关键手，LLM 私教正在撰写深度棋理点评...' });
  }

  const userCommentaryObj = await _renderValidatedUserMoveCommentary({
    userEvalTag,
    userFeature,
    userEvData,
    punishPv,
    spatialCoherence,
    tacticalDiff,
    userFoxRank: user.fox_rank || '12k',
    moveStyle: _describeMoveStyle(boardBeforeUser, userColor, upperCoord, userMoveNo),
    useLlm: llmEnabled && isUserKeyMove,
    llmConfig
  });

  db.prepare(`
    INSERT INTO sparring_turns
    (id, session_id, move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
     evidence_id, best_move, best_variation, opportunity_alert, render_source, score_lead_black, created_at)
    VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(
    'spt_' + crypto.randomUUID().slice(0, 10),
    sessionId,
    userMoveNo,
    userColor,
    upperCoord,
    userLoss,
    userEvalTag,
    userFeature ? userFeature.type : null,
    userCommentaryObj.text,
    userEvDbId,
    bestInfoBefore.move,
    JSON.stringify(userCommentaryObj.best_variation),
    userCommentaryObj.source,
    evalAfterUser.scoreLead,
    now
  );

  // Check consecutive two passes -> Game Over by scoring!
  if (
    moves.length >= 2 &&
    moves[moves.length - 1].m === 'PASS' &&
    moves[moves.length - 2].m === 'PASS'
  ) {
    return _finalizeByScoring(db, engine, sessionId, moves, evalAfterUser.scoreLead);
  }

  // 2. KataGo Opponent chooses human-like reply
  if (onProgress) {
    onProgress({
      stage: 'ai_thinking',
      label: `对手 (${PROFILE_LABELS[session.opponent_profile] || session.opponent_profile}) 正在思考应手...`
    });
  }

  let aiCoord = 'PASS';
  if (upperCoord === 'PASS' && userMoveNo >= 120 && punishInfoAfter.move === 'PASS') {
    aiCoord = 'PASS';
  } else {
    const aiPick = await _selectHumanLikeOpponentMove(
      engine,
      boardAfterUser,
      komi,
      session.opponent_profile,
      evalAfterUser
    );
    aiCoord = aiPick.move;
  }

  if (upperCoord === 'PASS' && aiCoord === 'PASS') {
    moves.push({ moveNo: userMoveNo + 1, c: aiColor, m: 'PASS' });
    return _finalizeByScoring(db, engine, sessionId, moves, evalAfterUser.scoreLead);
  }

  const boardAfterAi = boardAfterUser.clone();
  boardAfterAi.play(aiColor, aiCoord);
  const aiMoveNo = userMoveNo + 1;
  moves.push({ moveNo: aiMoveNo, c: aiColor, m: aiCoord });

  // 3. Objective evaluation after AI's reply to detect Opportunity Radar (did human-like AI make a mistake?)
  const evalAfterAi = await engine.analyze({
    board: boardAfterAi,
    komi,
    visits: 120,
    profile: 'objective',
    includeOwnership: true
  });

  const aiLossRaw = aiColor === 'B'
    ? evalAfterUser.scoreLead - evalAfterAi.scoreLead
    : evalAfterAi.scoreLead - evalAfterUser.scoreLead;
  const aiLoss = Number(Math.max(0, aiLossRaw).toFixed(1));
  const selfLeadNow = Number(
    (userColor === 'B' ? evalAfterAi.scoreLead : -evalAfterAi.scoreLead).toFixed(1)
  );

  const opportunityAlert = aiCoord !== 'PASS' && aiLoss >= spCfg.opponent_opportunity_min_loss;
  const aiStyleDesc = _describeMoveStyle(boardAfterUser, aiColor, aiCoord, aiMoveNo);

  const aiEvDbId = 'ev_sp_a_' + crypto.randomUUID().slice(0, 8);
  const aiEvData = {
    move_no: aiMoveNo,
    ai_move: aiCoord,
    ai_loss: aiLoss,
    self_lead: selfLeadNow,
    style_desc: aiStyleDesc
  };
  db.prepare('INSERT INTO evidence (id, qa_id, kind, payload, created_at) VALUES (?, NULL, ?, ?, ?)').run(
    aiEvDbId,
    'sparring_ai_move',
    JSON.stringify(aiEvData),
    now
  );

  const isAiKeyMove = opportunityAlert || spMode === 'every_move';
  if (llmEnabled && isAiKeyMove && onProgress) {
    onProgress({
      stage: 'llm_ai_commentary',
      label: opportunityAlert ? '⚡ 对手露出战机，LLM 私教正在提示方向（不剧透坐标）...' : '✨ LLM 私教正在解读对手意图...'
    });
  }

  const aiCommentaryObj = await _renderValidatedAiMoveCommentary({
    aiColor,
    aiEvData,
    opportunityAlert,
    useLlm: llmEnabled && isAiKeyMove,
    llmConfig
  });

  db.prepare(`
    INSERT INTO sparring_turns
    (id, session_id, move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
     evidence_id, best_move, best_variation, opportunity_alert, render_source, score_lead_black, created_at)
    VALUES (?, ?, ?, 'ai', ?, ?, ?, ?, NULL, ?, ?, NULL, '[]', ?, ?, ?, ?)
  `).run(
    'spt_' + crypto.randomUUID().slice(0, 10),
    sessionId,
    aiMoveNo,
    aiColor,
    aiCoord,
    aiLoss,
    opportunityAlert ? 'opportunity' : 'normal',
    aiCommentaryObj.text,
    aiEvDbId,
    opportunityAlert ? 1 : 0,
    aiCommentaryObj.source,
    evalAfterAi.scoreLead,
    now
  );

  db.prepare('UPDATE sparring_sessions SET moves = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(moves),
    now,
    sessionId
  );

  return getSparringSessionState(db, engine, sessionId);
}


/**
 * Human-like Move Sampler driven by KataGo humanSL neural network + Blunder Cap
 */
async function _selectHumanLikeOpponentMove(engine, board, komi, opponentProfile, precomputedObj = null) {
  if (opponentProfile === 'objective') {
    const objRes = precomputedObj || (await engine.analyze({ board, komi, visits: 160, profile: 'objective', includeOwnership: false }));
    const best = (objRes.moveInfos && objRes.moveInfos[0]) || { move: 'PASS' };
    return { move: best.move };
  }

  const [humanRes, objRes] = await Promise.all([
    engine.analyze({
      board,
      komi,
      visits: 60,
      profile: opponentProfile,
      includeOwnership: false,
      skipCache: true
    }),
    precomputedObj
      ? Promise.resolve(precomputedObj)
      : engine.analyze({ board, komi, visits: 80, profile: 'objective', includeOwnership: false })
  ]);

  const color = board.toPlay;
  const bestObjLead = objRes.scoreLead;
  const blunderCap = thresholds.sparring.ai_self_blunder_cap_mu;

  // Build candidate pool from humanSL policy_grid (authentic human distribution!) or moveInfos
  const candidates = [];
  if (Array.isArray(humanRes.policy_grid) && humanRes.policy_grid.length >= 361) {
    const legal = board.getLegalMoves(color);
    for (const coord of legal) {
      const xy = coordToXY(coord);
      if (!xy || xy.pass) continue;
      const prob = humanRes.policy_grid[xy.y * SIZE + xy.x] || 0;
      if (prob >= 0.015) {
        const mi = (humanRes.moveInfos || []).find((m) => m.move === coord) ||
                   (objRes.moveInfos || []).find((m) => m.move === coord);
        const estLoss = mi
          ? (color === 'B' ? bestObjLead - mi.scoreLead : mi.scoreLead - bestObjLead)
          : 4.0;
        candidates.push({ move: coord, prob, estLoss });
      }
    }
  }

  if (candidates.length === 0) {
    for (const mi of (humanRes.moveInfos || []).slice(0, 6)) {
      if (!board.isLegal(color, mi.move)) continue;
      const estLoss = color === 'B' ? bestObjLead - mi.scoreLead : mi.scoreLead - bestObjLead;
      candidates.push({ move: mi.move, prob: Math.max(0.02, mi.prior || 0.1), estLoss });
    }
  }

  if (candidates.length === 0) {
    const fallbackMove = (objRes.moveInfos && objRes.moveInfos[0] && objRes.moveInfos[0].move) || 'PASS';
    return { move: fallbackMove };
  }

  candidates.sort((a, b) => b.prob - a.prob);
  // Filter out catastrophic self-fill / absurd 15+ point blunders if any reasonable human move exists
  let pool = candidates.slice(0, 5).filter((c) => c.estLoss <= blunderCap);
  if (pool.length === 0) pool = candidates.slice(0, 2);

  // Sample proportionally to humanSL probability so openings & midgame feel genuinely human and varied
  const sumP = pool.reduce((acc, c) => acc + c.prob, 0);
  let r = Math.random() * sumP;
  for (const c of pool) {
    r -= c.prob;
    if (r <= 0) return { move: c.move };
  }
  return { move: pool[0].move };
}

/**
 * Validator-guarded slot commentary builder for User's played move.
 * Uses remote LLM on key moves (blunder / brilliant / notable inaccuracy / every_move) with 1 retry + deterministic fallback.
 */
async function _renderValidatedUserMoveCommentary({
  userEvalTag,
  userFeature,
  userEvData,
  punishPv = [],
  spatialCoherence = null,
  tacticalDiff = null,
  userFoxRank = '12k',
  moveStyle = '',
  useLlm = false,
  llmConfig = null
}) {
  const byId = new Map([['ev_001', { id: 'ev_001', kind: 'user_move', data: userEvData }]]);
  if (tacticalDiff) {
    byId.set('ev_002', { id: 'ev_002', kind: 'tactical_diff', data: tacticalDiff });
  }
  const allowedCoords = new Set(
    [
      userEvData.played,
      userEvData.best_move,
      ...(userEvData.best_pv || []),
      ...(punishPv || []).slice(0, 4),
      userFeature && userFeature.anchor_coord,
      tacticalDiff && tacticalDiff.opp_best_reply,
      tacticalDiff && tacticalDiff.accessible_human_move
    ].filter((c) => c && c !== 'PASS')
  );
  const bundle = { byId, allowedCoords };

  const defaultVariations =
    userEvalTag === 'blunder' || userEvalTag === 'inaccuracy'
      ? [{ id: 'VAR_1', moves: userEvData.best_pv, label: '正着参考路线' }]
      : [];
  const verdictStr = userEvalTag === 'blunder' ? 'user_wrong' : 'user_right';

  // 1. Try LLM for key moves (Causal 3-Part Structure + Spatial Coherence Guard + Validator retry)
  if (useLlm && llmConfig && llmConfig.apiKey) {
    let lastError = null;
    const coherenceRule = spatialCoherence
      ? spatialCoherence.rule_zh
      : '请保持实战与推荐手之间的因果逻辑严密一致。';

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const sysPrompt = [
          `你是正在旁边观战指导野狐 ${userFoxRank} 棋友的资深职业围棋私教，请结合该段位水平针对刚落下的这一手关键棋写一段逻辑严密、直击要害的点评（80-160字）。`,
          '必须遵循「因果三要素」结构：',
          '① 实战后果：结合 PUNISH_PV 与 TACTICAL_DIFF 讲清实战落子后对手如何应对/惩罚、导致哪块空或厚薄受损；',
          '② 正着意图：讲清推荐手 best_move 的真实作用（手筋/局部补强/浅削/打入/全局大场/弃子转换），必须与 SPATIAL_COHERENCE 严格一致；',
          '③ 一句提炼：给出该段位能立刻记住的一句围棋原则。',
          coherenceRule,
          '只输出严格JSON：{"template":str}。',
          '防幻觉铁律：',
          '1. 凡涉及目数、气数、百分比的数字，只能用槽位引用：{{ev_001.user_loss}}、{{ev_001.self_lead}}、{{ev_001.beat_peer_mu}}（或 ev_002 中的精确字段），严禁裸写带单位的数字！',
          `2. 严禁出现 ALLOWED_COORDS 以外的任何棋盘坐标；ALLOWED_COORDS = ${JSON.stringify(Array.from(allowedCoords))}。`,
          '3. 可提及 VAR_1 引导棋友点击查看正着变化，严禁提及大雪崩、大斜、妖刀。',
          lastError ? `【修正】上次输出未通过校验（${lastError}），请严格按规则重写。` : ''
        ].filter(Boolean).join('\n');

        const llmResp = await callLlmJson({
          llmConfig,
          modelKind: 'render',
          temperature: 0.25,
          timeoutMs: 28000,
          systemPrompt: sysPrompt,
          userPayload: {
            eval_tag: userEvalTag,
            feature_type: userFeature ? userFeature.type : null,
            feature_plain: userFeature ? userFeature.plain : null,
            move_style: moveStyle,
            PUNISH_PV: (punishPv || []).slice(0, 4),
            SPATIAL_COHERENCE: spatialCoherence,
            TACTICAL_DIFF: tacticalDiff,
            ev_001: userEvData
          }
        });

        const check = validateRenderedOutput(
          {
            title: '你的落子诊断',
            verdict: verdictStr,
            used_evidence: tacticalDiff ? ['ev_001', 'ev_002'] : ['ev_001'],
            variations: defaultVariations,
            template: llmResp && llmResp.template
          },
          bundle
        );
        if (check.ok) {
          return {
            text: check.rendered_text,
            best_variation: defaultVariations.length > 0 ? defaultVariations[0].moves : [],
            source: 'llm_validated'
          };
        }
        lastError = `${check.reason}: ${check.detail}`;
      } catch (err) {
        lastError = err.message;
      }
    }
  }

  // 2. Coherent Deterministic Slot Template Fallback (guaranteed 100% pass & spatially coherent)
  const reasonSuffix = tacticalDiff && tacticalDiff.key_reason_text
    ? `核心棋理：${tacticalDiff.key_reason_text}。`
    : '';
  const isGlobalShift = spatialCoherence && spatialCoherence.relation === 'global_priority';

  let template;
  if (userEvalTag === 'brilliant') {
    template = `🌟 超水平好手！你走的 ${userEvData.played} 精准命中了客观最佳急所（比同段位常见下法多便宜了 {{ev_001.beat_peer_mu}} 目），目前本方净目差 {{ev_001.self_lead}} 目。`;
  } else if (userEvalTag === 'good') {
    const sameAsBest = userEvData.played === userEvData.best_move;
    template = sameAsBest
      ? `✅ 正着！${userEvData.played} 正是当前局面的第一选点，步调扎实，当前本方净目差 {{ev_001.self_lead}} 目。`
      : `✅ 好棋！${userEvData.played} 与引擎首选 ${userEvData.best_move} 价值相当（分差仅 {{ev_001.user_loss}} 目），当前本方净目差 {{ev_001.self_lead}} 目。`;
  } else if (userEvalTag === 'inaccuracy') {
    const dirNote = isGlobalShift
      ? `此时应脱先抢占他处更大的全局急所 ${userEvData.best_move}`
      : `同局部优先走 ${userEvData.best_move} 效率更高`;
    template = `⚠️ 稍缓次选：实战 ${userEvData.played} 略微亏损 {{ev_001.user_loss}} 目；${dirNote}（可点 VAR_1 查看）。${reasonSuffix}当前本方净目差 {{ev_001.self_lead}} 目。`;
  } else if (userEvalTag === 'pass') {
    template = `你选择了停一手（PASS），当前本方净目差 {{ev_001.self_lead}} 目。`;
  } else {
    const featTag = userFeature ? `【${userFeature.type}】` : '【失误预警】';
    const actionNote = isGlobalShift
      ? `此处不必拘泥于实战局部，全局更大急所在 ${userEvData.best_move}`
      : `局部急所应在 ${userEvData.best_move}`;
    template = `❌ ${featTag} 实战 ${userEvData.played} 客观亏损 {{ev_001.user_loss}} 目！${actionNote}（点击 VAR_1 复核正着，或点「悔棋重下」立即订正）。${reasonSuffix}当前本方净目差变为 {{ev_001.self_lead}} 目。`;
  }

  const check = validateRenderedOutput(
    {
      title: '你的落子诊断',
      verdict: verdictStr,
      used_evidence: ['ev_001'],
      variations: defaultVariations,
      template
    },
    bundle
  );

  return {
    text: check.ok ? check.rendered_text : `实战 ${userEvData.played}，本手损益 ${userEvData.user_loss} 目。`,
    best_variation: defaultVariations.length > 0 ? defaultVariations[0].moves : [],
    source: 'deterministic_slot'
  };
}

/**
 * Validator-guarded slot commentary builder for AI Opponent's move (never leaks user's next best coordinate!).
 */
async function _renderValidatedAiMoveCommentary({
  aiColor,
  aiEvData,
  opportunityAlert,
  useLlm = false,
  llmConfig = null
}) {
  const byId = new Map([['ev_002', { id: 'ev_002', kind: 'ai_move', data: aiEvData }]]);
  const allowedCoords = new Set([aiEvData.ai_move].filter((c) => c && c !== 'PASS'));
  const bundle = { byId, allowedCoords };
  const sideZh = aiColor === 'B' ? '黑棋' : '白棋';

  if (useLlm && llmConfig && llmConfig.apiKey && aiEvData.ai_move !== 'PASS') {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const sysPrompt = [
          '你是围棋陪练私教，请解读对手刚刚下的这一手棋（40-100字）。',
          opportunityAlert
            ? '对手刚刚走出了明显破绽！请激发棋友的警觉与进攻意识，引导他观察断点、弱棋或大场，【绝对禁止剧透棋友下一步应该落子的具体坐标】！'
            : '请简明解读对手这一手的战略意图，引导棋友独立思考下一步应对。',
          '只输出严格JSON：{"template":str}。',
          '防幻觉铁律：',
          '1. 涉及目数只能写槽位 {{ev_002.ai_loss}} 或 {{ev_002.self_lead}}，严禁裸写带单位的数字！',
          `2. 全文只允许出现坐标 ${aiEvData.ai_move}，严禁出现任何其他棋盘坐标！`,
          lastError ? `【修正】上次输出未通过校验（${lastError}），请修正。` : ''
        ].filter(Boolean).join('\n');

        const llmResp = await callLlmJson({
          llmConfig,
          modelKind: 'render',
          temperature: 0.3,
          timeoutMs: 28000,
          systemPrompt: sysPrompt,
          userPayload: {
            opponent_color: sideZh,
            opportunity_alert: opportunityAlert,
            ev_002: aiEvData
          }
        });

        const check = validateRenderedOutput(
          {
            title: '对手着法解读',
            verdict: 'agent_right',
            used_evidence: ['ev_002'],
            variations: [],
            template: llmResp && llmResp.template
          },
          bundle
        );
        if (check.ok) {
          return { text: check.rendered_text, source: 'llm_validated' };
        }
        lastError = `${check.reason}: ${check.detail}`;
      } catch (err) {
        lastError = err.message;
      }
    }
  }

  let template;
  if (aiEvData.ai_move === 'PASS') {
    template = `对手（${sideZh}）选择停一手（PASS）。若你也认为官子已收完，可点击「停一手」进入数子结算。`;
  } else if (opportunityAlert) {
    template = `⚡ 战机雷达：对手（${sideZh}）刚刚下的 ${aiEvData.ai_move}（${aiEvData.style_desc}）露出了实战破绽，客观亏损约 {{ev_002.ai_loss}} 目！仔细观察局部断点、气数或全局急所，看你能否抓住机会惩罚它！`;
  } else {
    template = `对手（${sideZh}）应于 ${aiEvData.ai_move}（${aiEvData.style_desc}），行棋符合该段位人类棋感。当前本方净目差 {{ev_002.self_lead}} 目，请独立思考下一步方向。`;
  }

  const check = validateRenderedOutput(
    {
      title: '对手着法解读',
      verdict: 'agent_right',
      used_evidence: ['ev_002'],
      variations: [],
      template
    },
    bundle
  );

  return {
    text: check.ok ? check.rendered_text : `${sideZh}落子 ${aiEvData.ai_move}（${aiEvData.style_desc}）。`,
    source: 'deterministic_slot'
  };
}

function _describeMoveStyle(boardBefore, color, coord, moveNo) {
  if (!coord || coord === 'PASS') return '虚手停着';
  const xy = coordToXY(coord);
  if (!xy || xy.pass) return '常规行棋';

  const opp = oppositeColor(color);
  let adjEnemy = 0;
  let adjFriend = 0;
  for (const [nx, ny] of neighbors(xy.x, xy.y)) {
    const c = boardBefore.get(nx, ny);
    if (c === opp) adjEnemy++;
    else if (c === color) adjFriend++;
  }

  const distX = Math.min(xy.x, SIZE - 1 - xy.x) + 1;
  const distY = Math.min(xy.y, SIZE - 1 - xy.y) + 1;
  const minLine = Math.min(distX, distY);

  if (adjEnemy > 0 && adjFriend > 0) return '贴身扳挡/分断接触战';
  if (adjEnemy > 0) return '靠搭紧气施压';
  if (moveNo <= 16 && distX <= 5 && distY <= 5) {
    return adjFriend > 0 ? '缔角守角固本' : '占角/挂角布局';
  }
  if (moveNo >= 130 && minLine <= 2) return '二路官子收束';
  if (minLine === 3 || minLine === 4) {
    return adjFriend > 0 ? '边路延展整形' : '抢占边角三四线大场';
  }
  if (minLine >= 5) return '向中腹出头消涨势力';
  return '局部定型巩固';
}

/**
 * Two-Tier Progressive Hint (Level 1: Strategic Direction without spoiling coordinates; Level 2: Dual-perspective candidates + VAR_1)
 */
async function getSparringHint(db, engine, { sessionId, level = 1 }) {
  const session = db.prepare('SELECT * FROM sparring_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new Error('对局不存在');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(session.user_id) || {
    fox_rank: '12k',
    human_profile: 'rank_16k'
  };

  const moves = JSON.parse(session.moves || '[]');
  const board = GoBoard.fromSetup(null, moves);
  const komi = session.komi || 7.5;
  const userColor = session.user_color;

  const [objEval, humanPlusEval] = await Promise.all([
    engine.analyze({ board, komi, visits: 150, profile: 'objective', includeOwnership: true }),
    engine.analyze({
      board,
      komi,
      visits: 60,
      profile: 'human_plus2',
      userBaseProfile: user.human_profile,
      includeOwnership: false
    })
  ]);

  const { dragons } = analyzeBoard(board, objEval.ownership_grid);
  const bestInfo = (objEval.moveInfos && objEval.moveInfos[0]) || { move: 'PASS', pv: [] };
  const bestZone = _coordToBoardZone(bestInfo.move);

  const ownWeak = dragons.filter((d) => d.color === userColor && d.status === 'weak_unsettled');
  const oppWeak = dragons.filter((d) => d.color !== userColor && d.status === 'weak_unsettled');

  if (Number(level) === 1) {
    let focusMsg;
    if (ownWeak.length > 0) {
      focusMsg = `🧭 一级方向提示（不剧透坐标）：盘面存在 ${ownWeak.length} 块己方未安定弱棋（最薄处仅 ${Math.min(...ownWeak.map((d) => d.min_liberties))} 气），急所先于大场！请重点审视【${bestZone}】一带的连接、出头或做活。`;
    } else if (oppWeak.length > 0) {
      focusMsg = `🧭 一级方向提示（不剧透坐标）：对手有 ${oppWeak.length} 块棋尚未完全活净，当前最有价值的攻防焦点位于【${bestZone}】，思考如何借攻击顺势成空。`;
    } else {
      focusMsg = `🧭 一级方向提示（不剧透坐标）：全盘暂无生死急所，属于价值比拼阶段。当前最大的大场/官子位于【${bestZone}】方向，看看哪里空间最开阔或能先手搜刮。`;
    }
    return {
      level: 1,
      zone: bestZone,
      hint: focusMsg
    };
  }

  // Level 2: Reveal concrete objective best move & accessible human_plus2 move + variation
  let humanGoodMove = bestInfo.move;
  for (const hm of humanPlusEval.moveInfos || []) {
    const matchObj = (objEval.moveInfos || []).find((om) => om.move === hm.move);
    if (matchObj && Math.abs(objEval.scoreLead - matchObj.scoreLead) <= 1.5) {
      humanGoodMove = hm.move;
      break;
    }
  }

  let hintPv = (bestInfo.pv || [bestInfo.move]).slice(0, 12);
  if (hintPv.length < 10 && bestInfo.move !== 'PASS') {
    hintPv = await engine.extendPv(board, hintPv, { komi, targetLen: 11, stepVisits: 90 });
  }
  return {
    level: 2,
    zone: bestZone,
    ai_best: bestInfo.move,
    human_recommend: humanGoodMove,
    pv: hintPv,
    hint: `💡 二级选点提示：客观最佳选点为 ${bestInfo.move}（同段位易掌握好手：${humanGoodMove}），预期后续演变（${hintPv.length}手）：${hintPv.join(' → ')}。`
  };
}

function _coordToBoardZone(coord) {
  const xy = coordToXY(coord);
  if (!xy || xy.pass) return '全局收束';
  const h = xy.x <= 5 ? '左' : xy.x >= 13 ? '右' : '中';
  const v = xy.y <= 5 ? '上' : xy.y >= 13 ? '下' : '腹';
  if (h === '中' && v === '腹') return '中腹中央';
  if (h === '中') return `${v}方边路`;
  if (v === '腹') return `${h}侧边路`;
  return `${h}${v}角部`;
}

/**
 * Undo last round (removes AI's reply + User's last move so user can immediately correct a mistake!)
 */
async function undoSparringTurn(db, engine, sessionId) {
  const session = db.prepare('SELECT * FROM sparring_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new Error('对局不存在');

  const moves = JSON.parse(session.moves || '[]');
  const sessStats = (() => {
    try { return JSON.parse(session.stats || '{}'); } catch { return {}; }
  })();
  const minMoves = typeof sessStats.start_move_no === 'number'
    ? sessStats.start_move_no
    : (session.user_color === 'W' ? 1 : 0);
  if (moves.length <= minMoves) {
    throw new Error('已退回本局训练起点，无法继续悔棋');
  }

  // Pop back until it is user's turn again (usually pops AI reply + user move = 2 plies)
  let removedCount = 0;
  while (moves.length > minMoves && removedCount < 2) {
    const popped = moves.pop();
    removedCount++;
    if (popped.c === session.user_color) break;
  }

  const maxKeepMoveNo = moves.length;
  db.prepare('DELETE FROM sparring_turns WHERE session_id = ? AND move_no > ?').run(
    sessionId,
    maxKeepMoveNo
  );
  db.prepare(
    "UPDATE sparring_sessions SET moves = ?, status = 'playing', result = NULL, updated_at = ? WHERE id = ?"
  ).run(JSON.stringify(moves), new Date().toISOString(), sessionId);

  return getSparringSessionState(db, engine, sessionId);
}


/**
 * Resign or score-finish the sparring game
 */
async function finishSparringSession(db, engine, { sessionId, action = 'score' }) {
  const session = db.prepare('SELECT * FROM sparring_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new Error('对局不存在');
  const moves = JSON.parse(session.moves || '[]');

  if (action === 'resign') {
    const winner = oppositeColor(session.user_color);
    const result = `${winner}+R`;
    db.prepare(
      "UPDATE sparring_sessions SET status = 'finished', result = ?, updated_at = ? WHERE id = ?"
    ).run(result, new Date().toISOString(), sessionId);
    return getSparringSessionState(db, engine, sessionId);
  }

  const board = GoBoard.fromSetup(null, moves);
  const finalEval = await engine.analyze({
    board,
    komi: session.komi || 7.5,
    visits: 200,
    profile: 'objective',
    includeOwnership: true
  });
  return _finalizeByScoring(db, engine, sessionId, moves, finalEval.scoreLead);
}

async function _finalizeByScoring(db, engine, sessionId, moves, scoreLeadBlack) {
  const winner = scoreLeadBlack >= 0 ? 'B' : 'W';
  const margin = Math.max(0.5, Number(Math.abs(scoreLeadBlack).toFixed(1)));
  const result = `${winner}+${margin}`;
  db.prepare(
    "UPDATE sparring_sessions SET moves = ?, status = 'finished', result = ?, updated_at = ? WHERE id = ?"
  ).run(JSON.stringify(moves), result, new Date().toISOString(), sessionId);

  return getSparringSessionState(db, engine, sessionId);
}

/**
 * Background Coach Worker: runs KataGo objective diagnosis + PV extension + LLM commentary
 * completely decoupled from AI move reply so blunder/LLM latency NEVER leaks into AI response time!
 */
async function _runBackgroundCoachAnalysis(db, engine, {
  sessionId,
  user,
  userColor,
  aiColor,
  komi,
  upperCoord,
  aiCoord,
  userMoveNo,
  aiMoveNo,
  userTurnId,
  aiTurnId,
  boardBeforeUser,
  boardAfterUser,
  boardAfterAi,
  userCaptureCount,
  llmConfig
}) {
  const now = new Date().toISOString();
  const [evalBefore, evalAfterUser, humanBaselineBefore, evalAfterAi] = await Promise.all([
    engine.analyze({ board: boardBeforeUser, komi, visits: 120, profile: 'objective', includeOwnership: true }),
    engine.analyze({ board: boardAfterUser, komi, visits: 120, profile: 'objective', includeOwnership: true }),
    engine.analyze({ board: boardBeforeUser, komi, visits: 30, profile: user.human_profile, includeOwnership: false }),
    engine.analyze({ board: boardAfterAi, komi, visits: 120, profile: 'objective', includeOwnership: true })
  ]);

  // Verify turns weren't undone while engine was running
  const stillExists = db.prepare('SELECT id FROM sparring_turns WHERE id = ?').get(userTurnId);
  if (!stillExists) return;

  const bestInfoBefore = (evalBefore.moveInfos && evalBefore.moveInfos[0]) || { move: 'PASS', pv: [] };
  const punishInfoAfter = (evalAfterUser.moveInfos && evalAfterUser.moveInfos[0]) || { move: 'PASS', pv: [] };

  const userLossRaw = userColor === 'B'
    ? evalBefore.scoreLead - evalAfterUser.scoreLead
    : evalAfterUser.scoreLead - evalBefore.scoreLead;
  const userLoss = Number(Math.max(0, userLossRaw).toFixed(1));
  const selfLeadAfterUser = Number(
    (userColor === 'B' ? evalAfterUser.scoreLead : -evalAfterUser.scoreLead).toFixed(1)
  );

  let beatPeerBy = 0;
  const peerTopMove = humanBaselineBefore.moveInfos && humanBaselineBefore.moveInfos[0];
  if (peerTopMove && peerTopMove.move !== upperCoord) {
    const peerLoss = userColor === 'B'
      ? evalBefore.scoreLead - peerTopMove.scoreLead
      : peerTopMove.scoreLead - evalBefore.scoreLead;
    beatPeerBy = Number(Math.max(0, peerLoss - userLoss).toFixed(1));
  }

  const spCfg = thresholds.sparring;
  let userEvalTag = 'good';
  let userFeature = null;

  if (upperCoord === 'PASS') {
    userEvalTag = userLoss > spCfg.blunder_min_loss ? 'blunder' : 'pass';
  } else if (userLoss <= 0.8 && beatPeerBy >= spCfg.brilliant_beat_human_min && userMoveNo > 8) {
    userEvalTag = 'brilliant';
  } else if (userLoss <= spCfg.good_move_max_loss) {
    userEvalTag = 'good';
  } else if (userLoss < spCfg.blunder_min_loss) {
    userEvalTag = 'inaccuracy';
  } else {
    userEvalTag = 'blunder';
    const { dragons: dBefore } = analyzeBoard(boardBeforeUser, evalBefore.ownership_grid);
    const { dragons: dAfter } = analyzeBoard(boardAfterUser, evalAfterUser.ownership_grid);
    userFeature = classifyMoveFeature({
      moveNo: userMoveNo,
      playerColor: userColor,
      playedCoord: upperCoord,
      objLoss: userLoss,
      bestMove: bestInfoBefore.move,
      topCandidates: evalBefore.moveInfos || [],
      punishLine: punishInfoAfter.pv || [],
      boardBefore: boardBeforeUser,
      dragonsBefore: dBefore,
      dragonsAfter: dAfter
    });
  }

  let extendedBestPv = (bestInfoBefore.pv || [bestInfoBefore.move]).slice(0, 12);
  if (
    (userEvalTag === 'blunder' || userEvalTag === 'inaccuracy') &&
    extendedBestPv.length < 10 &&
    bestInfoBefore.move !== 'PASS'
  ) {
    extendedBestPv = await engine.extendPv(boardBeforeUser, extendedBestPv, {
      komi,
      targetLen: 11,
      stepVisits: 90
    });
  }

  const userEvDbId = 'ev_sp_u_' + crypto.randomUUID().slice(0, 8);
  const userEvData = {
    move_no: userMoveNo,
    played: upperCoord,
    best_move: bestInfoBefore.move,
    user_loss: userLoss,
    beat_peer_mu: beatPeerBy,
    self_lead: selfLeadAfterUser,
    captured_cnt: userCaptureCount,
    best_pv: extendedBestPv
  };
  db.prepare('INSERT INTO evidence (id, qa_id, kind, payload, created_at) VALUES (?, NULL, ?, ?, ?)').run(
    userEvDbId,
    'sparring_user_move',
    JSON.stringify(userEvData),
    now
  );

  const aiLossRaw = aiColor === 'B'
    ? evalAfterUser.scoreLead - evalAfterAi.scoreLead
    : evalAfterAi.scoreLead - evalAfterUser.scoreLead;
  const aiLoss = Number(Math.max(0, aiLossRaw).toFixed(1));
  const selfLeadNow = Number(
    (userColor === 'B' ? evalAfterAi.scoreLead : -evalAfterAi.scoreLead).toFixed(1)
  );
  const opportunityAlert = aiCoord !== 'PASS' && aiLoss >= spCfg.opponent_opportunity_min_loss;
  const aiStyleDesc = _describeMoveStyle(boardAfterUser, aiColor, aiCoord, aiMoveNo);

  const aiEvDbId = 'ev_sp_a_' + crypto.randomUUID().slice(0, 8);
  const aiEvData = {
    move_no: aiMoveNo,
    ai_move: aiCoord,
    ai_loss: aiLoss,
    self_lead: selfLeadNow,
    style_desc: aiStyleDesc
  };
  db.prepare('INSERT INTO evidence (id, qa_id, kind, payload, created_at) VALUES (?, NULL, ?, ?, ?)').run(
    aiEvDbId,
    'sparring_ai_move',
    JSON.stringify(aiEvData),
    now
  );

  const spMode = (llmConfig && llmConfig.sparringLlmMode) || 'key_moves';
  const llmEnabled = Boolean(llmConfig && llmConfig.apiKey && spMode !== 'off');
  const isUserKeyMove =
    userEvalTag === 'blunder' ||
    userEvalTag === 'brilliant' ||
    (userEvalTag === 'inaccuracy' && userLoss >= 2.5) ||
    spMode === 'every_move';
  const isAiKeyMove = opportunityAlert || spMode === 'every_move';

  const punishPv = (punishInfoAfter.pv || []).slice(0, 6);
  const spatialCoherence =
    upperCoord !== bestInfoBefore.move && bestInfoBefore.move !== 'PASS'
      ? assessSpatialCoherence(bestInfoBefore.move, upperCoord, userFeature, punishPv)
      : null;

  let tacticalDiff = null;
  if (
    (userEvalTag === 'blunder' || (isUserKeyMove && llmEnabled)) &&
    upperCoord !== 'PASS' &&
    bestInfoBefore.move !== 'PASS' &&
    upperCoord !== bestInfoBefore.move
  ) {
    try {
      tacticalDiff = await computeVariationTacticalDiff(engine, {
        board: boardBeforeUser,
        komi,
        perspectiveColor: userColor,
        userBaseProfile: user.human_profile,
        var1Moves: extendedBestPv,
        var2Moves: [upperCoord, ...punishPv.slice(0, 5)],
        var1Role: `引擎正着 ${bestInfoBefore.move}`,
        var2Role: `实战落子 ${upperCoord}`,
        probeCoord: upperCoord,
        includeEndgame: userMoveNo >= 110,
        baseOwnership: evalBefore.ownership_grid,
        baseScoreLead: evalBefore.scoreLead
      });
    } catch {
      tacticalDiff = null;
    }
  }

  const [userCommentaryObj, aiCommentaryObj] = await Promise.all([
    _renderValidatedUserMoveCommentary({
      userEvalTag,
      userFeature,
      userEvData,
      punishPv,
      spatialCoherence,
      tacticalDiff,
      userFoxRank: user.fox_rank || '12k',
      moveStyle: _describeMoveStyle(boardBeforeUser, userColor, upperCoord, userMoveNo),
      useLlm: llmEnabled && isUserKeyMove,
      llmConfig
    }),
    _renderValidatedAiMoveCommentary({
      aiColor,
      aiEvData,
      opportunityAlert,
      useLlm: llmEnabled && isAiKeyMove,
      llmConfig
    })
  ]);

  // Re-check before writing in case Undo ran while LLM was generating
  const stillExists2 = db.prepare('SELECT id FROM sparring_turns WHERE id = ?').get(userTurnId);
  if (!stillExists2) return;

  db.prepare(`
    UPDATE sparring_turns
    SET obj_loss = ?, eval_tag = ?, feature_type = ?, commentary = ?, evidence_id = ?,
        best_move = ?, best_variation = ?, render_source = ?, score_lead_black = ?
    WHERE id = ?
  `).run(
    userLoss,
    userEvalTag,
    userFeature ? userFeature.type : null,
    userCommentaryObj.text,
    userEvDbId,
    bestInfoBefore.move,
    JSON.stringify(userCommentaryObj.best_variation),
    userCommentaryObj.source,
    evalAfterUser.scoreLead,
    userTurnId
  );

  db.prepare(`
    UPDATE sparring_turns
    SET obj_loss = ?, eval_tag = ?, commentary = ?, evidence_id = ?,
        opportunity_alert = ?, render_source = ?, score_lead_black = ?
    WHERE id = ?
  `).run(
    aiLoss,
    opportunityAlert ? 'opportunity' : 'normal',
    aiCommentaryObj.text,
    aiEvDbId,
    opportunityAlert ? 1 : 0,
    aiCommentaryObj.source,
    evalAfterAi.scoreLead,
    aiTurnId
  );

  const turns = db.prepare(`
    SELECT move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
           evidence_id, best_move, best_variation, opportunity_alert, render_source, score_lead_black, created_at
    FROM sparring_turns
    WHERE session_id = ?
    ORDER BY move_no ASC
  `).all(sessionId).map((t) => ({
    ...t,
    opportunity_alert: Boolean(t.opportunity_alert),
    best_variation: JSON.parse(t.best_variation || '[]')
  }));

  const userTurns = turns.filter((t) => t.actor === 'user' && t.eval_tag !== 'analyzing');
  const goodCnt = userTurns.filter((t) => t.eval_tag === 'good' || t.eval_tag === 'brilliant').length;
  const blunderCnt = userTurns.filter((t) => t.eval_tag === 'blunder').length;
  const avgLoss = userTurns.length > 0
    ? Number((userTurns.reduce((a, b) => a + (b.obj_loss || 0), 0) / userTurns.length).toFixed(2))
    : 0;

  const { dragons } = analyzeBoard(boardAfterAi, evalAfterAi.ownership_grid);
  const scoreBill = decomposeScoreLead(boardAfterAi, evalAfterAi.ownership_grid, dragons, komi, evalAfterAi.scoreLead);

  _emitCoachUpdate(sessionId, {
    session_id: sessionId,
    updated_move_no: aiMoveNo,
    turns,
    live_stats: {
      user_moves: userTurns.length,
      good_rate: userTurns.length > 0 ? Math.round((goodCnt / userTurns.length) * 100) : 100,
      blunders: blunderCnt,
      avg_loss: avgLoss
    },
    analysis: {
      scoreLead: evalAfterAi.scoreLead,
      winrate: evalAfterAi.winrate,
      ownership_grid: evalAfterAi.ownership_grid
    },
    dragons,
    score_bill: scoreBill
  });
}

/**
 * Export finished/active sparring game to SGF and run full Module B review archive!
 */
async function saveSparringToReview(db, engine, sessionId) {
  const session = db.prepare('SELECT * FROM sparring_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new Error('对局不存在');
  if (session.saved_game_id) {
    const existing = db.prepare('SELECT review_report FROM games WHERE id = ?').get(session.saved_game_id);
    if (existing) return JSON.parse(existing.review_report);
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(session.user_id) || {
    name: 'Player',
    fox_rank: '12k'
  };
  const moves = JSON.parse(session.moves || '[]');
  const sessStats = (() => {
    try { return JSON.parse(session.stats || '{}'); } catch { return {}; }
  })();
  const startMoveNo = typeof sessStats.start_move_no === 'number' ? sessStats.start_move_no : 0;
  const userPlayedCount = moves.length - startMoveNo;
  if (userPlayedCount < 2 && moves.length < 4) {
    throw new Error('手数过少，请多下几步再生成复盘报告');
  }

  const oppName = `KataGo(${session.opponent_profile})`;
  const oppRank = session.opponent_profile === 'objective' ? '9d' : session.opponent_profile.replace('rank_', '');
  const pb = session.user_color === 'B' ? user.name : oppName;
  const br = session.user_color === 'B' ? user.fox_rank : oppRank;
  const pw = session.user_color === 'W' ? user.name : oppName;
  const wr = session.user_color === 'W' ? user.fox_rank : oppRank;
  const re = session.result || 'Unknown';
  const dt = new Date().toISOString().slice(0, 10);

  const sgfNodes = moves
    .map((m) => `;${m.c}[${m.m === 'PASS' ? '' : coordToSgf(m.m)}]`)
    .join('');
  const sgfText = `(;GM[1]FF[4]SZ[19]RU[Chinese]KM[${session.komi || 7.5}]PB[${pb}]BR[${br}]PW[${pw}]WR[${wr}]RE[${re}]DT[${dt}]${sgfNodes})`;

  const report = await importAndReviewSgf(db, engine, {
    rawSgf: sgfText,
    source: 'katago_sparring',
    userId: session.user_id,
    userColorOverride: session.user_color,
    maxPoints: 5,
    depth: 'fast',
    startMoveNo
  });

  db.prepare('UPDATE sparring_sessions SET saved_game_id = ? WHERE id = ?').run(
    report.game_id,
    sessionId
  );
  return report;
}

/**
 * Assemble complete live board + turns commentary + 4D bill state for UI
 */
async function getSparringSessionState(db, engine, sessionId, { skipLiveEval = false } = {}) {
  const session = db.prepare('SELECT * FROM sparring_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new Error(`对局不存在: ${sessionId}`);

  const moves = JSON.parse(session.moves || '[]');
  const board = GoBoard.fromSetup(null, moves);
  const komi = session.komi || 7.5;

  let evalNow;
  let dragons = [];
  let scoreBill = null;
  if (skipLiveEval) {
    const lastScored = db.prepare(`
      SELECT score_lead_black FROM sparring_turns
      WHERE session_id = ? AND eval_tag != 'analyzing'
      ORDER BY move_no DESC LIMIT 1
    `).get(sessionId);
    const lead = lastScored ? lastScored.score_lead_black : 0;
    evalNow = { scoreLead: lead, winrate: 0.5, ownership_grid: null };
  } else {
    evalNow = await engine.analyze({
      board,
      komi,
      visits: 80,
      profile: 'objective',
      includeOwnership: true
    });
    dragons = analyzeBoard(board, evalNow.ownership_grid).dragons;
    scoreBill = decomposeScoreLead(board, evalNow.ownership_grid, dragons, komi, evalNow.scoreLead);
  }

  const turns = db.prepare(`
    SELECT move_no, actor, color, coord, obj_loss, eval_tag, feature_type, commentary,
           evidence_id, best_move, best_variation, opportunity_alert, render_source, score_lead_black, created_at
    FROM sparring_turns
    WHERE session_id = ?
    ORDER BY move_no ASC
  `).all(sessionId).map((t) => ({
    ...t,
    opportunity_alert: Boolean(t.opportunity_alert),
    best_variation: JSON.parse(t.best_variation || '[]')
  }));

  const userTurns = turns.filter((t) => t.actor === 'user');
  const goodCnt = userTurns.filter((t) => t.eval_tag === 'good' || t.eval_tag === 'brilliant').length;
  const blunderCnt = userTurns.filter((t) => t.eval_tag === 'blunder').length;
  const avgLoss = userTurns.length > 0
    ? Number((userTurns.reduce((a, b) => a + (b.obj_loss || 0), 0) / userTurns.length).toFixed(2))
    : 0;

  const sessStats = (() => {
    try { return JSON.parse(session.stats || '{}'); } catch { return {}; }
  })();

  return {
    session_id: session.id,
    status: session.status,
    result: session.result,
    saved_game_id: session.saved_game_id,
    user_color: session.user_color,
    opponent_profile: session.opponent_profile,
    opponent_label: PROFILE_LABELS[session.opponent_profile] || session.opponent_profile,
    coach_mode: session.coach_mode,
    training_mode: sessStats.training_mode || 'full',
    training_mode_label: sessStats.training_mode_label || TRAINING_MODES.full,
    start_move_no: typeof sessStats.start_move_no === 'number' ? sessStats.start_move_no : 0,
    komi,
    move_no: moves.length,
    to_play: board.toPlay,
    last_move: moves.length > 0 ? moves[moves.length - 1].m : null,
    captures: board.captures,
    stones: board.toInitialStonesObject(),
    moves,
    analysis: {
      scoreLead: evalNow.scoreLead,
      winrate: evalNow.winrate,
      ownership_grid: evalNow.ownership_grid
    },
    dragons,
    score_bill: scoreBill,
    live_stats: {
      user_moves: userTurns.length,
      good_rate: userTurns.length > 0 ? Math.round((goodCnt / userTurns.length) * 100) : 100,
      blunders: blunderCnt,
      avg_loss: avgLoss
    },
    turns
  };
}

/**
 * Return exact historical board state at move K (0..N) for clean variation replay without later moves/blunder stone!
 */
function getSparringBoardAtMove(db, sessionId, targetMoveNo) {
  const session = db.prepare('SELECT * FROM sparring_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new Error(`对局不存在: ${sessionId}`);
  const moves = JSON.parse(session.moves || '[]');
  const clamped = Math.max(0, Math.min(moves.length, Number(targetMoveNo) || 0));
  const prefix = moves.slice(0, clamped);
  const board = GoBoard.fromSetup(null, prefix);
  return {
    session_id: sessionId,
    move_no: clamped,
    to_play: board.toPlay,
    last_move: prefix.length > 0 ? prefix[prefix.length - 1].m : null,
    captures: board.captures,
    stones: board.toInitialStonesObject()
  };
}

module.exports = {
  PROFILE_LABELS,
  TRAINING_MODES,
  generateBalancedStartPosition,
  startSparringSession,
  playSparringMove,
  getSparringHint,
  undoSparringTurn,
  finishSparringSession,
  saveSparringToReview,
  getSparringSessionState,
  getSparringBoardAtMove,
  subscribeCoachUpdates
};
