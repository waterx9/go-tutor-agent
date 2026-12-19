const { GoBoard, coordToXY, xyToCoord, SIZE } = require('../go/board');
const { analyzeBoard } = require('../go/analyzer');
const { classifyMoveFeature, assessSpatialCoherence } = require('../go/features');
const { computeVariationTacticalDiff } = require('../go/tactical_diff');
const { callLlmJson } = require('../engine/llm');
const { validateRenderedOutput } = require('./qa/validator');

/**
 * Normalize any of the 4 board corners into top-right canonical orientation (x >= 9, y <= 9)
 * so joseki matching works regardless of which corner the game was played in.
 */
function canonicalizeCornerCoord(coord, flipX, flipY, swapXY) {
  const xy = coordToXY(coord);
  if (!xy || xy.pass) return coord;
  let x = flipX ? SIZE - 1 - xy.x : xy.x;
  let y = flipY ? SIZE - 1 - xy.y : xy.y;
  if (swapXY) {
    // Reflect across top-right diagonal (x' = 18 - y, y' = 18 - x)
    const nx = SIZE - 1 - y;
    const ny = SIZE - 1 - x;
    x = nx;
    y = ny;
  }
  return xyToCoord(x, y);
}

function listJoseki(db, { query = '', level = '' } = {}) {
  const rows = db.prepare(`
    SELECT * FROM joseki_nodes
    WHERE parent_id IS NULL
    ORDER BY id ASC
  `).all();

  return rows
    .filter((r) => {
      if (level && r.level !== level) return false;
      if (!query) return true;
      const q = query.trim().toLowerCase();
      return (
        r.joseki_name.toLowerCase().includes(q) ||
        r.corner_type.toLowerCase().includes(q) ||
        r.intent.toLowerCase().includes(q) ||
        (r.move && r.move.toLowerCase() === q)
      );
    })
    .map(formatJosekiNode);
}

function getJosekiTree(db, josekiId) {
  const rows = db.prepare(`
    SELECT * FROM joseki_nodes
    WHERE joseki_id = ?
    ORDER BY id ASC
  `).all(josekiId);

  if (rows.length === 0) return null;
  const nodes = rows.map(formatJosekiNode);
  const byId = new Map(nodes.map((n) => [n.id, { ...n, children: [] }]));
  let root = null;

  for (const node of byId.values()) {
    if (!node.parent_id || !byId.has(node.parent_id)) {
      root = node;
    } else {
      byId.get(node.parent_id).children.push(node);
    }
  }

  return {
    joseki_id: josekiId,
    joseki_name: nodes[0].joseki_name,
    corner_type: nodes[0].corner_type,
    level: nodes[0].level,
    nodes_count: nodes.length,
    root,
    flat_nodes: nodes
  };
}

function getJosekiNode(db, josekiId, nodeId) {
  const row = db.prepare(
    'SELECT * FROM joseki_nodes WHERE joseki_id = ? AND id = ?'
  ).get(josekiId, nodeId);
  if (!row) return null;
  const children = db.prepare(
    'SELECT * FROM joseki_nodes WHERE joseki_id = ? AND parent_id = ?'
  ).all(josekiId, nodeId).map(formatJosekiNode);
  return { ...formatJosekiNode(row), children };
}

/**
 * Recall quiz: step-by-step verification of user's submitted move sequence against joseki tree.
 */
function verifyJosekiRecall(db, josekiId, submittedMoves = []) {
  const tree = getJosekiTree(db, josekiId);
  if (!tree) throw new Error(`定式不存在: ${josekiId}`);

  const clean = submittedMoves.map((m) => String(m).trim().toUpperCase());
  // Find leaf node with longest matching prefix
  let bestNode = tree.flat_nodes[0];
  let matchedLen = 0;

  for (const node of tree.flat_nodes) {
    const seq = node.seq_moves.map((s) => s.m.toUpperCase());
    let k = 0;
    while (k < clean.length && k < seq.length && clean[k] === seq[k]) {
      k++;
    }
    if (k > matchedLen || (k === matchedLen && seq.length > bestNode.seq_moves.length)) {
      matchedLen = k;
      bestNode = node;
    }
  }

  const targetSeq = bestNode.seq_moves.map((s) => s.m.toUpperCase());
  const passed = clean.length > 0 && matchedLen === clean.length && clean.length >= Math.min(3, targetSeq.length);

  if (passed) {
    return {
      passed: true,
      matched_moves: matchedLen,
      intent: bestNode.intent,
      tenuki_ok: bestNode.tenuki_ok,
      tenuki_note: bestNode.tenuki_note,
      feedback: `默写正确（共命中 ${matchedLen} 手）！定式意图：${bestNode.intent}`
    };
  }

  const wrongAt = matchedLen + 1;
  const expectedMove = targetSeq[matchedLen] || null;
  const userWrongMove = clean[matchedLen] || null;

  // Check if user's deviation hits a documented typical mistake
  let punishInfo = null;
  for (const node of tree.flat_nodes) {
    if (node.seq_moves.length === matchedLen) {
      punishInfo = (node.wrong_moves || []).find((w) => w.move.toUpperCase() === userWrongMove);
      if (punishInfo) break;
    }
  }

  return {
    passed: false,
    matched_moves: matchedLen,
    wrong_step: wrongAt,
    user_move: userWrongMove,
    expected_move: expectedMove,
    punish_info: punishInfo || null,
    feedback: punishInfo
      ? `第 ${wrongAt} 手 (${userWrongMove}) 属于典型俗手/错着（约亏 ${punishInfo.loss} 目）：${punishInfo.reason}。正着应走 ${expectedMove}。`
      : `第 ${wrongAt} 手偏离定式：你下了 ${userWrongMove || '未完成'}，正着应为 ${expectedMove || '结束'}（意图：${bestNode.intent}）。`
  };
}

/**
 * Demonstrate punishment line for a wrong move in a joseki node (curated or dynamic engine.punish).
 */
async function demonstrateJosekiPunish(db, engine, { josekiId, nodeId, wrongMove }) {
  const node = getJosekiNode(db, josekiId, nodeId);
  if (!node) throw new Error('定式节点不存在');

  const upperMove = String(wrongMove).trim().toUpperCase();
  const curated = (node.wrong_moves || []).find((w) => w.move.toUpperCase() === upperMove);
  if (curated) {
    return {
      source: 'curated',
      wrong_move: upperMove,
      loss: curated.loss,
      reason: curated.reason,
      punish_line: curated.punish_line
    };
  }

  // Dynamic fallback via engine.punish
  const board = GoBoard.fromSetup(null, node.seq_moves);
  const res = await engine.punish({ board, move: upperMove, visits: 150 });
  return {
    source: 'engine',
    wrong_move: upperMove,
    loss: res.obj_loss,
    reason: res.obj_loss > 3.5
      ? `偏离定式正着（推荐 ${res.best_move}），局部目数亏损 ${res.obj_loss} 目。`
      : `虽非主线定式，但局部亏损较小（${res.obj_loss} 目），属于可下变着。`,
    punish_line: res.punish_line
  };
}

/**
 * Identify joseki patterns hit in the first 45 moves of a real game across all 4 corners.
 */
function identifyJosekiInGame(db, gameMoves = []) {
  const allNodes = db.prepare('SELECT * FROM joseki_nodes ORDER BY length(seq_moves) DESC').all().map(formatJosekiNode);
  const earlyMoves = gameMoves.slice(0, 45);
  const corners = [
    { name: '右上角', filter: (x, y) => x >= 11 && y <= 7, flipX: false, flipY: false },
    { name: '左上角', filter: (x, y) => x <= 7 && y <= 7, flipX: true, flipY: false },
    { name: '右下角', filter: (x, y) => x >= 11 && y >= 11, flipX: false, flipY: true },
    { name: '左下角', filter: (x, y) => x <= 7 && y >= 11, flipX: true, flipY: true }
  ];

  const hits = [];
  for (const corner of corners) {
    const cornerMoves = earlyMoves.filter((m) => {
      const xy = coordToXY(m.coord);
      return xy && !xy.pass && corner.filter(xy.x, xy.y);
    });
    if (cornerMoves.length < 2) continue;

    let bestMatch = null;
    for (const swapXY of [false, true]) {
      const normSeq = cornerMoves.map((m) => ({
        moveNo: m.moveNo,
        color: m.color,
        normCoord: canonicalizeCornerCoord(m.coord, corner.flipX, corner.flipY, swapXY),
        origCoord: m.coord
      }));

      for (const node of allNodes) {
        if (node.seq_moves.length < 2) continue;
        // Match relative color order & normalized coordinates
        const firstColor = normSeq[0].color;
        const colorInvert = firstColor !== node.seq_moves[0].c;
        let matched = 0;
        for (let k = 0; k < node.seq_moves.length && k < normSeq.length; k++) {
          const expColor = colorInvert ? (node.seq_moves[k].c === 'B' ? 'W' : 'B') : node.seq_moves[k].c;
          if (normSeq[k].color === expColor && normSeq[k].normCoord === node.seq_moves[k].m) {
            matched++;
          } else {
            break;
          }
        }
        if (matched >= 2 && (!bestMatch || matched > bestMatch.matched_count)) {
          bestMatch = {
            corner: corner.name,
            joseki_id: node.joseki_id,
            joseki_name: node.joseki_name,
            matched_count: matched,
            moves_range: [normSeq[0].moveNo, normSeq[matched - 1].moveNo],
            intent: node.intent,
            completed: matched >= node.seq_moves.length
          };
        }
      }
    }

    if (bestMatch) hits.push(bestMatch);
  }

  return hits;
}

function formatJosekiNode(row) {
  return {
    id: row.id,
    joseki_id: row.joseki_id,
    joseki_name: row.joseki_name,
    corner_type: row.corner_type,
    parent_id: row.parent_id,
    move: row.move,
    color: row.color,
    seq_moves: JSON.parse(row.seq_moves || '[]'),
    intent: row.intent,
    eval_score_black: row.eval_score_black,
    human_prob: JSON.parse(row.human_prob || '{}'),
    tenuki_ok: Boolean(row.tenuki_ok),
    tenuki_note: row.tenuki_note,
    wrong_moves: JSON.parse(row.wrong_moves || '[]'),
    level: row.level
  };
}

function _stripInternalIds(text) {
  if (!text) return '';
  return String(text)
    .replace(/\bD_B_\d+\b/g, '该块黑棋')
    .replace(/\bD_W_\d+\b/g, '该块白棋');
}

/**
 * Free-Play Opening & Joseki Study Board Analyzer:
 * - Replays alternating (or custom-color) moves played by the user for both Black & White on a full 19x19 board.
 * - Enforces full Go rules (captures, ko, suicide).
 * - Computes KataGo winrate before/after, winrate delta (+/- %), objective mu loss, AI candidate moves,
 *   known joseki detection, spatial-coherent deterministic commentary, and optional LLM deep commentary.
 */
async function analyzeStudyPosition(db, engine, {
  moves = [],
  komi = 7.5,
  llmConfig = null,
  useLlm = false
} = {}) {
  const board = new GoBoard();
  const normalizedMoves = [];
  let boardBefore = null;
  let lastMoveObj = null;

  for (let i = 0; i < moves.length; i++) {
    const raw = moves[i];
    const color = (raw.c || raw.color || board.toPlay).toUpperCase();
    const coord = String(raw.m || raw.coord || '').trim().toUpperCase();
    if (!coord) {
      const err = new Error(`第 ${i + 1} 手坐标为空`);
      err.code = 'ILLEGAL_MOVE';
      throw err;
    }
    if (!board.isLegal(color, coord)) {
      const err = new Error(`非法落子 (${coord})：该点已被占据、属于禁入自杀点或处于劫争禁手。`);
      err.code = 'ILLEGAL_MOVE';
      throw err;
    }
    if (i === moves.length - 1) {
      boardBefore = board.clone();
      lastMoveObj = { moveNo: i + 1, c: color, m: coord };
    }
    board.play(color, coord);
    normalizedMoves.push({ moveNo: i + 1, c: color, m: coord });
  }

  const analysisAfter = await engine.analyze({
    board,
    komi,
    visits: 100,
    profile: 'objective',
    includeOwnership: true
  });
  const { dragons } = analyzeBoard(board, analysisAfter.ownership_grid);

  const wrBlackAfter = Number(((analysisAfter.winrate ?? 0.5) * 100).toFixed(1));
  const scoreLeadBlackAfter = Number((analysisAfter.scoreLead ?? 0).toFixed(1));
  const josekiHits = identifyJosekiInGame(
    db,
    normalizedMoves.map((m) => ({ moveNo: m.moveNo, color: m.c, coord: m.m }))
  );

  // Move 0: empty opening board
  if (normalizedMoves.length === 0 || !boardBefore || !lastMoveObj) {
    const topMove = analysisAfter.moveInfos && analysisAfter.moveInfos[0] ? analysisAfter.moveInfos[0].move : 'Q16';
    return {
      move_no: 0,
      to_play: board.toPlay,
      last_move: null,
      last_color: null,
      komi,
      captures: board.captures,
      stones: board.toInitialStonesObject(),
      moves: [],
      winrate_black: wrBlackAfter,
      score_lead_black: scoreLeadBlackAfter,
      played_winrate_delta_pct: null,
      candidates: analysisAfter.moveInfos || [],
      ownership_grid: analysisAfter.ownership_grid,
      dragons,
      joseki_hits: [],
      move_commentary: {
        move_no: 0,
        color: null,
        coord: null,
        eval_tag: 'opening',
        winrate_delta_pct: null,
        obj_loss: 0,
        ai_best: topMove,
        best_line: analysisAfter.moveInfos && analysisAfter.moveInfos[0]
          ? (analysisAfter.moveInfos[0].pv || [topMove]).slice(0, 10)
          : [],
        commentary: '当前为空盘，黑先。点击棋盘任意位置自由为黑白双方摆棋研究开局布局与定式，每落一子将实时更新胜率曲线、胜率变化与教练点评。',
        source: 'rule_engine'
      }
    };
  }

  // Move >= 1: compare before vs after
  const analysisBefore = await engine.analyze({
    board: boardBefore,
    komi,
    visits: 100,
    profile: 'objective',
    includeOwnership: false
  });

  const playedColor = lastMoveObj.c;
  const playedCoord = lastMoveObj.m;
  const moveNo = lastMoveObj.moveNo;
  const wrBeforeMover = playedColor === 'B' ? analysisBefore.winrate : 1 - analysisBefore.winrate;
  const wrAfterMover = playedColor === 'B' ? analysisAfter.winrate : 1 - analysisAfter.winrate;
  const playedWinrateDeltaPct = Number(((wrAfterMover - wrBeforeMover) * 100).toFixed(1));

  const rawLoss = playedColor === 'B'
    ? analysisBefore.scoreLead - analysisAfter.scoreLead
    : analysisAfter.scoreLead - analysisBefore.scoreLead;
  const objLoss = Number(Math.max(0, rawLoss).toFixed(1));

  const bestInfoBefore = (analysisBefore.moveInfos && analysisBefore.moveInfos[0]) || { move: playedCoord, pv: [playedCoord] };
  const bestMove = bestInfoBefore.move || playedCoord;
  let bestLine = (bestInfoBefore.pv || [bestMove]).slice(0, 10);
  const punishInfoAfter = (analysisAfter.moveInfos && analysisAfter.moveInfos[0]) || { move: null, pv: [] };
  const punishLine = (punishInfoAfter.pv || []).slice(0, 6);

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
  const wrDeltaStr = playedWinrateDeltaPct >= 0 ? `+${playedWinrateDeltaPct}%` : `${playedWinrateDeltaPct}%`;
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
      topCandidates: analysisBefore.moveInfos || [],
      punishLine,
      boardBefore,
      dragonsBefore: dragons,
      dragonsAfter: dragons
    });
  }

  // Check if this move just matched a known joseki in its corner
  const recentHit = josekiHits.find((h) => h.moves_range && h.moves_range[1] === moveNo);
  const josekiSuffix = recentHit
    ? `（已识别 ${recentHit.corner}「${recentHit.joseki_name}」：${recentHit.intent}）`
    : '';

  let commentaryText = '';
  if (playedCoord === 'PASS') {
    commentaryText = `${sideZh}第 ${moveNo} 手选择停一手/脱先（胜率 ${wrDeltaStr}，客观亏 ${objLoss} 目）。${objLoss >= 2.5 ? `此时局部或全局仍有急所，引擎建议走 ${bestMove}。` : '脱先损失极小，当前局面可自由转换方向。'}`;
  } else if (evalTag === 'good') {
    if (playedCoord === bestMove) {
      commentaryText = `${sideZh}第 ${moveNo} 手 ${playedCoord} 与 KataGo 首选完全一致（胜率 ${wrDeltaStr}），方向与子效俱佳。${josekiSuffix}`;
    } else {
      commentaryText = `${sideZh}第 ${moveNo} 手 ${playedCoord} 是合理好手（胜率 ${wrDeltaStr}，距引擎首选 ${bestMove} 仅差 ${objLoss} 目），布局步调流畅。${josekiSuffix}`;
    }
  } else if (coherence && coherence.relation === 'global_priority') {
    commentaryText = `${sideZh}第 ${moveNo} 手 ${playedCoord} ${evalTag === 'blunder' ? '大局方向偏缓' : '略显缓慢'}（胜率 ${wrDeltaStr}，亏 ${objLoss} 目）：此处可暂缓，全局更大急所在 ${bestMove} 方向${punishLine[0] ? `；此后对方可在 ${punishLine[0]} 抢占先机` : ''}。${josekiSuffix}`;
  } else if (feature && feature.plain) {
    commentaryText = `${sideZh}第 ${moveNo} 手 ${playedCoord}（胜率 ${wrDeltaStr}，亏 ${objLoss} 目）：${feature.plain} 建议改走 ${bestMove}。${josekiSuffix}`;
  } else {
    commentaryText = `${sideZh}第 ${moveNo} 手 ${playedCoord} ${evalTag === 'blunder' ? '亏损明显' : '稍有亏损'}（胜率 ${wrDeltaStr}，亏 ${objLoss} 目）：效率不如 ${bestMove}${punishLine[0] ? `，对方可借 ${punishLine[0]} 取得主动` : ''}。${josekiSuffix}`;
  }

  const ruleCommentaryText = commentaryText;
  let llmCommentaryText = null;
  let source = 'rule_engine';
  if (useLlm && llmConfig && llmConfig.apiKey) {
    if (bestLine.length < 8 && bestMove !== 'PASS') {
      try {
        bestLine = await engine.extendPv(boardBefore, bestLine, { komi, targetLen: 10, stepVisits: 80 });
      } catch {
        // Keep original PV
      }
    }
    let tacticalDiff = null;
    if (playedCoord !== 'PASS' && bestMove !== 'PASS' && playedCoord !== bestMove && objLoss >= 1.2) {
      try {
        tacticalDiff = await computeVariationTacticalDiff(engine, {
          board: boardBefore,
          komi,
          perspectiveColor: playedColor,
          userBaseProfile: 'rank_12k',
          var1Moves: bestLine,
          var2Moves: [playedCoord, ...punishLine.slice(0, 5)],
          var1Role: `引擎正着 ${bestMove}`,
          var2Role: `当前摆棋 ${playedCoord}`,
          probeCoord: playedCoord,
          includeEndgame: false
        });
      } catch {
        tacticalDiff = null;
      }
    }

    const facts = {
      move_no: moveNo,
      mover: `${sideZh}方`,
      played_coord: playedCoord,
      eval_tag: evalTag,
      winrate_delta_pct: playedWinrateDeltaPct,
      winrate_black_after: wrBlackAfter,
      obj_loss: objLoss,
      ai_best: bestMove,
      best_line: bestLine.slice(0, 8),
      punish_line: punishLine.slice(0, 6),
      joseki_hit: recentHit ? `${recentHit.corner} ${recentHit.joseki_name}（${recentHit.intent}）` : null,
      spatial_coherence_rule: coherence ? coherence.rule_zh : '与引擎首选一致或极近',
      tactical_diff_summary: tacticalDiff ? tacticalDiff.prompt_summary_zh : null
    };

    const systemPrompt = [
      '你是一位资深围棋布局与定式教练。棋手正在自由摆棋研究开局布局（自己走黑白两方），请根据引擎结构化事实点评当前这一手。',
      '铁律：',
      '1. 严禁编造事实中未出现的坐标或胜率/目数；严禁输出内部编号（如 D_B_1、D_W_3），一律用人类自然语言描述。',
      '2. 必须遵守 spatial_coherence_rule：若正着与当前手不在同一局部，严禁声称走正着是为了补局部断点，必须指出全局大场/急所的优先级。',
      '3. 控制在 2～4 句话（约 80～160 字），点明【本手评价与胜率变化原因 + 布局大局/定式意图 + 更佳下法方向】。',
      '返回 JSON：{"commentary": "..."}'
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
        const cleaned = _stripInternalIds(rawText);
        const allowedCoords = Array.from(new Set([playedCoord, bestMove, ...bestLine, ...punishLine].filter(Boolean)));
        const check = validateRenderedOutput(cleaned, { allowedCoords, requireEvidenceIds: false });
        if (check.ok) {
          llmCommentaryText = cleaned;
          commentaryText = cleaned;
          source = 'llm_coach';
        }
      }
    } catch {
      // Fallback to rule_engine commentary
    }
  }

  return {
    move_no: moveNo,
    to_play: board.toPlay,
    last_move: playedCoord,
    last_color: playedColor,
    komi,
    captures: board.captures,
    stones: board.toInitialStonesObject(),
    moves: normalizedMoves,
    winrate_black: wrBlackAfter,
    score_lead_black: scoreLeadBlackAfter,
    played_winrate_delta_pct: playedWinrateDeltaPct,
    candidates: analysisAfter.moveInfos || [],
    ownership_grid: analysisAfter.ownership_grid,
    dragons,
    joseki_hits: josekiHits,
    move_commentary: {
      move_no: moveNo,
      color: playedColor,
      coord: playedCoord,
      eval_tag: evalTag,
      winrate_delta_pct: playedWinrateDeltaPct,
      obj_loss: objLoss,
      ai_best: bestMove,
      best_line: bestLine,
      punish_line: punishLine,
      rule_commentary: ruleCommentaryText,
      llm_commentary: llmCommentaryText,
      commentary: commentaryText,
      source
    }
  };
}

module.exports = {
  listJoseki,
  getJosekiTree,
  getJosekiNode,
  verifyJosekiRecall,
  demonstrateJosekiPunish,
  identifyJosekiInGame,
  analyzeStudyPosition
};
