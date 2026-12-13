const { GoBoard, coordToXY, xyToCoord, SIZE } = require('../go/board');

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

module.exports = {
  listJoseki,
  getJosekiTree,
  getJosekiNode,
  verifyJosekiRecall,
  demonstrateJosekiPunish,
  identifyJosekiInGame
};
