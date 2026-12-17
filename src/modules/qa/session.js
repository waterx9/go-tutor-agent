const crypto = require('node:crypto');
const { GoBoard } = require('../../go/board');
const { analyzeBoard } = require('../../go/analyzer');
const { reduceQuestionToProposition } = require('./reducer');
const { gatherEvidenceAndAdjudicate } = require('./planner');
const { renderExplanation } = require('./renderer');

/**
 * Multi-Turn Branching Q&A State Machine (Architecture v1.1 §4.4)
 *
 * BranchState transitions:
 * idle -> proposing -> (anchoring) -> evidencing -> rendering -> followup -> resolved
 * Supports clicking any variation node (`VAR_1`, etc.) or saying "回到原局" to reset to `root`.
 */
async function askQuestionTurn(db, engine, {
  userId = 'user_default',
  qaId = null,
  gameId = null,
  moveNo = 0,
  customSetup = null, // Optional direct board setup { initialStones, moves, toPlay, komi } (for Golden Set / standalone)
  question,
  anchors = [],
  targetNodeId = null, // Optional variation node ID user clicked on UI
  llmConfig = null,
  onDeepRecheck = null // Optional callback(deepUpdate) for SSE background 400-visit verification
}) {
  const startMs = Date.now();
  const now = new Date().toISOString();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) || {
    id: userId,
    fox_rank: '12k',
    human_profile: 'rank_16k'
  };

  // 1. Load or initialize BranchState session
  let sessionRow = qaId
    ? db.prepare('SELECT * FROM qa_sessions WHERE id = ?').get(qaId)
    : null;

  let branchState;
  if (sessionRow) {
    branchState = JSON.parse(sessionRow.state);
    qaId = sessionRow.id;
    // If user jumped to a different move in Review, sync root_move and reset active branch cleanly
    if (gameId && typeof moveNo === 'number' && moveNo !== branchState.root_move) {
      branchState.root_move = moveNo;
      branchState.current_node = 'root';
      branchState.path = ['root'];
    }
  } else {
    qaId = 'qa_' + crypto.randomUUID().slice(0, 10);
    branchState = {
      qa_id: qaId,
      root_move: moveNo,
      current_node: 'root',
      path: ['root'],
      nodes: {
        root: { id: 'root', extra_moves: [] }
      },
      anchors: [],
      hypothesis: null,
      verdict: null,
      evidence_ids: [],
      status: 'idle'
    };
    db.prepare(`
      INSERT INTO qa_sessions (id, user_id, game_id, root_move, state, verdict, accepted, created_at)
      VALUES (?, ?, ?, ?, ?, 'idle', 0, ?)
    `).run(qaId, userId, gameId, moveNo, JSON.stringify(branchState), now);
  }

  // Handle "回到原局" voice/text shortcut or explicit node jump
  if (/(回到原局|回原谱|重置变化)/.test(question || '')) {
    branchState.current_node = 'root';
    branchState.path = ['root'];
  } else if (targetNodeId && branchState.nodes && branchState.nodes[targetNodeId]) {
    branchState.current_node = targetNodeId;
    if (!branchState.path.includes(targetNodeId)) {
      branchState.path.push(targetNodeId);
    }
  }

  // 2. Reconstruct board at root_move + current variation node's extra_moves
  const { board, komi, userColor, implicitContext } = await _buildSessionBoard(
    db,
    engine,
    gameId,
    branchState.root_move,
    branchState,
    customSetup
  );

  // Load last 3 turns of multi-turn conversation memory for this session
  const recentRows = db.prepare(`
    SELECT turn_no, question, rendered_text, verdict, variations
    FROM qa_turns
    WHERE qa_id = ?
    ORDER BY turn_no DESC
    LIMIT 3
  `).all(qaId).reverse();
  const recentHistory = recentRows.map((r) => ({
    turn_no: r.turn_no,
    question: r.question,
    answer: r.rendered_text,
    verdict: r.verdict,
    variations: (() => {
      try { return JSON.parse(r.variations || '[]'); } catch { return []; }
    })()
  }));

  // 3. Stage 1: Reduce question to Proposition
  branchState.status = 'proposing';
  const reduced = await reduceQuestionToProposition({
    question,
    explicitAnchors: anchors,
    implicitContext,
    recentHistory,
    llmConfig
  });

  if (reduced.status === 'needs_anchor') {
    branchState.status = 'anchoring';
    _saveSessionState(db, qaId, branchState, 'anchoring');
    return {
      ok: true,
      qa_id: qaId,
      status: 'anchoring',
      needs_anchor: true,
      prompt: reduced.prompt,
      branch_state: branchState,
      latency_ms: Date.now() - startMs
    };
  }

  if (reduced.status === 'error') {
    return { ok: false, error: reduced.message };
  }

  const proposition = reduced.proposition;
  branchState.hypothesis = proposition;
  branchState.anchors = proposition.anchors;
  branchState.status = 'evidencing';

  // 4. Stage 2 & 3: Gather deterministic evidence & adjudicate verdict via Verdict Table
  const adjudicated = await gatherEvidenceAndAdjudicate(db, engine, {
    qaId,
    board,
    komi,
    userColor,
    userBaseProfile: user.human_profile,
    proposition,
    visits: 120
  });

  if (adjudicated.needs_anchor) {
    branchState.status = 'anchoring';
    _saveSessionState(db, qaId, branchState, 'anchoring');
    return {
      ok: true,
      qa_id: qaId,
      status: 'anchoring',
      needs_anchor: true,
      prompt: adjudicated.prompt,
      branch_state: branchState,
      latency_ms: Date.now() - startMs
    };
  }

  branchState.verdict = adjudicated.verdict;
  branchState.evidence_ids = adjudicated.evidenceBundle.list.map((e) => e.id);
  branchState.status = 'rendering';

  // 5. Stage 4: Slot-filling Renderer + Anti-Hallucination Validator
  const rendered = await renderExplanation({
    proposition,
    verdict: adjudicated.verdict,
    evidenceBundle: adjudicated.evidenceBundle,
    userFoxRank: user.fox_rank || '12k',
    recentHistory,
    llmConfig
  });

  // Register generated variations into BranchState tree so user can click & follow up on any VAR_k
  const activeNodeExtra = (branchState.nodes[branchState.current_node] && branchState.nodes[branchState.current_node].extra_moves) || [];
  for (const v of rendered.variations || []) {
    branchState.nodes[v.id] = {
      id: v.id,
      parent: branchState.current_node,
      label: v.label,
      extra_moves: [...activeNodeExtra, ...(v.moves || [])]
    };
  }

  branchState.status = 'followup';
  _saveSessionState(db, qaId, branchState, adjudicated.verdict);

  const turnCount = db.prepare('SELECT COUNT(*) as c FROM qa_turns WHERE qa_id = ?').get(qaId).c;
  const turnId = 'qat_' + crypto.randomUUID().slice(0, 10);
  const latencyMs = Date.now() - startMs;

  db.prepare(`
    INSERT INTO qa_turns
    (id, qa_id, turn_no, question, proposition, tool_calls, evidence_ids, verdict,
     template_text, rendered_text, variations, latency_ms, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    turnId,
    qaId,
    turnCount + 1,
    question,
    JSON.stringify(proposition),
    JSON.stringify(adjudicated.toolCalls),
    JSON.stringify(rendered.used_evidence),
    rendered.verdict,
    rendered.template_text,
    rendered.rendered_text,
    JSON.stringify(rendered.variations || []),
    latencyMs,
    now
  );

  // Record misconception into Questions Notebook if detected
  if (adjudicated.misconception_tag) {
    _upsertMisconception(db, {
      userId,
      qaId,
      rawQuestion: question,
      proposition,
      verdict: rendered.verdict,
      tag: adjudicated.misconception_tag,
      now
    });
  }

  // Trigger optional async deep verification (450 visits) without blocking <3.5s first response
  if (typeof onDeepRecheck === 'function' && proposition.claim_type !== 'out_of_scope') {
    setImmediate(async () => {
      try {
        const deepAdj = await gatherEvidenceAndAdjudicate(db, engine, {
          qaId,
          board,
          komi,
          userColor,
          userBaseProfile: user.human_profile,
          proposition,
          visits: 450
        });
        const changed = deepAdj.verdict !== adjudicated.verdict;
        onDeepRecheck({
          qa_id: qaId,
          turn_id: turnId,
          deep_visits: 450,
          verdict_changed: changed,
          new_verdict: deepAdj.verdict,
          note: changed
            ? `后台深算（450 visits）修正结论为: ${deepAdj.verdict}`
            : '后台深算（450 visits）复核完毕，结论与快算完全一致。'
        });
      } catch {
        // Ignore background error
      }
    });
  }

  return {
    ok: true,
    qa_id: qaId,
    turn_id: turnId,
    status: branchState.status,
    title: rendered.title,
    verdict: rendered.verdict,
    answer: rendered.rendered_text,
    template: rendered.template_text,
    variations: rendered.variations || [],
    base_board: {
      stones: board.toInitialStonesObject(),
      to_play: board.toPlay,
      move_no: board.moveNumber,
      last_move: board.history.length > 0 ? board.history[board.history.length - 1].coord : null
    },
    evidence: adjudicated.evidenceBundle.list,
    proposition,
    tool_calls: adjudicated.toolCalls,
    render_source: rendered.source,
    branch_state: branchState,
    latency_ms: latencyMs
  };
}

async function _buildSessionBoard(db, engine, gameId, rootMove, branchState, customSetup) {
  let board;
  let komi = 7.5;
  let userColor = 'B';
  let nextPlayedCoord = null;

  if (customSetup) {
    komi = customSetup.komi ?? 7.5;
    userColor = customSetup.userColor || customSetup.toPlay || 'B';
    board = GoBoard.fromSetup(
      customSetup.initialStones || null,
      customSetup.moves || [],
      customSetup.toPlay || null
    );
    nextPlayedCoord = customSetup.playedCoord || null;
  } else if (gameId) {
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
    if (!game) throw new Error(`对局不存在: ${gameId}`);
    komi = game.komi || 7.5;
    userColor = game.user_color || 'B';

    // When discussing move N ("why is my move 87 bad?"), analyze from move N-1 so move N & AI best are comparable!
    const baseMoveNo = rootMove > 0 ? rootMove - 1 : 0;
    const posBefore = db.prepare(
      'SELECT * FROM positions WHERE game_id = ? AND move_no = ?'
    ).get(gameId, baseMoveNo);
    const posAt = db.prepare(
      'SELECT * FROM positions WHERE game_id = ? AND move_no = ?'
    ).get(gameId, rootMove);

    const movesList = posBefore ? JSON.parse(posBefore.sgf_moves || '[]') : [];
    board = GoBoard.fromSetup(null, movesList, posBefore ? posBefore.to_play : 'B');
    nextPlayedCoord = posAt ? posAt.played_coord : null;
  } else {
    board = new GoBoard();
  }

  // Apply variation branch extra moves if user clicked onto a variation node
  const nodeInfo = branchState.nodes && branchState.nodes[branchState.current_node];
  if (nodeInfo && Array.isArray(nodeInfo.extra_moves) && nodeInfo.extra_moves.length > 0) {
    for (const m of nodeInfo.extra_moves) {
      if (board.isLegal(board.toPlay, m)) {
        board.play(board.toPlay, m);
      }
    }
    nextPlayedCoord = null;
  }

  const quickEval = await engine.analyze({
    board,
    komi,
    visits: 60,
    includeOwnership: false
  });
  const bestCoord = (quickEval.moveInfos && quickEval.moveInfos[0] && quickEval.moveInfos[0].move) || 'PASS';
  const { dragons } = analyzeBoard(board, null);
  const topCandidates = (quickEval.moveInfos || []).slice(0, 3).map((m) => ({
    move: m.move,
    scoreLead: m.scoreLead,
    prior_pct: Math.round((m.prior || 0) * 100)
  }));

  return {
    board,
    komi,
    userColor,
    implicitContext: {
      playedCoord: nextPlayedCoord,
      bestCoord,
      userColor,
      dragons,
      topCandidates
    }
  };
}

function _saveSessionState(db, qaId, branchState, verdict) {
  db.prepare('UPDATE qa_sessions SET state = ?, verdict = ? WHERE id = ?').run(
    JSON.stringify(branchState),
    verdict || branchState.verdict || 'idle',
    qaId
  );
}

function _upsertMisconception(db, { userId, qaId, rawQuestion, proposition, verdict, tag, now }) {
  const existing = db.prepare(
    'SELECT id, recurred_count FROM questions_notebook WHERE user_id = ? AND misconception_tag = ?'
  ).get(userId, tag);

  if (existing) {
    db.prepare(`
      UPDATE questions_notebook
      SET recurred_count = ?, raw_question = ?, qa_id = ?, last_seen = ?
      WHERE id = ?
    `).run(existing.recurred_count + 1, rawQuestion, qaId, now, existing.id);
  } else {
    db.prepare(`
      INSERT INTO questions_notebook
      (id, user_id, qa_id, raw_question, proposition, verdict, misconception_tag, recurred_count, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      'qn_' + crypto.randomUUID().slice(0, 8),
      userId,
      qaId,
      rawQuestion,
      JSON.stringify(proposition),
      verdict,
      tag,
      now
    );
  }
}

module.exports = {
  askQuestionTurn
};
