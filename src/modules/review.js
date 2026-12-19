const crypto = require('node:crypto');
const { GoBoard } = require('../go/board');
const { parseFoxSgf } = require('../go/sgf');
const { analyzeBoard } = require('../go/analyzer');
const { classifyMoveFeature, decomposeScoreLead, assessSpatialCoherence } = require('../go/features');
const { computeVariationTacticalDiff } = require('../go/tactical_diff');
const { callLlmJson } = require('../engine/llm');
const { validateRenderedOutput } = require('./qa/validator');
const { identifyJosekiInGame } = require('./joseki');

// In-memory cache for per-move LLM review commentary: `${gameId}:${moveNo}` -> commentary object
const _reviewMoveLlmCache = new Map();

/**
 * Module B: Dual-Perspective Fox & Sparring Game Review Pipeline
 * - Parses & validates even-game SGF
 * - Stores every ply into `positions` for O(1) random access during Q&A
 * - Computes Objective vs Practical (human_plus2) scoreLead loss
 * - Tags blunders deterministically & caches LogicalGroups
 */
async function importAndReviewSgf(db, engine, {
  rawSgf,
  source = 'fox_sgf',
  userId = 'user_default',
  userColorOverride = null,
  maxPoints = 5,
  depth = 'fast',
  startMoveNo = 0
}) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) || {
    id: userId,
    name: 'Player',
    fox_rank: '12k',
    human_profile: 'rank_16k'
  };

  const parsed = parseFoxSgf(rawSgf, user.name);
  const userColor = userColorOverride || parsed.userColor || 'B';
  const gameId = 'fox_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '_' + crypto.randomUUID().slice(0, 6);
  const now = new Date().toISOString();
  const visitsObj = depth === 'deep' ? 300 : 100;

  // Replay all moves and persist positions
  const board = new GoBoard();
  const insertPos = db.prepare(`
    INSERT INTO positions (id, game_id, move_no, board_hash, sgf_moves, played_coord, to_play)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const snapshots = []; // { moveNo, boardBefore, boardAfter, moveObj, posIdBefore }
  const prefixMoves = [];

  // Move 0 root position
  insertPos.run(`${gameId}_m0`, gameId, 0, board.boardHash(), '[]', null, 'B');

  for (const m of parsed.moves) {
    const boardBefore = board.clone();
    const posIdBefore = `${gameId}_m${m.moveNo - 1}`;
    if (!board.isLegal(m.color, m.coord)) {
      // Skip corrupted illegal move if any
      continue;
    }
    board.play(m.color, m.coord);
    prefixMoves.push({ c: m.color, m: m.coord });

    const posIdAfter = `${gameId}_m${m.moveNo}`;
    insertPos.run(
      posIdAfter,
      gameId,
      m.moveNo,
      board.boardHash(),
      JSON.stringify(prefixMoves),
      m.coord,
      board.toPlay
    );

    snapshots.push({
      moveNo: m.moveNo,
      color: m.color,
      coord: m.coord,
      timeLeft: m.timeLeft,
      posIdBefore,
      posIdAfter,
      boardBefore,
      boardAfter: board.clone()
    });
  }

  // Evaluate positions starting from effectiveStartMove (move before user's 1st move in middlegame/endgame training!)
  const effectiveStartMove = Math.max(0, Math.min(snapshots.length, Number(startMoveNo) || 0));
  const scoreCurve = [];
  const evalCacheByMove = new Map();

  if (effectiveStartMove === 0) {
    const rootEval = await engine.analyze({
      board: new GoBoard(),
      komi: parsed.komi,
      visits: 40,
      profile: 'objective',
      includeOwnership: true,
      positionId: `${gameId}_m0`
    });
    evalCacheByMove.set(0, rootEval);
    scoreCurve.push({ move: 0, scoreLeadBlack: rootEval.scoreLead, winrateBlack: rootEval.winrate });
  } else {
    const startSnap = snapshots[effectiveStartMove - 1];
    const startEval = await engine.analyze({
      board: startSnap.boardAfter,
      komi: parsed.komi,
      visits: visitsObj,
      profile: 'objective',
      includeOwnership: true,
      positionId: startSnap.posIdAfter
    });
    evalCacheByMove.set(effectiveStartMove, startEval);
    scoreCurve.push({
      move: effectiveStartMove,
      color: startSnap.color,
      coord: startSnap.coord,
      scoreLeadBlack: startEval.scoreLead,
      winrateBlack: startEval.winrate
    });
  }

  for (const snap of snapshots) {
    if (snap.moveNo <= effectiveStartMove) continue;
    const ev = await engine.analyze({
      board: snap.boardAfter,
      komi: parsed.komi,
      visits: visitsObj,
      profile: 'objective',
      includeOwnership: true,
      positionId: snap.posIdAfter
    });
    evalCacheByMove.set(snap.moveNo, ev);
    scoreCurve.push({
      move: snap.moveNo,
      color: snap.color,
      coord: snap.coord,
      scoreLeadBlack: ev.scoreLead,
      winrateBlack: ev.winrate
    });
  }

  // Compute user losses, dual-perspective recommendations, and deterministic feature tags
  const candidateBlunders = [];
  let userMoveCount = 0;
  let totalUserLoss = 0;
  let bigBlundersCount = 0;
  let prevUserTime = null;
  const timeFlags = [];

  for (const snap of snapshots) {
    if (snap.moveNo <= effectiveStartMove) continue;
    if (snap.color === userColor) {
      userMoveCount++;
      const evalBefore = evalCacheByMove.get(snap.moveNo - 1);
      const evalAfter = evalCacheByMove.get(snap.moveNo);

      const bestScoreBlack = evalBefore.scoreLead;
      const playedScoreBlack = evalAfter.scoreLead;
      const objLoss = Math.max(
        0,
        userColor === 'B' ? bestScoreBlack - playedScoreBlack : playedScoreBlack - bestScoreBlack
      );

      totalUserLoss += objLoss;
      if (objLoss >= 6.0) bigBlundersCount++;

      // Optional time flag ONLY when real BL/WL exists (never guessed!)
      if (parsed.hasTimeData && snap.timeLeft !== null) {
        if (prevUserTime !== null) {
          const spentSec = Math.max(0, prevUserTime - snap.timeLeft);
          if (spentSec > 0 && spentSec < 3.0 && objLoss >= 10.0) {
            timeFlags.push({
              move: snap.moveNo,
              coord: snap.coord,
              seconds: Number(spentSec.toFixed(1)),
              loss: Number(objLoss.toFixed(1))
            });
          }
        }
        prevUserTime = snap.timeLeft;
      }

      if (objLoss >= 2.5) {
        candidateBlunders.push({ snap, evalBefore, evalAfter, objLoss });
      }
    }
  }

  // Sort by objective mu loss descending and enrich top blunders with humanSL practical view + feature tags
  candidateBlunders.sort((a, b) => b.objLoss - a.objLoss);
  const topCandidates = candidateBlunders.slice(0, Math.max(maxPoints, 6));

  const points = [];
  const issueCounter = new Map();

  const insertEvidence = db.prepare(
    'INSERT INTO evidence (id, qa_id, kind, payload, created_at) VALUES (?, NULL, ?, ?, ?)'
  );
  const insertDragonCache = db.prepare(`
    INSERT OR REPLACE INTO dragons_cache
    (position_id, dragon_id, color, chains, stones, stones_count, min_liberties, ownership, status, bbox)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const item of topCandidates) {
    const { snap, evalBefore, evalAfter, objLoss } = item;

    // Query human_plus2 on boardBefore (for accessible recommendation) and boardAfter (for opponent's practical punish)
    const [humanBefore, humanAfter] = await Promise.all([
      engine.analyze({
        board: snap.boardBefore,
        komi: parsed.komi,
        visits: 60,
        profile: 'human_plus2',
        userBaseProfile: user.human_profile,
        includeOwnership: false,
        positionId: snap.posIdBefore
      }),
      engine.analyze({
        board: snap.boardAfter,
        komi: parsed.komi,
        visits: 60,
        profile: 'human_plus2',
        userBaseProfile: user.human_profile,
        includeOwnership: false,
        positionId: snap.posIdAfter
      })
    ]);

    const aiBestInfo = (evalBefore.moveInfos && evalBefore.moveInfos[0]) || { move: 'PASS', pv: [] };
    const punishInfo = (evalAfter.moveInfos && evalAfter.moveInfos[0]) || { move: 'PASS', pv: [] };

    // Extend best variation PV to 10-12 plies for top blunders
    let extendedBestLine = (aiBestInfo.pv || [aiBestInfo.move]).slice(0, 12);
    if (extendedBestLine.length < 10 && aiBestInfo.move !== 'PASS') {
      extendedBestLine = await engine.extendPv(snap.boardBefore, extendedBestLine, {
        komi: parsed.komi,
        targetLen: 11,
        stepVisits: 80
      });
    }

    // Objective winrate drop from user's perspective (KataGo highest-strength main model)
    const wrBeforeUser = userColor === 'B' ? evalBefore.winrate : 1 - evalBefore.winrate;
    const wrAfterUser = userColor === 'B' ? evalAfter.winrate : 1 - evalAfter.winrate;
    const winrateDropPct = Number(Math.max(0, (wrBeforeUser - wrAfterUser) * 100).toFixed(1));

    // Practical expected loss under human_plus2 opponent
    let pracExpectedBlack = evalAfter.scoreLead;
    const hAfterTop = (humanAfter.moveInfos || []).slice(0, 3);
    if (hAfterTop.length > 0) {
      let wSum = 0;
      let acc = 0;
      for (const hm of hAfterTop) {
        const w = Math.max(0.05, hm.prior || 0.2);
        wSum += w;
        acc += w * hm.scoreLead;
      }
      pracExpectedBlack = acc / wSum;
    }
    const pracLoss = Number(
      Math.max(0, userColor === 'B' ? evalBefore.scoreLead - pracExpectedBlack : pracExpectedBlack - evalBefore.scoreLead).toFixed(1)
    );

    // Find accessible "human good move" (highest human_plus2 prior within 1.5 mu of AI best)
    const humanTopBefore = humanBefore.moveInfos || [];
    const aiBestHumanEntry = humanTopBefore.find((m) => m.move === aiBestInfo.move);
    const aiBestHumanProb = aiBestHumanEntry ? aiBestHumanEntry.prior : 0.01;
    const isAiOnlyTesuji = aiBestHumanProb < 0.015;

    let humanRecommend = aiBestInfo.move;
    for (const hm of humanTopBefore) {
      const objEntry = (evalBefore.moveInfos || []).find((om) => om.move === hm.move);
      if (objEntry && Math.abs(evalBefore.scoreLead - objEntry.scoreLead) <= 1.5) {
        humanRecommend = hm.move;
        break;
      }
    }

    // Dragon clustering before & after move
    const { dragons: dragonsBefore } = analyzeBoard(snap.boardBefore, evalBefore.ownership_grid);
    const { dragons: dragonsAfter } = analyzeBoard(snap.boardAfter, evalAfter.ownership_grid);

    for (const d of dragonsBefore) {
      insertDragonCache.run(
        snap.posIdBefore, d.dragon_id, d.color, JSON.stringify(d.chains),
        JSON.stringify(d.stones), d.stones_count, d.min_liberties, d.ownership,
        d.status, JSON.stringify(d.bbox)
      );
    }

    const feature = classifyMoveFeature({
      moveNo: snap.moveNo,
      playerColor: userColor,
      playedCoord: snap.coord,
      objLoss,
      bestMove: aiBestInfo.move,
      topCandidates: evalBefore.moveInfos || [],
      punishLine: punishInfo.pv || [],
      boardBefore: snap.boardBefore,
      dragonsBefore,
      dragonsAfter
    }) || {
      type: '大场缓手',
      dragon_id: null,
      bbox: [4, 4, 14, 14],
      plain: `此处落子效率不及 ${aiBestInfo.move}，亏损 ${objLoss.toFixed(1)} 目。`
    };

    issueCounter.set(feature.type, (issueCounter.get(feature.type) || 0) + 1);

    const evidenceId = 'ev_rev_' + crypto.randomUUID().slice(0, 8);
    const evPayload = {
      move: snap.moveNo,
      played: snap.coord,
      ai_best: aiBestInfo.move,
      human_recommend: humanRecommend,
      is_ai_only_tesuji: isAiOnlyTesuji,
      score_before_black: evalBefore.scoreLead,
      score_after_black: evalAfter.scoreLead,
      obj_loss: Number(objLoss.toFixed(1)),
      prac_loss: pracLoss,
      profile_used: humanBefore.profile_used,
      best_pv: aiBestInfo.pv || [aiBestInfo.move],
      punish_line: punishInfo.pv || []
    };
    insertEvidence.run(evidenceId, 'review_blunder', JSON.stringify(evPayload), now);

    if (points.length < maxPoints) {
      const dualNote = pracLoss + 2.5 < objLoss
        ? `（理论亏 ${objLoss.toFixed(1)} 目，同段位实战约亏 ${pracLoss.toFixed(1)} 目——当前段位对手未必抓得住，但升上高段必遭严惩）`
        : `（理论亏 ${objLoss.toFixed(1)} 目，实战期望亏 ${pracLoss.toFixed(1)} 目——同段位对手也很容易直接惩罚）`;

      points.push({
        move: snap.moveNo,
        coord: snap.coord,
        type: feature.type,
        loss: Number(objLoss.toFixed(1)),
        obj_loss: Number(objLoss.toFixed(1)),
        prac_loss: pracLoss,
        winrate_before_pct: Number((wrBeforeUser * 100).toFixed(1)),
        winrate_after_pct: Number((wrAfterUser * 100).toFixed(1)),
        winrate_drop_pct: winrateDropPct,
        ai_best: aiBestInfo.move,
        human_recommend: humanRecommend,
        is_ai_only_tesuji: isAiOnlyTesuji,
        evidence_id: evidenceId,
        plain: feature.plain + dualNote,
        best_line: extendedBestLine,
        punish_line: punishInfo.pv || []
      });
    }
  }

  let topIssue = '无明显漏洞';
  let maxCnt = 0;
  for (const [k, cnt] of issueCounter.entries()) {
    if (cnt > maxCnt) {
      maxCnt = cnt;
      topIssue = k;
    }
  }

  const josekiHits = identifyJosekiInGame(db, parsed.moves);

  const report = {
    game_id: gameId,
    result: parsed.result,
    user_color: userColor,
    black_name: parsed.blackName,
    white_name: parsed.whiteName,
    black_rank: parsed.blackRank,
    white_rank: parsed.whiteRank,
    komi: parsed.komi,
    start_move_no: effectiveStartMove,
    total_moves: snapshots.length,
    played_at: parsed.playedAt,
    time_diagnostics: {
      available: parsed.hasTimeData,
      level: parsed.timeLevel,
      note: parsed.hasTimeData
        ? '已解析逐手 BL/WL 耗时数据'
        : '本局无逐手 BL/WL 用时数据（野狐标准导出格式固有），不作估算',
      flags: timeFlags
    },
    summary: {
      big_blunders: bigBlundersCount,
      avg_loss: userMoveCount > 0 ? Number((totalUserLoss / userMoveCount).toFixed(2)) : 0,
      top_issue: topIssue,
      joseki_hits_count: josekiHits.length
    },
    points,
    joseki_hits: josekiHits,
    score_curve: scoreCurve,
    parser_meta: parsed.meta
  };

  db.prepare(`
    INSERT INTO games
    (id, user_id, source, sgf_path, raw_sgf, result, user_color, black_name, white_name,
     black_rank, white_rank, komi, handicap, has_time_data, total_moves, played_at,
     parsed_meta, review_report, created_at)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
  `).run(
    gameId,
    userId,
    source,
    typeof rawSgf === 'string' ? rawSgf : rawSgf.toString('utf8'),
    parsed.result,
    userColor,
    parsed.blackName,
    parsed.whiteName,
    parsed.blackRank,
    parsed.whiteRank,
    parsed.komi,
    parsed.hasTimeData ? 1 : 0,
    snapshots.length,
    parsed.playedAt,
    JSON.stringify(parsed.meta),
    JSON.stringify(report),
    now
  );

  return report;
}

/**
 * Reconstruct exact GoBoard, engine evaluation, dragons & 4D score bill at any move of a saved game.
 */
async function getGamePositionDetail(db, engine, gameId, moveNo = 0) {
  const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
  if (!game) throw new Error(`对局不存在: ${gameId}`);

  const pos = db.prepare(
    'SELECT * FROM positions WHERE game_id = ? AND move_no = ?'
  ).get(gameId, moveNo);
  if (!pos) throw new Error(`未找到手数 ${moveNo}`);

  const moves = JSON.parse(pos.sgf_moves || '[]');
  const board = GoBoard.fromSetup(null, moves, pos.to_play);
  const analysis = await engine.analyze({
    board,
    komi: game.komi,
    visits: 100,
    profile: 'objective',
    includeOwnership: true,
    positionId: pos.id
  });

  const { chains, dragons } = analyzeBoard(board, analysis.ownership_grid);
  const bill = decomposeScoreLead(board, analysis.ownership_grid, dragons, game.komi, analysis.scoreLead);

  // Compute objective winrate delta (+/- %) & instant per-move commentary at moveNo
  let playedWinrateDeltaPct = null;
  let moveCommentary = {
    move_no: moveNo,
    color: null,
    is_user_move: false,
    coord: null,
    eval_tag: 'opening',
    winrate_delta_pct: null,
    obj_loss: 0,
    ai_best: analysis.moveInfos && analysis.moveInfos[0] ? analysis.moveInfos[0].move : null,
    human_recommend: analysis.moveInfos && analysis.moveInfos[0] ? analysis.moveInfos[0].move : null,
    best_line: analysis.moveInfos && analysis.moveInfos[0] ? (analysis.moveInfos[0].pv || [analysis.moveInfos[0].move]).slice(0, 10) : [],
    punish_line: [],
    feature_type: null,
    commentary: '当前为起始盘面。点击上方胜率曲线任意位置，即可同步查看该手的胜率波动与教练点评。',
    source: 'rule_engine'
  };

  if (moveNo >= 1) {
    const posPrev = db.prepare(
      'SELECT * FROM positions WHERE game_id = ? AND move_no = ?'
    ).get(gameId, moveNo - 1);
    if (posPrev) {
      const prevMoves = JSON.parse(posPrev.sgf_moves || '[]');
      const prevBoard = GoBoard.fromSetup(null, prevMoves, posPrev.to_play);
      const prevAnalysis = await engine.analyze({
        board: prevBoard,
        komi: game.komi,
        visits: 100,
        profile: 'objective',
        includeOwnership: false,
        positionId: posPrev.id
      });
      const playedColor = posPrev.to_play; // Color that actually played moveNo
      const playedCoord = pos.played_coord || 'PASS';
      const wrBefore = playedColor === 'B' ? prevAnalysis.winrate : 1 - prevAnalysis.winrate;
      const wrAfter = playedColor === 'B' ? analysis.winrate : 1 - analysis.winrate;
      playedWinrateDeltaPct = Number(((wrAfter - wrBefore) * 100).toFixed(1));

      const rawLoss = playedColor === 'B'
        ? prevAnalysis.scoreLead - analysis.scoreLead
        : analysis.scoreLead - prevAnalysis.scoreLead;
      const objLoss = Number(Math.max(0, rawLoss).toFixed(1));

      const bestInfoBefore = (prevAnalysis.moveInfos && prevAnalysis.moveInfos[0]) || { move: playedCoord, pv: [playedCoord] };
      const bestMove = bestInfoBefore.move || playedCoord;
      const punishInfoAfter = (analysis.moveInfos && analysis.moveInfos[0]) || { move: null, pv: [] };
      const punishLine = (punishInfoAfter.pv || []).slice(0, 6);

      // Check if this move is already in the precomputed blunder report
      let matchedPoint = null;
      if (game.review_report) {
        try {
          const rep = JSON.parse(game.review_report);
          if (rep && Array.isArray(rep.points)) {
            matchedPoint = rep.points.find((p) => p.move === moveNo) || null;
          }
        } catch {
          matchedPoint = null;
        }
      }

      const bestLine = (matchedPoint && Array.isArray(matchedPoint.best_line) && matchedPoint.best_line.length > 0)
        ? matchedPoint.best_line.slice(0, 12)
        : (bestInfoBefore.pv || [bestMove]).slice(0, 10);

      let evalTag = 'good';
      if (playedCoord === 'PASS') {
        evalTag = objLoss >= 2.5 ? 'blunder' : 'good';
      } else if (playedCoord === bestMove || objLoss <= 1.2) {
        evalTag = 'good';
      } else if (objLoss < 3.0) {
        evalTag = 'inaccuracy';
      } else {
        evalTag = 'blunder';
      }

      const sideZh = playedColor === 'B' ? '黑' : '白';
      const roleZh = playedColor === game.user_color ? '（你方）' : '（对手）';
      const wrDeltaStr = playedWinrateDeltaPct >= 0 ? `+${playedWinrateDeltaPct}%` : `${playedWinrateDeltaPct}%`;
      let featureType = matchedPoint ? matchedPoint.type : null;
      let commentaryText = '';

      if (matchedPoint && matchedPoint.plain) {
        commentaryText = `${sideZh}${roleZh}第 ${moveNo} 手 ${playedCoord}（胜率 ${wrDeltaStr}，客观亏 ${objLoss} 目）：${matchedPoint.plain} 建议改走 ${matchedPoint.human_recommend || bestMove}（引擎首推 ${bestMove}）。`;
      } else if (evalTag === 'good') {
        if (playedCoord === bestMove) {
          commentaryText = `${sideZh}${roleZh}第 ${moveNo} 手 ${playedCoord} 与引擎第一选点完全一致（胜率 ${wrDeltaStr}），方向与效率俱佳，稳健扎实。`;
        } else {
          commentaryText = `${sideZh}${roleZh}第 ${moveNo} 手 ${playedCoord} 是一步好棋（胜率 ${wrDeltaStr}，距引擎首选 ${bestMove} 仅差 ${objLoss} 目），整体步调合理。`;
        }
      } else {
        const coherence = playedCoord !== bestMove && bestMove !== 'PASS'
          ? assessSpatialCoherence(bestMove, playedCoord, null, punishLine)
          : null;
        let feature = null;
        if (objLoss >= 2.5 && playedCoord !== 'PASS') {
          feature = classifyMoveFeature({
            moveNo,
            playerColor: playedColor,
            playedCoord,
            objLoss,
            bestMove,
            topCandidates: prevAnalysis.moveInfos || [],
            punishLine,
            boardBefore: prevBoard,
            dragonsBefore: dragons,
            dragonsAfter: dragons
          });
          featureType = feature ? feature.type : null;
        }
        if (coherence && coherence.relation === 'global_priority') {
          commentaryText = `${sideZh}${roleZh}第 ${moveNo} 手 ${playedCoord} ${evalTag === 'blunder' ? '方向有误' : '略显缓慢'}（胜率 ${wrDeltaStr}，亏 ${objLoss} 目）：此处不必拘泥局部，全局更大的急所在 ${bestMove} 方向${punishLine[0] ? `；实战之后对方可在 ${punishLine[0]} 抢占先机` : ''}。`;
        } else if (feature && feature.plain) {
          commentaryText = `${sideZh}${roleZh}第 ${moveNo} 手 ${playedCoord}（胜率 ${wrDeltaStr}，亏 ${objLoss} 目）：${feature.plain} 局部优先考虑 ${bestMove}。`;
        } else {
          commentaryText = `${sideZh}${roleZh}第 ${moveNo} 手 ${playedCoord} ${evalTag === 'blunder' ? '出现明显亏损' : '稍有亏损'}（胜率 ${wrDeltaStr}，亏 ${objLoss} 目）：局部效率不如 ${bestMove}${punishLine[0] ? `，实战后对方可借 ${punishLine[0]} 反击或抢先` : ''}。`;
        }
      }

      // If LLM commentary was previously cached for this (gameId, moveNo), reuse it immediately!
      const cacheKey = `${gameId}:${moveNo}`;
      const cachedLlm = _reviewMoveLlmCache.get(cacheKey);

      moveCommentary = {
        move_no: moveNo,
        color: playedColor,
        is_user_move: playedColor === game.user_color,
        coord: playedCoord,
        eval_tag: evalTag,
        winrate_delta_pct: playedWinrateDeltaPct,
        obj_loss: objLoss,
        ai_best: bestMove,
        human_recommend: matchedPoint ? (matchedPoint.human_recommend || bestMove) : bestMove,
        best_line: cachedLlm && cachedLlm.best_line ? cachedLlm.best_line : bestLine,
        punish_line: punishLine,
        feature_type: featureType,
        commentary: cachedLlm ? cachedLlm.commentary : commentaryText,
        source: cachedLlm ? cachedLlm.source : 'rule_engine'
      };
    }
  }

  return {
    game_id: gameId,
    move_no: moveNo,
    position_id: pos.id,
    to_play: board.toPlay,
    played_coord: pos.played_coord,
    played_winrate_delta_pct: playedWinrateDeltaPct,
    move_commentary: moveCommentary,
    komi: game.komi,
    user_color: game.user_color,
    captures: board.captures,
    stones: board.toInitialStonesObject(),
    moves,
    analysis: {
      scoreLead: analysis.scoreLead,
      winrate: analysis.winrate,
      ownership_grid: analysis.ownership_grid,
      moveInfos: analysis.moveInfos
    },
    dragons,
    chains_count: chains.length,
    score_bill: bill
  };
}

function _stripInternalDragonIds(text) {
  if (!text) return '';
  return String(text)
    .replace(/\bD_B_\d+\b/g, '该块黑棋')
    .replace(/\bD_W_\d+\b/g, '该块白棋');
}

/**
 * On-demand / async LLM deep commentary for a specific move in Review tab.
 * Uses 9-dim tactical diff + spatial coherence guard + hallucination validator,
 * cached per (gameId, moveNo).
 */
async function generateReviewMoveLlmCommentary(db, engine, gameId, moveNo, llmConfig = null) {
  const cacheKey = `${gameId}:${moveNo}`;
  if (_reviewMoveLlmCache.has(cacheKey)) {
    return _reviewMoveLlmCache.get(cacheKey);
  }

  const detail = await getGamePositionDetail(db, engine, gameId, moveNo);
  const mc = detail.move_commentary;
  if (!mc || moveNo < 1 || !llmConfig || !llmConfig.apiKey) {
    return mc;
  }

  const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(game.user_id || 'user_default') || {
    fox_rank: '12k',
    human_profile: 'rank_16k'
  };
  const posPrev = db.prepare(
    'SELECT * FROM positions WHERE game_id = ? AND move_no = ?'
  ).get(gameId, moveNo - 1);
  if (!posPrev) return mc;

  const prevMoves = JSON.parse(posPrev.sgf_moves || '[]');
  const prevBoard = GoBoard.fromSetup(null, prevMoves, posPrev.to_play);

  let extendedBestLine = (mc.best_line || []).slice(0, 12);
  if (extendedBestLine.length < 8 && mc.ai_best && mc.ai_best !== 'PASS') {
    try {
      extendedBestLine = await engine.extendPv(prevBoard, extendedBestLine, {
        komi: game.komi,
        targetLen: 10,
        stepVisits: 80
      });
    } catch {
      // Keep original PV
    }
  }

  const coherence = mc.coord !== mc.ai_best && mc.ai_best && mc.ai_best !== 'PASS'
    ? assessSpatialCoherence(mc.ai_best, mc.coord, null, mc.punish_line || [])
    : null;

  let tacticalDiff = null;
  if (mc.coord !== 'PASS' && mc.ai_best && mc.ai_best !== 'PASS' && mc.coord !== mc.ai_best && mc.obj_loss >= 1.5) {
    try {
      tacticalDiff = await computeVariationTacticalDiff(engine, {
        board: prevBoard,
        komi: game.komi,
        perspectiveColor: mc.color,
        userBaseProfile: user.human_profile,
        var1Moves: extendedBestLine,
        var2Moves: [mc.coord, ...(mc.punish_line || []).slice(0, 5)],
        var1Role: `引擎正着 ${mc.ai_best}`,
        var2Role: `实战落子 ${mc.coord}`,
        probeCoord: mc.coord,
        includeEndgame: moveNo >= 110
      });
    } catch {
      tacticalDiff = null;
    }
  }

  const sideZh = mc.color === 'B' ? '黑' : '白';
  const roleZh = mc.is_user_move ? '使用者执' + sideZh : '对手执' + sideZh;
  const facts = {
    move_no: moveNo,
    mover: roleZh,
    played_coord: mc.coord,
    eval_tag: mc.eval_tag,
    winrate_delta_pct: mc.winrate_delta_pct,
    obj_loss: mc.obj_loss,
    ai_best: mc.ai_best,
    best_line: extendedBestLine.slice(0, 8),
    punish_line: (mc.punish_line || []).slice(0, 6),
    feature_type: mc.feature_type,
    spatial_coherence_rule: coherence ? coherence.rule_zh : '与引擎首选一致或极近',
    tactical_diff_summary: tacticalDiff ? tacticalDiff.prompt_summary_zh : null,
    user_rank: user.fox_rank || '12k'
  };

  const systemPrompt = [
    '你是一位资深围棋复盘教练。请严格根据引擎提供的结构化事实，对当前这一手棋给出简洁、切中要害的中文点评。',
    '铁律：',
    '1. 严禁编造事实中未出现的坐标或目数/胜率数字；严禁输出任何内部编号（如 D_B_1、D_W_3），一律用人类自然语言（如“左上黑棋”“下方白大龙”）。',
    '2. 必须遵守 spatial_coherence_rule：若引擎正着与实战不在同一局部，严禁说走正着是为了补实战断点，必须说明是脱先抢占全局更大急所。',
    '3. 控制在 2～4 句话（约 80～160 字），直接讲清【得失结论 + 棋理原因 + 正着方向/后续要点】。',
    '返回 JSON 格式：{"commentary": "..."}'
  ].join('\n');

  try {
    const parsed = await callLlmJson(llmConfig, {
      systemPrompt,
      userPrompt: JSON.stringify(facts, null, 2),
      temperature: 0.25,
      maxTokens: 320
    });
    const rawText = parsed && typeof parsed.commentary === 'string' ? parsed.commentary.trim() : '';
    if (rawText) {
      const cleaned = _stripInternalDragonIds(rawText);
      const allowedCoords = new Set(
        [mc.coord, mc.ai_best, ...extendedBestLine, ...(mc.punish_line || [])].filter(Boolean)
      );
      const check = validateRenderedOutput(cleaned, {
        allowedCoords: Array.from(allowedCoords),
        requireEvidenceIds: false
      });
      if (check.ok) {
        const enriched = {
          ...mc,
          best_line: extendedBestLine,
          commentary: cleaned,
          source: 'llm_coach'
        };
        _reviewMoveLlmCache.set(cacheKey, enriched);
        return enriched;
      }
    }
  } catch {
    // Graceful fallback to deterministic rule_engine commentary
  }

  return {
    ...mc,
    best_line: extendedBestLine
  };
}

function listGames(db, userId = 'user_default', limit = 20) {
  const rows = db.prepare(`
    SELECT id, result, user_color, black_name, white_name, black_rank, white_rank,
           komi, total_moves, played_at, review_report, created_at
    FROM games
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(userId, limit);

  return rows.map((r) => {
    const rep = r.review_report ? JSON.parse(r.review_report) : null;
    return {
      id: r.id,
      result: r.result,
      user_color: r.user_color,
      black_name: r.black_name,
      white_name: r.white_name,
      black_rank: r.black_rank,
      white_rank: r.white_rank,
      komi: r.komi,
      total_moves: r.total_moves,
      played_at: r.played_at,
      created_at: r.created_at,
      summary: rep ? rep.summary : null
    };
  });
}

module.exports = {
  importAndReviewSgf,
  getGamePositionDetail,
  generateReviewMoveLlmCommentary,
  listGames
};
