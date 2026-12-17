const crypto = require('node:crypto');
const { GoBoard } = require('../go/board');
const { parseFoxSgf } = require('../go/sgf');
const { analyzeBoard } = require('../go/analyzer');
const { classifyMoveFeature, decomposeScoreLead } = require('../go/features');
const { identifyJosekiInGame } = require('./joseki');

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

  // Compute objective winrate delta (+/- %) caused by the actual stone played at moveNo
  let playedWinrateDeltaPct = null;
  if (moveNo >= 1 && pos.played_coord && pos.played_coord !== 'PASS') {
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
      const wrBefore = playedColor === 'B' ? prevAnalysis.winrate : 1 - prevAnalysis.winrate;
      const wrAfter = playedColor === 'B' ? analysis.winrate : 1 - analysis.winrate;
      playedWinrateDeltaPct = Number(((wrAfter - wrBefore) * 100).toFixed(1));
    }
  }

  return {
    game_id: gameId,
    move_no: moveNo,
    position_id: pos.id,
    to_play: board.toPlay,
    played_coord: pos.played_coord,
    played_winrate_delta_pct: playedWinrateDeltaPct,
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
  listGames
};
