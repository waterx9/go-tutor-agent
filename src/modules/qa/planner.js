const crypto = require('node:crypto');
const { isValidCoord, coordToXY, oppositeColor } = require('../../go/board');
const { analyzeBoard, findDragonAtPoint, getRegionStats } = require('../../go/analyzer');
const { decomposeScoreLead } = require('../../go/features');
const { computeVariationTacticalDiff, classifyGlobalStrategy, manhattan } = require('../../go/tactical_diff');
const { buildSemanticDragonCatalog } = require('./reducer');
const thresholds = require('../../../config/thresholds.json');

function _formatHumanDragonName(dragon, catalogEntry = null) {
  if (!dragon) return '该棋块';
  const colorZh = dragon.color === 'B' ? '黑棋' : '白棋';
  const cnt = dragon.stones_count || (dragon.stones ? dragon.stones.length : 0);
  if (catalogEntry) {
    const loc = catalogEntry.position_role && catalogEntry.position_role !== catalogEntry.zone
      ? `${catalogEntry.zone}${catalogEntry.position_role}`
      : catalogEntry.zone;
    return `${loc}${cnt}子${colorZh}`;
  }
  return `${cnt}子${colorZh}`;
}

/**
 * Pick a guaranteed distinct alternative move (never identical to `primaryMove`).
 */
function _pickDistinctAltMove(board, baseAnalysis, primaryMove, preferredAlt) {
  const toPlay = board.toPlay;
  if (
    preferredAlt &&
    preferredAlt !== 'PASS' &&
    preferredAlt !== primaryMove &&
    board.isLegal(toPlay, preferredAlt)
  ) {
    return preferredAlt;
  }
  const infos = (baseAnalysis && baseAnalysis.moveInfos) || [];
  for (const m of infos) {
    if (m.move && m.move !== 'PASS' && m.move !== primaryMove && board.isLegal(toPlay, m.move)) {
      return m.move;
    }
  }
  return null;
}

/**
 * Find a local contact/cut/probe candidate adjacent (Manhattan <= 2) to an opponent stone,
 * distinct from `primaryMove`.
 */
function _findLocalProbeCandidate(board, baseAnalysis, primaryMove) {
  const toPlay = board.toPlay;
  const opp = oppositeColor(toPlay);
  const infos = (baseAnalysis && baseAnalysis.moveInfos) || [];

  for (const m of infos) {
    if (!m.move || m.move === 'PASS' || m.move === primaryMove) continue;
    if (!board.isLegal(toPlay, m.move)) continue;
    const xy = coordToXY(m.move);
    if (!xy || xy.pass) continue;

    // Check if within Manhattan distance <= 2 of an opponent stone
    let nearOpp = false;
    for (let dx = -2; dx <= 2 && !nearOpp; dx++) {
      for (let dy = -2; dy <= 2 && !nearOpp; dy++) {
        if (Math.abs(dx) + Math.abs(dy) > 2 || (dx === 0 && dy === 0)) continue;
        const nx = xy.x + dx;
        const ny = xy.y + dy;
        if (nx >= 0 && nx < 19 && ny >= 0 && ny < 19 && board.get(nx, ny) === opp) {
          nearOpp = true;
        }
      }
    }
    if (nearOpp) return m.move;
  }
  return null;
}

/**
 * Extract ordered trial sequence (1-3 moves) from anchors.
 */
function _extractTrialSequence(anchors = []) {
  const seqAnchor = anchors.find((a) => a.kind === 'trial_sequence' && Array.isArray(a.moves) && a.moves.length > 0);
  if (seqAnchor) return seqAnchor.moves.map((m) => String(m).toUpperCase());

  const trialMoves = anchors
    .filter((a) => a.kind === 'trial_move' && a.coord)
    .map((a) => String(a.coord).toUpperCase());
  return trialMoves.slice(0, 3);
}

/**
 * Stage 2 & Stage 3: Tool Planner, Parallel Evidence Gatherer & Deterministic Verdict Table
 * (Architecture v1.1 §4.2 & §4.3 — Verdict NEVER goes through LLM!)
 */
async function gatherEvidenceAndAdjudicate(db, engine, {
  qaId,
  board,
  komi = 7.5,
  userColor = 'B',
  userBaseProfile = 'rank_16k',
  proposition,
  visits = 120
}) {
  const byId = new Map();
  const allowedCoords = new Set();
  const toolCalls = [];
  const now = new Date().toISOString();

  function registerCoords(list) {
    for (const c of list || []) {
      if (typeof c === 'string' && isValidCoord(c) && c.toUpperCase() !== 'PASS') {
        allowedCoords.add(c.toUpperCase());
      }
    }
  }

  function addEvidence(kind, data) {
    const id = `ev_${String(byId.size + 1).padStart(3, '0')}`;
    const dbId = `${qaId || 'qa'}_${id}_${crypto.randomUUID().slice(0, 6)}`;
    if (db) {
      db.prepare(
        'INSERT INTO evidence (id, qa_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(dbId, qaId || null, kind, JSON.stringify({ slot_id: id, ...data }), now);
    }
    byId.set(id, { id, db_id: dbId, kind, data });
    return id;
  }

  // Handle out-of-scope immediately without hallucinating
  if (proposition.claim_type === 'out_of_scope') {
    return {
      verdict: 'unknown',
      misconception_tag: null,
      toolCalls: [],
      evidenceBundle: { byId, allowedCoords, list: [] }
    };
  }

  // Always analyze current board state once for consistent ownership & candidate moves
  toolCalls.push({ tool: 'engine.analyze', args: { visits, profile: 'objective' } });
  const baseAnalysis = await engine.analyze({
    board,
    komi,
    visits,
    profile: 'objective',
    userBaseProfile,
    includeOwnership: true
  });

  const bestInfo = (baseAnalysis.moveInfos && baseAnalysis.moveInfos[0]) || { move: 'PASS', pv: [] };
  registerCoords([bestInfo.move, ...(bestInfo.pv || [])]);
  for (const a of proposition.anchors || []) {
    if (a.coord) registerCoords([a.coord]);
    if (a.point) registerCoords([a.point]);
    if (a.points) registerCoords(a.points);
    if (Array.isArray(a.moves)) registerCoords(a.moves);
  }

  const { dragons } = analyzeBoard(board, baseAnalysis.ownership_grid);
  const dragonCatalog = buildSemanticDragonCatalog(dragons, { bestCoord: bestInfo.move });
  const catalogById = new Map(dragonCatalog.map((c) => [c.dragon_id, c]));
  const vCfg = thresholds.verdict;

  // Perspective metadata: default to user's side unless user explicitly asked about opponent/specific color
  const perspectiveColor = proposition.perspective_color || userColor;
  const userSideZh = userColor === 'B' ? '黑方' : '白方';
  const perspectiveSideZh = perspectiveColor === 'B' ? '黑方' : '白方';
  const boardToPlayZh = board.toPlay === 'B' ? '黑方' : '白方';
  const isPerspectiveTurn = board.toPlay === perspectiveColor;
  let pvMoves = (bestInfo.pv || [bestInfo.move]).slice(0, 12);
  if (pvMoves.length < 10 && bestInfo.move !== 'PASS') {
    pvMoves = await engine.extendPv(board, pvMoves, { komi, targetLen: 11, stepVisits: 70 });
    registerCoords(pvMoves);
  }
  const perspectiveNextMove = isPerspectiveTurn ? bestInfo.move : (pvMoves[1] || bestInfo.move);

  const perspective = {
    user_color: userColor,
    user_side_zh: userSideZh,
    perspective_color: perspectiveColor,
    perspective_side_zh: perspectiveSideZh,
    is_user_perspective: perspectiveColor === userColor,
    explicit_perspective: Boolean(proposition.explicit_perspective),
    board_to_play: board.toPlay,
    board_to_play_zh: boardToPlayZh,
    is_perspective_turn: isPerspectiveTurn,
    turn_best_move: bestInfo.move,
    perspective_next_move: perspectiveNextMove
  };

  const includeEndgame =
    board.moveNumber >= 110 || /(官子|逆收|双先|先手官子|后手官子|收官)/.test(proposition.raw || '');

  let verdict = 'unknown';
  let misconceptionTag = null;

  // Helper to attach 8-dimension tactical diff evidence cleanly
  async function attachTacticalDiff({ var1Moves, var2Moves, var1Role, var2Role, probeCoord }) {
    toolCalls.push({ tool: 'go.tactical_diff', args: { var1_first: var1Moves[0], var2_first: var2Moves[0] } });
    const diff = await computeVariationTacticalDiff(engine, {
      board,
      komi,
      perspectiveColor,
      userBaseProfile,
      var1Moves,
      var2Moves,
      var1Role,
      var2Role,
      probeCoord,
      includeEndgame,
      baseOwnership: baseAnalysis.ownership_grid,
      baseScoreLead: baseAnalysis.scoreLead
    });
    registerCoords([
      diff.opp_best_reply,
      diff.accessible_human_move,
      diff.ladder_result && diff.ladder_result.breaker_coord
    ].filter(Boolean));
    addEvidence('tactical_diff', diff);
    return diff;
  }

  // Dispatch by deterministic predicate
  if (proposition.predicate === 'can_make_territory') {
    const regionAnchor = (proposition.anchors || []).find((a) => a.kind === 'region') || {
      points: []
    };
    const regionColor = regionAnchor.target_color || perspectiveColor;
    const regionSideZh = regionColor === 'B' ? '黑方' : '白方';
    toolCalls.push({ tool: 'board.get_region_stats', args: { points_count: (regionAnchor.points || []).length, color: regionColor } });
    const stats = getRegionStats(board, baseAnalysis.ownership_grid, dragons, regionAnchor.points, regionColor);
    registerCoords(regionAnchor.points);

    addEvidence('region_stats', {
      label: regionAnchor.label || '框选区域',
      region_color: regionColor,
      region_side_zh: regionSideZh,
      points_count: stats.points_count,
      ownership_sum: stats.ownership_sum,
      contested_pts: stats.contested_pts,
      unsettled_count: stats.unsettled_dragons.length,
      best_move: bestInfo.move,
      perspective_next_move: perspectiveNextMove
    });

    addEvidence('engine_best', {
      best_move: bestInfo.move,
      perspective_next_move: perspectiveNextMove,
      score_self: Number((perspectiveColor === 'B' ? baseAnalysis.scoreLead : -baseAnalysis.scoreLead).toFixed(1)),
      pv: pvMoves.slice(0, 12)
    });

    const userClaimsCannotMake = /(围不住|没空|成不了空|太小|没多少)/.test(proposition.raw);
    if (stats.ownership_sum >= vCfg.territory_high) {
      verdict = userClaimsCannotMake ? 'user_wrong' : 'user_right';
      if (verdict === 'user_wrong') misconceptionTag = '低估厚势成空潜力';
    } else if (stats.ownership_sum >= vCfg.territory_low) {
      verdict = 'partial';
      misconceptionTag = '厚势成空边界模糊';
    } else {
      verdict = userClaimsCannotMake ? 'user_right' : 'user_wrong';
      if (verdict === 'user_wrong') misconceptionTag = '高估漏风区域实地';
    }
  } else if (proposition.predicate === 'is_alive_or_strong') {
    const groupAnchor =
      (proposition.anchors || []).find((a) => a.kind === 'group' || a.point) || {};
    const targetPoint = groupAnchor.point || groupAnchor.coord;
    toolCalls.push({ tool: 'board.get_dragon', args: { point: targetPoint } });

    const dragon = findDragonAtPoint(dragons, targetPoint) || dragons[0];
    if (!dragon) {
      return {
        verdict: 'unknown',
        misconception_tag: null,
        toolCalls,
        evidenceBundle: { byId, allowedCoords, list: [] }
      };
    }
    registerCoords(dragon.stones.slice(0, 6));
    registerCoords(dragon.cut_points || []);

    const statusZh =
      dragon.status === 'alive_strong'
        ? '安定活棋'
        : dragon.status === 'dead'
          ? '已死残子'
          : '未安定弱棋';

    const dragonNameZh = _formatHumanDragonName(dragon, catalogById.get(dragon.dragon_id));
    addEvidence('dragon_state', {
      dragon_id: dragon.dragon_id,
      dragon_name_zh: dragonNameZh,
      color: dragon.color,
      stones_count: dragon.stones_count,
      min_liberties: dragon.min_liberties,
      ownership_pct: Math.round(((dragon.ownership + 1) / 2) * 100),
      ownership: dragon.ownership,
      status: dragon.status,
      status_zh: statusZh,
      best_move: bestInfo.move,
      pv: pvMoves.slice(0, 12)
    });

    const userThinksSafe = /(已经活了|很厚|很安全|安全|没危险|不用补|死不了)/.test(proposition.raw);
    const userThinksSaveable = /(救得活|能跑|能救)/.test(proposition.raw);

    if (dragon.status === 'alive_strong') {
      verdict = userThinksSafe ? 'user_right' : 'user_wrong';
    } else if (dragon.status === 'dead') {
      verdict = userThinksSaveable || userThinksSafe ? 'user_wrong' : 'user_right';
      if (verdict === 'user_wrong') misconceptionTag = '死子舍不得弃（救死子）';
    } else {
      verdict = userThinksSafe ? 'user_wrong' : 'partial';
      if (verdict === 'user_wrong') misconceptionTag = '弱棋未活盲目脱先';
    }
  } else if (proposition.predicate === 'am_i_behind') {
    toolCalls.push({ tool: 'board.decompose_score_bill', args: { komi } });
    const bill = decomposeScoreLead(board, baseAnalysis.ownership_grid, dragons, komi, baseAnalysis.scoreLead);
    const selfLead = Number((perspectiveColor === 'B' ? bill.score_lead_black : -bill.score_lead_black).toFixed(1));
    const selfTerrDiff = Number((perspectiveColor === 'B' ? bill.territory_diff : -bill.territory_diff).toFixed(1));
    const selfPotDiff = Number((perspectiveColor === 'B' ? bill.potential_diff : -bill.potential_diff).toFixed(1));
    const selfDeadDiff = Number((perspectiveColor === 'B' ? bill.dead_and_captures_diff : -bill.dead_and_captures_diff).toFixed(1));

    addEvidence('score_bill', {
      self_lead: selfLead,
      abs_lead: Number(Math.abs(selfLead).toFixed(1)),
      state_zh: selfLead >= 1.5 ? '领先' : selfLead <= -1.5 ? '落后' : '细棋均势',
      territory_diff: selfTerrDiff,
      potential_diff: selfPotDiff,
      dead_captures_diff: selfDeadDiff,
      komi,
      best_move: bestInfo.move,
      perspective_next_move: perspectiveNextMove,
      pv: pvMoves.slice(0, 12)
    });

    const userClaimsNotBehind = /(明明没落后|我领先|我没输|形势不错)/.test(proposition.raw);
    if (selfLead <= -2.0) {
      verdict = userClaimsNotBehind ? 'user_wrong' : 'agent_right';
      if (userClaimsNotBehind) misconceptionTag = '忽视弱棋罚分与贴目负担';
    } else if (selfLead >= 2.0) {
      verdict = userClaimsNotBehind ? 'user_right' : 'agent_right';
    } else {
      verdict = 'partial';
    }
  } else if (proposition.predicate === 'forcing_exchange' || proposition.predicate === 'sequence_order') {
    const trialSeq = _extractTrialSequence(proposition.anchors);
    let lineA = [bestInfo.move];
    let lineB = [];
    let var1Role = proposition.predicate === 'forcing_exchange' ? '直接行棋（保留味道）' : '引擎推荐最优次序';
    let var2Role = proposition.predicate === 'forcing_exchange' ? '先点刺/交换试探方案' : '对比次序方案';
    let probeMove = null;

    if (trialSeq.length > 0 && board.isLegal(board.toPlay, trialSeq[0])) {
      probeMove = trialSeq[0];
      if (trialSeq.length >= 2) {
        // Multi-step sequence: check if move[1] is opponent's reply or user's 2nd move ("先 A 后 B")
        const simAfterFirst = board.clone();
        simAfterFirst.play(board.toPlay, trialSeq[0]);
        if (simAfterFirst.isLegal(simAfterFirst.toPlay, trialSeq[1]) && manhattan(trialSeq[0], trialSeq[1]) <= 3) {
          // User explicitly specified A -> opp reply -> (optional C)
          lineB = trialSeq.slice(0, 3);
        } else {
          // User specified "先 A 后 B": let engine compute opp's best reply to A, then play B
          const oppRes = await engine.analyze({
            board: simAfterFirst,
            komi,
            visits: 60,
            profile: 'objective',
            includeOwnership: false
          });
          const oppReply = (oppRes.moveInfos && oppRes.moveInfos[0] && oppRes.moveInfos[0].move) || 'PASS';
          lineB = [trialSeq[0]];
          if (oppReply && oppReply !== 'PASS' && simAfterFirst.isLegal(simAfterFirst.toPlay, oppReply)) {
            simAfterFirst.play(simAfterFirst.toPlay, oppReply);
            lineB.push(oppReply);
            if (simAfterFirst.isLegal(simAfterFirst.toPlay, trialSeq[1])) {
              lineB.push(trialSeq[1]);
            }
          }
          // For "先 A 后 B", compare against direct B if B is legal on root board and != A
          if (trialSeq[1] !== trialSeq[0] && board.isLegal(board.toPlay, trialSeq[1]) && bestInfo.move === trialSeq[0]) {
            lineA = [trialSeq[1]];
            var1Role = `直接先走 ${trialSeq[1]}（保留 ${trialSeq[0]} 味道）`;
          }
        }
      } else {
        lineB = [probeMove];
      }

      // Strict deduplication: if user's probe IS already engine's #1 best move, compare it against #2 direct move!
      if (lineA[0] === lineB[0]) {
        const distinctAlt = _pickDistinctAltMove(board, baseAnalysis, lineB[0], null);
        if (distinctAlt) {
          lineA = [lineB[0]];
          lineB = [distinctAlt];
          var1Role = `你的点刺/先手思路 ${lineA[0]}（恰为引擎首选）`;
          var2Role = `不先交换直接走 ${distinctAlt} 对比`;
          probeMove = lineA[0];
        }
      }
    } else if (proposition.predicate === 'forcing_exchange') {
      // User asked "能否先点刺占便宜" without clicking a coordinate -> auto-find local contact/probe candidate
      const autoProbe = _findLocalProbeCandidate(board, baseAnalysis, bestInfo.move);
      if (!autoProbe) {
        return {
          needs_anchor: true,
          prompt: '你想先在哪里点刺/交换？请在棋盘上点击【试下落子】（可连续点 1~3 手）标出你想试的点刺点位，我就能帮你精准对比“先点刺”与“直接行棋”的利弊！',
          verdict: 'unknown',
          misconception_tag: null,
          toolCalls,
          evidenceBundle: { byId, allowedCoords, list: [], perspective }
        };
      }
      probeMove = autoProbe;
      lineB = [autoProbe];
      var2Role = `局部点刺/试应手 ${autoProbe}`;
    } else {
      // sequence_order without explicit trial coords -> compare bestInfo vs played/2nd candidate
      const playedAnchor = (proposition.anchors || []).find((a) => a.kind === 'implicit_played');
      const altMove = _pickDistinctAltMove(board, baseAnalysis, bestInfo.move, playedAnchor && playedAnchor.coord);
      if (!altMove) {
        lineB = [bestInfo.move];
      } else {
        probeMove = altMove;
        lineB = [altMove];
      }
    }

    registerCoords([...lineA, ...lineB]);
    toolCalls.push({ tool: 'engine.compare', args: { line_a: lineA, line_b: lineB } });
    const cmp = await engine.compare({
      board,
      komi,
      lineA,
      lineB,
      visits
    });
    registerCoords(cmp.var_a.moves);
    registerCoords(cmp.var_b.moves);

    const diff = await attachTacticalDiff({
      var1Moves: cmp.var_a.moves,
      var2Moves: cmp.var_b.moves,
      var1Role,
      var2Role,
      probeCoord: probeMove || lineB[0]
    });

    addEvidence('move_compare', {
      alt_move: lineB[0],
      best_move: lineA[0],
      best_score: cmp.a_score,
      alt_score: cmp.b_score,
      delta_mu: cmp.delta_mu,
      signed_delta: cmp.signed_delta,
      human_prob_pct: diff.user_rank_prior_var2_pct,
      var1_role: var1Role,
      var2_role: var2Role,
      best_pv: cmp.var_a.moves,
      alt_pv: cmp.var_b.moves
    });

    if (cmp.delta_mu <= vCfg.move_diff_equal) {
      verdict = 'both_ok';
    } else if (cmp.signed_delta < -vCfg.move_diff_equal) {
      // lineB actually beat lineA
      verdict = 'user_right';
    } else if (cmp.delta_mu > vCfg.move_diff_clear) {
      verdict = 'agent_right';
      misconceptionTag = proposition.predicate === 'forcing_exchange' ? '盲目先手点刺损味' : '行棋次序亏损';
    } else {
      verdict = 'suboptimal';
    }
  } else if (proposition.predicate === 'moyo_invasion_tradeoff') {
    const trialSeq = _extractTrialSequence(proposition.anchors);
    let lineA = [bestInfo.move];
    let lineB = [];
    const stratBest = classifyGlobalStrategy(board, bestInfo.move, board.toPlay, baseAnalysis.ownership_grid, dragons);

    if (trialSeq.length > 0 && board.isLegal(board.toPlay, trialSeq[0])) {
      lineB = trialSeq.slice(0, 3);
      if (lineA[0] === lineB[0]) {
        const distinctAlt = _pickDistinctAltMove(board, baseAnalysis, lineB[0], null);
        if (distinctAlt) {
          lineA = [lineB[0]];
          lineB = [distinctAlt];
        }
      }
    } else {
      // Find a contrasting global strategy candidate (e.g., territory/invasion vs reduction/influence)
      const infos = (baseAnalysis.moveInfos || []).filter(
        (m) => m.move && m.move !== 'PASS' && m.move !== bestInfo.move && board.isLegal(board.toPlay, m.move)
      );
      let contrastMove = null;
      for (const m of infos) {
        const st = classifyGlobalStrategy(board, m.move, board.toPlay, baseAnalysis.ownership_grid, dragons);
        if (st.type !== stratBest.type) {
          contrastMove = m.move;
          break;
        }
      }
      if (!contrastMove && infos.length > 0) contrastMove = infos[0].move;
      lineB = [contrastMove || bestInfo.move];
    }

    const stratA = classifyGlobalStrategy(board, lineA[0], board.toPlay, baseAnalysis.ownership_grid, dragons);
    const stratB = classifyGlobalStrategy(board, lineB[0], board.toPlay, baseAnalysis.ownership_grid, dragons);
    const var1Role = `${stratA.label_zh} ${lineA[0]}（推荐方向）`;
    const var2Role = `${stratB.label_zh} ${lineB[0]}（对比方向）`;

    registerCoords([...lineA, ...lineB]);
    toolCalls.push({ tool: 'engine.compare', args: { line_a: lineA, line_b: lineB } });
    const cmp = await engine.compare({
      board,
      komi,
      lineA,
      lineB,
      visits
    });
    registerCoords(cmp.var_a.moves);
    registerCoords(cmp.var_b.moves);

    const diff = await attachTacticalDiff({
      var1Moves: cmp.var_a.moves,
      var2Moves: cmp.var_b.moves,
      var1Role,
      var2Role,
      probeCoord: lineB[0]
    });

    addEvidence('move_compare', {
      alt_move: lineB[0],
      best_move: lineA[0],
      best_score: cmp.a_score,
      alt_score: cmp.b_score,
      delta_mu: cmp.delta_mu,
      signed_delta: cmp.signed_delta,
      human_prob_pct: diff.user_rank_prior_var2_pct,
      var1_role: var1Role,
      var2_role: var2Role,
      best_pv: cmp.var_a.moves,
      alt_pv: cmp.var_b.moves
    });

    if (cmp.delta_mu <= vCfg.move_diff_equal) {
      verdict = 'both_ok';
    } else if (cmp.signed_delta < -vCfg.move_diff_equal) {
      verdict = 'user_right';
    } else if (cmp.delta_mu > vCfg.move_diff_clear) {
      verdict = 'agent_right';
      misconceptionTag = '大局打入浅削与地势抉择偏差';
    } else {
      verdict = 'suboptimal';
    }
  } else if (proposition.predicate === 'what_if') {
    const trialSeq = _extractTrialSequence(proposition.anchors);
    const rawTrial = trialSeq[0] || ((proposition.anchors || [])[0] && (proposition.anchors || [])[0].coord) || bestInfo.move;
    const trialMove = rawTrial.toUpperCase();
    const compareBest = trialMove === bestInfo.move
      ? (_pickDistinctAltMove(board, baseAnalysis, trialMove, null) || bestInfo.move)
      : bestInfo.move;

    registerCoords([trialMove, compareBest]);
    const lineB = trialSeq.length >= 2 ? trialSeq : [trialMove];

    toolCalls.push({ tool: 'engine.compare', args: { line_a: [compareBest], line_b: lineB } });
    const cmp = await engine.compare({
      board,
      komi,
      lineA: [compareBest],
      lineB,
      visits
    });
    registerCoords(cmp.var_a.moves);
    registerCoords(cmp.var_b.moves);

    await attachTacticalDiff({
      var1Moves: cmp.var_a.moves,
      var2Moves: cmp.var_b.moves,
      var1Role: `引擎推荐 ${compareBest} 路线`,
      var2Role: `试下 ${trialMove} 路线`,
      probeCoord: trialMove
    });

    addEvidence('variation_eval', {
      trial_move: trialMove,
      best_move: compareBest,
      trial_score: cmp.b_score,
      best_score: cmp.a_score,
      delta_mu: cmp.delta_mu,
      trial_pv: cmp.var_b.moves,
      best_pv: cmp.var_a.moves
    });

    verdict = cmp.delta_mu <= vCfg.move_diff_equal ? 'both_ok' : 'agent_right';
  } else {
    // Default: 'why_not_here' — Compare candidate/played move against AI best move
    const candidateAnchor =
      (proposition.anchors || []).find((a) => a.kind === 'trial_sequence') ||
      (proposition.anchors || []).find((a) => a.kind === 'trial_move') ||
      (proposition.anchors || []).find((a) => a.kind === 'implicit_played') ||
      { coord: bestInfo.move };

    const rawAlt = (candidateAnchor.coord || bestInfo.move).toUpperCase();
    const altMove = _pickDistinctAltMove(board, baseAnalysis, bestInfo.move, rawAlt) || bestInfo.move;
    registerCoords([altMove, bestInfo.move]);

    toolCalls.push({ tool: 'engine.compare', args: { line_a: [bestInfo.move], line_b: [altMove] } });
    const [cmp, humanRes] = await Promise.all([
      engine.compare({
        board,
        komi,
        lineA: [bestInfo.move],
        lineB: [altMove],
        visits
      }),
      engine.analyze({
        board,
        komi,
        visits: 60,
        profile: 'human_plus2',
        userBaseProfile,
        includeOwnership: false
      })
    ]);

    registerCoords(cmp.var_a.moves);
    registerCoords(cmp.var_b.moves);

    const humanHit = (humanRes.moveInfos || []).find((m) => m.move === altMove);
    const humanProbPct = Math.round(((humanHit && humanHit.prior) || 0.08) * 100);

    addEvidence('move_compare', {
      alt_move: altMove,
      best_move: bestInfo.move,
      best_score: cmp.a_score,
      alt_score: cmp.b_score,
      delta_mu: cmp.delta_mu,
      human_prob_pct: humanProbPct,
      best_pv: cmp.var_a.moves,
      alt_pv: cmp.var_b.moves
    });

    if (altMove !== bestInfo.move) {
      await attachTacticalDiff({
        var1Moves: cmp.var_a.moves,
        var2Moves: cmp.var_b.moves,
        var1Role: `引擎最佳 ${bestInfo.move}`,
        var2Role: `对比选点 ${altMove}`,
        probeCoord: altMove
      });
    }

    if (cmp.delta_mu > vCfg.move_diff_clear) {
      verdict = 'agent_right';
      misconceptionTag = '局部选点效率亏损';
    } else if (cmp.delta_mu <= vCfg.move_diff_equal) {
      verdict = 'both_ok';
    } else {
      verdict = 'suboptimal';
    }
  }

  // Execute Multi-Tool secondary evidence gatherers in parallel (compound questions & counterfactual fear check!)
  const secTools = Array.isArray(proposition.secondary_tools) ? proposition.secondary_tools.slice(0, 2) : [];
  if (secTools.length > 0) {
    await Promise.all(
      secTools.map(async (st) => {
        if (st.tool === 'check_dragon') {
          const d = findDragonAtPoint(dragons, st.point) || dragons.find((x) => x.dragon_id === st.dragon_id);
          if (!d) return;
          toolCalls.push({ tool: 'multi.check_dragon', args: { dragon_id: d.dragon_id } });
          registerCoords(d.stones.slice(0, 4));
          registerCoords(d.cut_points || []);
          const statusZh = d.status === 'alive_strong' ? '安定活棋' : d.status === 'dead' ? '已死残子' : '未安定弱棋';
          const dNameZh = _formatHumanDragonName(d, catalogById.get(d.dragon_id));
          addEvidence('extra_dragon_state', {
            label: st.label || dNameZh,
            dragon_id: d.dragon_id,
            dragon_name_zh: dNameZh,
            color: d.color,
            stones_count: d.stones_count,
            min_liberties: d.min_liberties,
            ownership_pct: Math.round(((d.ownership + 1) / 2) * 100),
            status: d.status,
            status_zh: statusZh,
            cut_points_count: (d.cut_points || []).length
          });
        } else if (st.tool === 'verify_tenuki_fear') {
          const d = findDragonAtPoint(dragons, st.point) || dragons.find((x) => x.dragon_id === st.dragon_id);
          if (!d) return;
          toolCalls.push({ tool: 'multi.verify_tenuki_fear', args: { dragon_id: d.dragon_id } });
          // Pick a tenuki move far (>5) from dragon `d` (preferring bestInfo.move if far, else a distant candidate)
          const isFarFromDragon = (coord) => {
            if (!coord || coord === 'PASS') return false;
            return d.stones.every((s) => manhattan(s, coord) > 5);
          };
          let tenukiMove = isFarFromDragon(bestInfo.move) ? bestInfo.move : null;
          if (!tenukiMove) {
            const farCand = (baseAnalysis.moveInfos || []).find(
              (m) => isFarFromDragon(m.move) && board.isLegal(board.toPlay, m.move)
            );
            tenukiMove = farCand ? farCand.move : bestInfo.move;
          }
          if (!tenukiMove || tenukiMove === 'PASS' || !board.isLegal(board.toPlay, tenukiMove)) return;

          const simTenuki = board.clone();
          simTenuki.play(board.toPlay, tenukiMove);
          const afterTenuki = await engine.analyze({
            board: simTenuki,
            komi,
            visits: 70,
            profile: 'objective',
            includeOwnership: true
          });
          const oppReply = (afterTenuki.moveInfos && afterTenuki.moveInfos[0] && afterTenuki.moveInfos[0].move) || 'PASS';
          registerCoords([tenukiMove, oppReply]);
          const oppAttacksDragon = oppReply !== 'PASS' && d.stones.some((s) => manhattan(s, oppReply) <= 3);

          const { dragons: dragonsAfter } = analyzeBoard(simTenuki, afterTenuki.ownership_grid);
          const dAfter = dragonsAfter.find((x) => x.color === d.color && x.stones.some((s) => d.stones.includes(s))) || d;
          const ownPctAfter = Math.round(((dAfter.ownership + 1) / 2) * 100);
          const statusAfterZh =
            dAfter.status === 'alive_strong' ? '安定活棋' : dAfter.status === 'dead' ? '濒死/被杀' : '未安定弱棋';
          const fearJustified = dAfter.status !== 'alive_strong' || oppAttacksDragon;

          const summaryZh = fearJustified
            ? `脱先反事实核验：若脱先走 ${tenukiMove}，对手紧逼 ${oppReply} 后该棋块仍处于「${statusAfterZh}」（存活归属率仅 ${ownPctAfter}%），你的担忧有充分依据，局部确实不可轻视`
            : `脱先反事实核验：即使脱先走 ${tenukiMove}，该棋块依然保持「${statusAfterZh}」（存活归属率 ${ownPctAfter}%），你担心的被杀/冲断风险并不成立`;

          const dNameZh = _formatHumanDragonName(d, catalogById.get(d.dragon_id));
          addEvidence('tenuki_fear_check', {
            label: st.label || dNameZh,
            dragon_id: d.dragon_id,
            dragon_name_zh: dNameZh,
            tenuki_move: tenukiMove,
            opp_reply_after_tenuki: oppReply,
            opp_attacks_dragon: oppAttacksDragon,
            tenuki_ownership_pct: ownPctAfter,
            tenuki_status: dAfter.status,
            tenuki_status_zh: statusAfterZh,
            fear_justified: fearJustified,
            summary_zh: summaryZh
          });
        } else if (st.tool === 'check_region' && Array.isArray(st.points) && st.points.length > 0) {
          const rColor = st.target_color || perspectiveColor;
          const rSideZh = rColor === 'B' ? '黑方' : '白方';
          toolCalls.push({ tool: 'multi.check_region', args: { zone: st.zone, color: rColor } });
          const rStats = getRegionStats(board, baseAnalysis.ownership_grid, dragons, st.points, rColor);
          addEvidence('extra_region_stats', {
            label: st.zone || '附加区域',
            region_color: rColor,
            region_side_zh: rSideZh,
            ownership_sum: rStats.ownership_sum,
            contested_pts: rStats.contested_pts
          });
        }
      })
    );
  }

  const list = Array.from(byId.values()).map((e) => ({
    id: e.id,
    db_id: e.db_id,
    kind: e.kind,
    data: e.data
  }));

  return {
    verdict,
    misconception_tag: misconceptionTag,
    toolCalls,
    evidenceBundle: {
      byId,
      allowedCoords,
      list,
      perspective
    }
  };
}

module.exports = {
  gatherEvidenceAndAdjudicate
};
