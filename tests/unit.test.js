const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { GoBoard, isValidCoord, sgfToCoord, coordToSgf } = require('../src/go/board');
const { parseFoxSgf } = require('../src/go/sgf');
const { analyzeBoard } = require('../src/go/analyzer');
const { validateRenderedOutput } = require('../src/modules/qa/validator');
const { DATA_DIR } = require('../src/db/schema');

test('GoBoard: coordinate conversion skips I, enforces capture, suicide, ko & zero-liberty setup guard', () => {
  assert.equal(isValidCoord('Q16'), true);
  assert.equal(isValidCoord('T19'), true);
  assert.equal(isValidCoord('I10'), false);
  assert.equal(isValidCoord('A20'), false);
  assert.equal(sgfToCoord('pd'), 'Q16');
  assert.equal(coordToSgf('Q16'), 'pd');

  // Zero-liberty initial stone setup MUST be rejected (prevents zombie stones)
  assert.throws(
    () =>
      GoBoard.fromSetup({
        B: ['D16', 'D14', 'C15', 'E15'],
        W: ['D15']
      }),
    /zero-liberty/i
  );

  // Single stone capture
  const b = new GoBoard();
  b.play('B', 'A2');
  b.play('W', 'A1');
  assert.equal(b.isLegal('W', 'B1'), true);
  const cap = b.play('B', 'B1');
  assert.deepEqual(cap.captured, ['A1']);
  assert.equal(b.get(0, 18), null);
  assert.equal(b.captures.B, 1);

  // Suicide move at A1 is illegal for White
  assert.equal(b.isLegal('W', 'A1'), false);
  assert.throws(() => b.play('W', 'A1'), /suicide/i);

  // Ko rule check: standard cross-shape Ko centered on C2 & D2
  const koBoard = GoBoard.fromSetup({
    B: ['B2', 'C3', 'C1', 'D2'],
    W: ['D3', 'D1', 'E2']
  });
  const koCap = koBoard.play('W', 'C2');
  assert.deepEqual(koCap.captured, ['D2']);
  assert.equal(koBoard.isLegal('B', 'D2'), false);
});

test('Fox SGF Parser: KM[375] -> 7.5, UTF-8/GBK sniffing, multi-branch & handicap guard', () => {
  const samplePath = path.join(DATA_DIR, 'fixtures', 'fox_sample_12k.sgf');
  const rawBuf = fs.readFileSync(samplePath);
  const parsed = parseFoxSgf(rawBuf, 'Player');

  assert.equal(parsed.komi, 7.5);
  assert.equal(parsed.rawKomi, 375);
  assert.equal(parsed.blackRank, '12k');
  assert.equal(parsed.whiteRank, '9k');
  assert.equal(parsed.userColor, 'B');
  assert.equal(parsed.hasTimeData, false);
  assert.equal(parsed.meta.ignoredBranchesCount, 2);
  assert.ok(parsed.meta.strippedCommentsCount >= 60);
  assert.equal(parsed.totalMoves, 78);

  // GBK fallback test
  const prefix = Buffer.from('(;GM[1]SZ[19]RU[Chinese]KM[375]PB[test]BR[10', 'ascii');
  const gbkJi = Buffer.from([0xbc, 0xb6]);
  const mid = Buffer.from(']PW[opp]WR[1', 'ascii');
  const gbkDuan = Buffer.from([0xb6, 0xce]);
  const suffix = Buffer.from('];B[pd];W[dd])', 'ascii');
  const gbkBuf = Buffer.concat([prefix, gbkJi, mid, gbkDuan, suffix]);

  const gbkParsed = parseFoxSgf(gbkBuf);
  assert.equal(gbkParsed.encoding, 'gbk');
  assert.equal(gbkParsed.blackRank, '10k');
  assert.equal(gbkParsed.whiteRank, '1d');
  assert.equal(gbkParsed.komi, 7.5);

  const handicapSgf = '(;GM[1]SZ[19]HA[2]AB[pd][dp];W[dd])';
  assert.throws(
    () => parseFoxSgf(handicapSgf),
    (err) => err.code === 'HANDICAP_UNSUPPORTED'
  );
});

test('BoardAnalyzer: clusters tiger-mouth & one-space jump chains into a single LogicalGroup', () => {
  const board = GoBoard.fromSetup({
    B: ['D16', 'E16', 'C15', 'C13'],
    W: ['Q16']
  });
  const own = new Array(361).fill(0);
  for (let i = 0; i < 361; i++) {
    if (board.grid[i] === 'B') own[i] = 0.9;
    if (board.grid[i] === 'W') own[i] = -0.85;
  }

  const { chains, dragons } = analyzeBoard(board, own);
  assert.equal(chains.length, 4);
  const blackDragons = dragons.filter((d) => d.color === 'B');
  assert.equal(blackDragons.length, 1);
  assert.equal(blackDragons[0].stones_count, 4);
  assert.equal(blackDragons[0].status, 'alive_strong');
  assert.ok(blackDragons[0].cut_points.includes('C14'));
});

test('Validator v1.1: allows Go terms with numbers ("点三三", "拆二", "两只眼") & blocks hallucinations', () => {
  const byId = new Map([
    ['ev_001', { id: 'ev_001', kind: 'region', data: { ownership_sum: 11.2, delta_mu: 4.5 } }]
  ]);
  const allowedCoords = new Set(['Q16', 'R17', 'Q17']);
  const bundle = { byId, allowedCoords };

  const validRes = validateRenderedOutput(
    {
      title: '定式与成空',
      verdict: 'partial',
      used_evidence: ['ev_001'],
      variations: [{ id: 'VAR_1', moves: ['Q16', 'R17', 'Q17'], label: '主变' }],
      template: '白棋点三三后需要两只眼做活，黑在外围三线拆二能围 {{ev_001.ownership_sum}} 目，比次选多 {{ev_001.delta_mu}} 目。'
    },
    bundle
  );
  assert.equal(validRes.ok, true);
  assert.ok(validRes.rendered_text.includes('11.2 目'));

  const bareMetricRes = validateRenderedOutput(
    {
      verdict: 'user_wrong',
      used_evidence: ['ev_001'],
      variations: [],
      template: '这里大约亏 12 目，不能这样下。'
    },
    bundle
  );
  assert.equal(bareMetricRes.ok, false);
  assert.equal(bareMetricRes.reason, 'unslotted_metric_number');

  const badCoordRes = validateRenderedOutput(
    {
      verdict: 'user_wrong',
      used_evidence: ['ev_001'],
      variations: [],
      template: '建议抢占 K10 大场（{{ev_001.ownership_sum}} 目）。'
    },
    bundle
  );
  assert.equal(badCoordRes.ok, false);
  assert.equal(badCoordRes.reason, 'hallucinated_coord');

  const iCoordRes = validateRenderedOutput(
    {
      verdict: 'user_wrong',
      used_evidence: ['ev_001'],
      variations: [],
      template: '下一步走 I10。'
    },
    bundle
  );
  assert.equal(iCoordRes.ok, false);
  assert.equal(iCoordRes.reason, 'illegal_coord_I');

  const l1VarRes = validateRenderedOutput(
    {
      verdict: 'partial',
      used_evidence: ['ev_001'],
      variations: [{ id: 'L1', moves: ['Q16'] }],
      template: '按变化走可得 {{ev_001.ownership_sum}} 目。'
    },
    bundle
  );
  assert.equal(l1VarRes.ok, false);
  assert.equal(l1VarRes.reason, 'invalid_var_id');

  const bannedRes = validateRenderedOutput(
    {
      verdict: 'partial',
      used_evidence: ['ev_001'],
      variations: [],
      template: '这里可以走妖刀定式拿 {{ev_001.ownership_sum}} 目。'
    },
    bundle
  );
  assert.equal(bannedRes.ok, false);
  assert.equal(bannedRes.reason, 'banned_term');
});

test('LLM Integration: key moves & Q&A invoke LLM with Validator hallucination retry & slot grounding', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { startSparringSession, playSparringMove } = require('../src/modules/sparring');
  const { askQuestionTurn } = require('../src/modules/qa/session');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  // Mock LLM that intentionally hallucinates a bare number on attempt 1, then fixes it on retry 2
  let sparringLlmCalls = 0;
  let qaLlmCalls = 0;
  const mockLlmConfig = {
    apiKey: 'mock-key',
    sparringLlmMode: 'key_moves',
    _mockCall: async ({ modelKind, systemPrompt, userPayload }) => {
      if (modelKind === 'fast') {
        qaLlmCalls++;
        return { claim_type: 'conclusion', predicate: 'am_i_behind' };
      }
      // Distinguish sparring key-move call vs Q&A call
      if (userPayload && userPayload.ev_001) {
        sparringLlmCalls++;
        if (sparringLlmCalls === 1) {
          // Deliberate hallucination: unslotted metric number "15 目" -> must be caught by Validator!
          return { template: '这手棋明显亏了 15 目，下得太随手了。' };
        }
        assert.ok(systemPrompt.includes('unslotted_metric_number'), 'Retry prompt must include validator error');
        return {
          template: `关键手复盘：这步 ${userPayload.ev_001.played} 确实过缓，客观亏损 {{ev_001.user_loss}} 目，建议参考 VAR_1 抢占 ${userPayload.ev_001.best_move}，目前净目差 {{ev_001.self_lead}} 目。`
        };
      }
      qaLlmCalls++;
      return {
        title: 'LLM 四维局势精讲',
        verdict: userPayload.verdict,
        used_evidence: ['ev_001'],
        variations: [{ id: 'VAR_1', moves: userPayload.FACTS.ev_001.pv, label: '首选变化' }],
        template: `从四维账单看，当前净目差 {{ev_001.self_lead}} 目（实地差 {{ev_001.territory_diff}} 目，潜力差 {{ev_001.potential_diff}} 目），首选在 ${userPayload.FACTS.ev_001.best_move}。`
      };
    }
  };

  // 1. Key-move sparring test: create a live atari position where ignoring it with A1 causes a clear blunder
  const sess = await startSparringSession(db, engine, { userColor: 'B', opponentProfile: 'rank_14k' });
  // Seed a contact fight into the session so ignoring atari with A1 triggers a clear blunder even in fallback mode
  db.prepare('UPDATE sparring_sessions SET moves = ? WHERE id = ?').run(
    JSON.stringify([
      { moveNo: 1, c: 'B', m: 'D4' }, { moveNo: 2, c: 'W', m: 'D5' },
      { moveNo: 3, c: 'B', m: 'E4' }, { moveNo: 4, c: 'W', m: 'E5' },
      { moveNo: 5, c: 'B', m: 'C4' }, { moveNo: 6, c: 'W', m: 'C5' },
      { moveNo: 7, c: 'B', m: 'F4' }, { moveNo: 8, c: 'W', m: 'B4' },
      { moveNo: 9, c: 'B', m: 'Q16' }, { moveNo: 10, c: 'W', m: 'G4' },
      { moveNo: 11, c: 'B', m: 'Q4' }, { moveNo: 12, c: 'W', m: 'C3' },
      { moveNo: 13, c: 'B', m: 'D16' }, { moveNo: 14, c: 'W', m: 'D3' },
      { moveNo: 15, c: 'B', m: 'R14' }, { moveNo: 16, c: 'W', m: 'E3' }
    ]),
    sess.session_id
  );
  // Black's 4-stone group C4-D4-E4-F4 is now in ATARI (only 1 liberty at F3)! Ignoring it with A1 is a huge blunder!
  const afterBlunder = await playSparringMove(db, engine, {
    sessionId: sess.session_id,
    coord: 'A1',
    llmConfig: mockLlmConfig
  });
  const uTurn = afterBlunder.turns[0];
  assert.ok(sparringLlmCalls >= 2, 'Key move blunder should invoke LLM and retry after hallucination block');
  assert.equal(uTurn.render_source, 'llm_validated');
  assert.ok(uTurn.commentary.includes('关键手复盘'));

  // 2. Q&A test: invokes fast reducer + render LLM and passes Validator
  const qaRes = await askQuestionTurn(db, engine, {
    question: '我现在落后多少目？',
    customSetup: { moves: [{ c: 'B', m: 'Q16' }, { c: 'W', m: 'D16' }], userColor: 'B' },
    llmConfig: mockLlmConfig
  });
  assert.equal(qaRes.ok, true);
  assert.equal(qaRes.render_source, 'llm_validated');
  assert.ok(qaLlmCalls >= 2, 'Q&A should invoke both fast reducer and render LLM');
  assert.ok(qaRes.answer.includes('四维账单'));
});

test('Q&A Perspective Resolution: defaults to userColor even on opponent turn; switches ONLY when explicitly asked', async () => {
  const { resolvePerspective } = require('../src/modules/qa/reducer');
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { askQuestionTurn } = require('../src/modules/qa/session');

  // 1. User plays Black ('B')
  assert.deepEqual(resolvePerspective('现在形势如何？我落后了吗？', 'B'), {
    perspectiveColor: 'B',
    explicitPerspective: false
  });
  // Object mention ("怎么攻击白棋") must STAY user's perspective ('B'), not flip to White!
  assert.deepEqual(resolvePerspective('我怎么攻击白棋这块弱棋？', 'B'), {
    perspectiveColor: 'B',
    explicitPerspective: false
  });
  // Explicit opponent subject -> switches to White ('W')
  assert.deepEqual(resolvePerspective('那么白棋应该如何行棋？', 'B'), {
    perspectiveColor: 'W',
    explicitPerspective: true
  });
  assert.deepEqual(resolvePerspective('对方接下来怎么应？', 'B'), {
    perspectiveColor: 'W',
    explicitPerspective: true
  });

  // 2. User plays Black, but board currently has White to play (after Black move 1 Q16)
  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  const defaultAns = await askQuestionTurn(db, engine, {
    question: '现在局势如何？我领先还是落后？',
    customSetup: { moves: [{ c: 'B', m: 'Q16' }], toPlay: 'W', userColor: 'B' }
  });
  assert.equal(defaultAns.proposition.perspective_color, 'B');
  assert.ok(defaultAns.answer.includes('你（黑方）'), `Expected Black user perspective, got: ${defaultAns.answer}`);
  assert.ok(defaultAns.answer.includes('当前盘面轮到白方行棋'), `Should clarify White to play: ${defaultAns.answer}`);

  // 3. Explicit opponent question on same board -> switches to White perspective
  const oppAns = await askQuestionTurn(db, engine, {
    question: '那么白棋应该如何行棋？现在白棋形势如何？',
    customSetup: { moves: [{ c: 'B', m: 'Q16' }], toPlay: 'W', userColor: 'B' }
  });
  assert.equal(oppAns.proposition.perspective_color, 'W');
  assert.equal(oppAns.proposition.explicit_perspective, true);
  assert.ok(oppAns.answer.includes('白方（对方）'), `Expected White opponent perspective, got: ${oppAns.answer}`);
});

test('8-Dimension Tactical Diff: Tesuji (double_atari, throw_in_snapback, wedge, ladder), Shape Flaws, 9-Zone Swings & Endgame', async () => {
  const {
    detectTesuji,
    simulateLadder,
    detectShapeFlaws,
    computeNineZoneSwings,
    analyzeEndgameMove
  } = require('../src/go/tactical_diff');
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');

  // 1. Double atari (双打吃): two White stones (C5, E5) each with 2 liberties (C4/D5 and E4/D5) sharing D5
  const bDouble = GoBoard.fromSetup({
    B: ['C6', 'E6', 'B5', 'F5'],
    W: ['C5', 'E5']
  }, [], 'B');
  const tDouble = detectTesuji(bDouble, 'B', 'D5');
  assert.ok(tDouble.tags.includes('double_atari'), `Expected double_atari, got: ${tDouble.tags}`);

  // 2. Throw-in snapback (倒扑): W(A18,B18,C18,C19) surrounded by B(A17,B17,C17,D18,D19) has libs A19, B19.
  // B throws in at B19 (1 stone, 1 lib A19) -> if W captures at A19, W(A19,A18,B18,C18,C19) has only 1 lib (B19)!
  const bSnapCanon = GoBoard.fromSetup({
    B: ['A17', 'B17', 'C17', 'D18', 'D19'],
    W: ['A18', 'B18', 'C18', 'C19']
  }, [], 'B');
  const tSnap = detectTesuji(bSnapCanon, 'B', 'B19');
  assert.ok(tSnap.tags.includes('throw_in_snapback'), `Expected throw_in_snapback, got: ${tSnap.tags}`);

  // 3. Wedge (挖)
  const bWedge = GoBoard.fromSetup({
    B: ['D15'],
    W: ['C16', 'E16']
  }, [], 'B');
  const tWedge = detectTesuji(bWedge, 'B', 'D16');
  assert.ok(tWedge.tags.includes('wedge'), `Expected wedge, got: ${tWedge.tags}`);

  // 4. Ladder (征子): W at D15 with B at D16, C15, C14 (so when W runs to D14, W has only 2 libs: E14, D13).
  const bLadderWin = GoBoard.fromSetup({
    B: ['D16', 'C15', 'C14'],
    W: ['D15']
  }, [], 'B');
  const ladWin = simulateLadder(bLadderWin, 'B', 'E15', 60);
  assert.equal(ladWin.is_ladder, true);
  assert.equal(ladWin.result, 'captures');

  // Place a White ladder breaker along the diagonal (G12) so White escapes!
  const bLadderBreak = GoBoard.fromSetup({
    B: ['D16', 'C15', 'C14'],
    W: ['D15', 'G12']
  }, [], 'B');
  const ladBreak = simulateLadder(bLadderBreak, 'B', 'E15', 60);
  assert.equal(ladBreak.result, 'escapes');

  // 5. Empty triangle shape flaw (愚形空三角)
  const bTri = GoBoard.fromSetup({
    B: ['D4', 'E4'],
    W: ['F4']
  }, [], 'B');
  const flaws = detectShapeFlaws(bTri, 'B', 'D5');
  assert.ok(flaws.flaws.includes('empty_triangle'), `Expected empty_triangle, got: ${flaws.flaws}`);

  // 6. 9-Zone ownership swings
  const ownA = new Array(361).fill(0);
  const ownB = new Array(361).fill(0);
  // Make top-left corner (0..5, 0..5) swing +0.5 per point for Black in B vs A
  for (let y = 0; y <= 3; y++) {
    for (let x = 0; x <= 3; x++) {
      ownB[y * 19 + x] = 0.5;
    }
  }
  const swings = computeNineZoneSwings(ownA, ownB, 'B');
  assert.ok(swings.top_swings.some((z) => z.zone === '左上角' && z.delta_mu > 5));

  // 7. Endgame analyzer
  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });
  const bEnd = GoBoard.fromSetup({
    B: ['Q16', 'Q15', 'R15', 'S15'],
    W: ['R16', 'S16', 'P16', 'P17']
  }, [], 'B');
  const eg = await analyzeEndgameMove(engine, bEnd, 'S17', 7.5, 'B');
  assert.ok(eg && typeof eg.endgame_swing_mu === 'number');
  assert.ok(['double_sente', 'sente', 'reverse_sente', 'gote'].includes(eg.endgame_type));
});

test('Q&A Forcing Exchange, Strict Variation Deduplication & Multi-Turn Memory', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { askQuestionTurn } = require('../src/modules/qa/session');
  const { validateRenderedOutput } = require('../src/modules/qa/validator');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  // 1. Validator must reject duplicate VAR_1 and VAR_2
  const dupCheck = validateRenderedOutput(
    {
      verdict: 'agent_right',
      used_evidence: ['ev_001'],
      variations: [
        { id: 'VAR_1', moves: ['Q16', 'D16', 'Q4'], label: 'A' },
        { id: 'VAR_2', moves: ['Q16', 'D16', 'Q4'], label: 'B' }
      ],
      template: '对比 Q16（亏损 {{ev_001.delta_mu}} 目）。'
    },
    {
      byId: new Map([['ev_001', { kind: 'move_compare', data: { delta_mu: 2.5 } }]]),
      allowedCoords: new Set(['Q16', 'D16', 'Q4'])
    }
  );
  assert.equal(dupCheck.ok, false);
  assert.equal(dupCheck.reason, 'duplicate_variations');

  // 2. Forcing exchange question with trial_sequence anchor -> distinct VAR_1 vs VAR_2 + tactical_diff evidence
  const setup = {
    initialStones: {
      B: ['Q16', 'D4', 'Q4', 'F16', 'D14'],
      W: ['D16', 'C14', 'E16', 'D17']
    },
    toPlay: 'B',
    userColor: 'B'
  };
  const turn1 = await askQuestionTurn(db, engine, {
    question: '我觉得可以先在 E15 点刺占点先手便宜再行棋，这样行吗？',
    anchors: [{ kind: 'trial_sequence', moves: ['E15', 'F15'] }],
    customSetup: setup
  });
  assert.equal(turn1.ok, true);
  assert.equal(turn1.proposition.predicate, 'forcing_exchange');
  assert.ok(turn1.evidence.some((e) => e.kind === 'tactical_diff'), 'Should attach 8-dimension tactical_diff evidence');
  assert.ok(turn1.variations.length >= 2, 'Should produce 2 distinct comparison variations');
  assert.notEqual(
    turn1.variations[0].moves.slice(0, 3).join(','),
    turn1.variations[1].moves.slice(0, 3).join(','),
    'VAR_1 and VAR_2 must never be identical'
  );

  // 3. Multi-turn follow-up on same qa_id loads recent history cleanly
  const turn2 = await askQuestionTurn(db, engine, {
    qaId: turn1.qa_id,
    question: '那如果我直接走 Q10 呢？',
    customSetup: setup
  });
  assert.equal(turn2.ok, true);
  assert.equal(turn2.qa_id, turn1.qa_id);
  const turnsInDb = db.prepare('SELECT COUNT(*) as c FROM qa_turns WHERE qa_id = ?').get(turn1.qa_id).c;
  assert.equal(turnsInDb, 2);
});

test('Dim 9 Global Strategy: Moyo Detection, Invasion vs Reduction, Territory vs Influence & Q&A Routing', async () => {
  const {
    detectMoyoZones,
    classifyGlobalStrategy,
    analyzeMoyoAndStrategy
  } = require('../src/go/tactical_diff');
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { askQuestionTurn } = require('../src/modules/qa/session');

  // 1. Synthetic ownership grid: White builds a large moyo on the right side (x=14..18, y=6..12)
  const own = new Array(361).fill(0);
  for (let y = 6; y <= 12; y++) {
    for (let x = 14; x <= 18; x++) {
      own[y * 19 + x] = x >= 16 ? -0.50 : -0.25; // Right side White moyo
    }
  }
  const moyo = detectMoyoZones(own, 'B');
  assert.equal(moyo.opp_moyo_zone, '右边');
  assert.ok(moyo.opp_moyo_pts >= 5);

  // 2. Classify invasion (R10 on 3rd line inside -0.50 White moyo) vs reduction (P10 on 5th line at -0.25 edge)
  const b = GoBoard.fromSetup({
    B: ['D16', 'D4'],
    W: ['Q16', 'Q4', 'Q10']
  }, [], 'B');
  const stInvasion = classifyGlobalStrategy(b, 'R10', 'B', own, []);
  const stReduction = classifyGlobalStrategy(b, 'P10', 'B', own, []);
  assert.equal(stInvasion.type, 'invasion');
  assert.equal(stReduction.type, 'reduction');

  // 3. Analyze invasion vs reduction + territory vs influence trade-off
  const stratRes = analyzeMoyoAndStrategy({
    board: b,
    ownershipGrid: own,
    baseScoreLead: 0,
    komi: 7.5,
    dragons: [],
    perspectiveColor: 'B',
    var1First: 'P10',
    var2First: 'R10',
    billDiff: { territory_diff_mu: 3.5, potential_diff_mu: -4.2, dead_captures_diff_mu: 0 },
    scoreDiffMu: 2.0
  });
  assert.ok(stratRes.invasion_vs_reduction_zh.includes('浅削优于打入'));
  assert.ok(stratRes.territory_vs_influence_zh.includes('取地 vs 取势'));

  // 4. End-to-end Q&A turn for moyo/invasion/reduction/territory-vs-influence
  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });
  const qaRes = await askQuestionTurn(db, engine, {
    question: '对方模样很大，这里应该深入打入还是高位浅削？取地还是取势好？',
    customSetup: {
      initialStones: { B: ['D16', 'D4', 'F4'], W: ['Q16', 'Q4', 'Q10', 'N16'] },
      toPlay: 'B',
      userColor: 'B'
    }
  });
  assert.equal(qaRes.ok, true);
  assert.equal(qaRes.proposition.predicate, 'moyo_invasion_tradeoff');
  const diffEv = qaRes.evidence.find((e) => e.kind === 'tactical_diff');
  assert.ok(diffEv && diffEv.data.moyo_verdict_zh, 'Should include Dim 9 moyo_verdict_zh in tactical_diff');
  assert.ok(qaRes.variations.length >= 2, 'Should output 2 distinct strategy comparison variations');
  assert.notEqual(
    qaRes.variations[0].moves.slice(0, 3).join(','),
    qaRes.variations[1].moves.slice(0, 3).join(',')
  );
});

test('Live Sparring Coach Toggle (coachEnabled: false) & Q&A base_board Rollback Sync', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { startSparringSession, playSparringMove } = require('../src/modules/sparring');
  const { importAndReviewSgf } = require('../src/modules/review');
  const { askQuestionTurn } = require('../src/modules/qa/session');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  // 1. Silent sparring mode (coachEnabled: false)
  const sp = await startSparringSession(db, engine, { userColor: 'B', opponentProfile: 'human_plus2' });
  const afterMove = await playSparringMove(db, engine, {
    sessionId: sp.session_id,
    coord: 'Q16',
    coachEnabled: false
  });
  assert.equal(afterMove.move_no, 2);
  assert.equal(afterMove.turns[0].eval_tag, 'silent');
  assert.equal(afterMove.turns[0].render_source, 'muted');
  assert.equal(afterMove.turns[1].eval_tag, 'silent');

  // 2. Review Q&A base_board rollback: discussing move 2 (W D16) must return base_board at move 1 (without D16, to_play = 'W')
  const sgf = '(;FF[4]GM[1]SZ[19]KM[375]PB[Player]PW[Opp]BR[12k]WR[12k];B[pd];W[dd];B[pp];W[dp])';
  const rev = await importAndReviewSgf(db, engine, { rawSgf: Buffer.from(sgf, 'utf8') });
  const q1 = await askQuestionTurn(db, engine, {
    gameId: rev.game_id,
    moveNo: 2,
    question: '为什么不走其他方向？'
  });
  assert.equal(q1.ok, true);
  assert.ok(q1.base_board, 'Q&A response must include ground-truth base_board');
  assert.equal(q1.base_board.move_no, 1);
  assert.equal(q1.base_board.to_play, 'W');
  assert.ok(!q1.base_board.stones.W.includes('D16'), 'Current played stone D16 must NOT appear on base_board');

  // 3. Follow-up on move 3 with same qa_id must sync root_move to 3 (base_board at move 2)
  const q2 = await askQuestionTurn(db, engine, {
    qaId: q1.qa_id,
    gameId: rev.game_id,
    moveNo: 3,
    question: '那这一手呢？'
  });
  assert.equal(q2.ok, true);
  assert.equal(q2.base_board.move_no, 2);
  assert.equal(q2.base_board.to_play, 'B');
  assert.ok(!q2.base_board.stones.B.includes('Q4'), 'Move 3 stone Q4 must NOT appear on base_board');
});

test('Decoupled Async Coach: AI replies immediately without waiting for coach/LLM, then pushes coach_update', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { startSparringSession, playSparringMove, subscribeCoachUpdates } = require('../src/modules/sparring');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  const sp = await startSparringSession(db, engine, { userColor: 'B', opponentProfile: 'human_plus2' });
  let updatePayload = null;
  const updatePromise = new Promise((resolve) => {
    const unsub = subscribeCoachUpdates(sp.session_id, (payload) => {
      updatePayload = payload;
      unsub();
      resolve(payload);
    });
  });

  // Play with asyncCoach: true -> must return immediately with AI stone already played & pending coach tags
  const immediate = await playSparringMove(db, engine, {
    sessionId: sp.session_id,
    coord: 'Q16',
    coachEnabled: true,
    asyncCoach: true
  });
  assert.equal(immediate.move_no, 2, 'AI reply stone must already be on the board');
  assert.equal(immediate.turns[0].eval_tag, 'analyzing', 'User turn starts as pending analyzing');
  assert.equal(immediate.turns[0].render_source, 'pending');

  // Background coach finishes asynchronously and pushes coach_update
  await updatePromise;
  assert.ok(updatePayload && Array.isArray(updatePayload.turns));
  assert.notEqual(updatePayload.turns[0].eval_tag, 'analyzing');
  assert.notEqual(updatePayload.turns[0].render_source, 'pending');
  assert.ok(updatePayload.turns[0].commentary.length > 5);
});

test('Sparring Training Modes: Middlegame & Endgame Balanced Position Generation + Undo Floor Protection', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { startSparringSession, undoSparringTurn } = require('../src/modules/sparring');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  // 1. Middlegame training mode (user plays Black)
  const mid = await startSparringSession(db, engine, {
    userColor: 'B',
    opponentProfile: 'human_plus2',
    trainingMode: 'middlegame'
  });
  assert.equal(mid.training_mode, 'middlegame');
  assert.ok(mid.move_no >= 44 && mid.move_no <= 60, `Expected 44..60 moves, got ${mid.move_no}`);
  assert.equal(mid.start_move_no, mid.move_no);
  assert.equal(mid.to_play, 'B', 'Should be userColor turn immediately');
  await assert.rejects(
    () => undoSparringTurn(db, engine, mid.session_id),
    /无法继续悔棋/
  );

  // 2. Endgame training mode (user plays White)
  const end = await startSparringSession(db, engine, {
    userColor: 'W',
    opponentProfile: 'human_plus2',
    trainingMode: 'endgame'
  });
  assert.equal(end.training_mode, 'endgame');
  assert.ok(end.move_no >= 120 && end.move_no <= 160, `Expected 120..160 moves, got ${end.move_no}`);
  assert.equal(end.to_play, 'W', 'Should be White user turn immediately');
});

test('Spatial Coherence Guard & Causal Coach Refactoring: never claims distant B repairs cut at A', async () => {
  const { classifyMoveFeature, assessSpatialCoherence } = require('../src/go/features');
  const { analyzeBoard } = require('../src/go/analyzer');

  // Black has two diagonally linked stones D16 & E15 (internal cut points D15 / E16)
  const b = GoBoard.fromSetup({
    B: ['D16', 'E15'],
    W: ['C15', 'F16']
  }, [], 'B');
  const { dragons } = analyzeBoard(b, new Array(361).fill(0));

  // Case 1: Punish hits cut D15, but bestMove is far away at Q4 -> MUST classify as global_tradeoff, NOT local cut repair!
  const featGlobal = classifyMoveFeature({
    moveNo: 40,
    playerColor: 'B',
    playedCoord: 'C4',
    objLoss: 6.5,
    bestMove: 'Q4',
    topCandidates: [{ move: 'Q4' }],
    punishLine: ['D15'],
    boardBefore: b,
    dragonsBefore: dragons,
    dragonsAfter: dragons
  });
  assert.equal(featGlobal.relation, 'global_tradeoff');
  assert.ok(featGlobal.plain.includes('并非直接补此处'));

  const cohGlobal = assessSpatialCoherence('Q4', 'C4', featGlobal, ['D15']);
  assert.equal(cohGlobal.relation, 'global_priority');
  assert.ok(cohGlobal.rule_zh.includes('严禁声称走 Q4 是为了直接补实战处的断点'));

  // Case 2: bestMove is D15 itself (same local area) -> local_repair & local_correction
  const featLocal = classifyMoveFeature({
    moveNo: 40,
    playerColor: 'B',
    playedCoord: 'C4',
    objLoss: 6.5,
    bestMove: 'D15',
    topCandidates: [{ move: 'D15' }],
    punishLine: ['D15'],
    boardBefore: b,
    dragonsBefore: dragons,
    dragonsAfter: dragons
  });
  assert.equal(featLocal.type, '漏断');
  assert.equal(featLocal.relation, 'local_repair');

  const cohLocal = assessSpatialCoherence('D15', 'C4', featLocal, ['D15']);
  assert.equal(cohLocal.relation, 'local_correction');
});

test('Natural-Language Spatial Auto-Resolution: resolves named zones & dragons without nagging needs_anchor', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { askQuestionTurn } = require('../src/modules/qa/session');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  const setup = {
    initialStones: {
      B: ['D16', 'D15', 'E16', 'Q16', 'Q4'],
      W: ['C14', 'E14', 'G3', 'K3', 'M3', 'J4', 'Q10']
    },
    toPlay: 'B',
    userColor: 'B'
  };

  // 1. "左上黑棋大龙有危险" -> auto-resolves top-left Black dragon without needs_anchor!
  const q1 = await askQuestionTurn(db, engine, {
    question: '左上黑棋大龙有危险吗？',
    anchors: [],
    customSetup: setup
  });
  assert.equal(q1.ok, true);
  assert.ok(!q1.needs_anchor, 'Named zone + color dragon question should auto-resolve without needs_anchor');
  assert.equal(q1.proposition.predicate, 'is_alive_or_strong');
  assert.ok(q1.proposition.anchors.some((a) => a.kind === 'group' && a.auto_resolved));

  // 2. "下方白棋全部成空" -> auto-resolves bottom region for White (target_color: 'W') without needs_anchor!
  const q2 = await askQuestionTurn(db, engine, {
    question: '下方白棋全部成空了吗？',
    anchors: [],
    customSetup: setup
  });
  assert.equal(q2.ok, true);
  assert.ok(!q2.needs_anchor, 'Named zone territory question should auto-resolve without needs_anchor');
  assert.equal(q2.proposition.predicate, 'can_make_territory');
  const regEv = q2.evidence.find((e) => e.kind === 'region_stats');
  assert.ok(regEv && regEv.data.region_color === 'W', 'Should evaluate bottom region for White');

  // 3. "右边白棋模样太大应该打入还是浅削？" -> routes to moyo_invasion_tradeoff without needs_anchor!
  const q3 = await askQuestionTurn(db, engine, {
    question: '右边白棋模样太大应该打入还是浅削？',
    anchors: [],
    customSetup: setup
  });
  assert.equal(q3.ok, true);
  assert.ok(!q3.needs_anchor);
  assert.equal(q3.proposition.predicate, 'moyo_invasion_tradeoff');

  // 4. Pure vague deixis with NO zone ("那块棋活了吗？") -> still asks for clarification
  const q4 = await askQuestionTurn(db, engine, {
    question: '那块棋活了吗？',
    anchors: [],
    customSetup: setup
  });
  assert.equal(q4.ok, true);
  assert.equal(q4.needs_anchor, true);

  // 5. Exact board from user's uploaded corner/outside split diagram:
  //    Inside corner Black (4 stones): D18, E18, D17, D16
  //    Outside Black (5 stones): E15, F16, F15, F14, F13 (+ G17, D12)
  //    White wall separating them: F18, E17, E16, C15, D15, G16, E14, E13, E12, D11
  const cornerSplitSetup = {
    initialStones: {
      B: ['D18', 'E18', 'D17', 'D16', 'E15', 'F16', 'F15', 'F14', 'F13', 'G17', 'D12'],
      W: ['F18', 'E17', 'E16', 'C15', 'D15', 'G16', 'E14', 'E13', 'E12', 'D11']
    },
    toPlay: 'B',
    userColor: 'B'
  };

  // "我认为角部大龙不安定" -> MUST pick the 4-stone INSIDE corner Black dragon, NOT the 5-stone outside dragon!
  const qInner = await askQuestionTurn(db, engine, {
    question: '我认为角部大龙不安定',
    anchors: [],
    customSetup: cornerSplitSetup
  });
  assert.equal(qInner.ok, true);
  assert.ok(!qInner.needs_anchor, 'Generic "角部大龙不安定" must auto-resolve without needs_anchor');
  assert.equal(qInner.proposition.predicate, 'is_alive_or_strong');
  const innerGroupAnchor = qInner.proposition.anchors.find((a) => a.kind === 'group');
  assert.ok(innerGroupAnchor, 'Should resolve a group anchor');
  assert.ok(['D18', 'E18', 'D17', 'D16'].includes(innerGroupAnchor.point), `Expected inside-corner stone, got ${innerGroupAnchor.point}`);
  assert.equal(innerGroupAnchor.position_role, '角部内侧');

  // "角部外围的黑棋大龙安全吗？" -> MUST pick the outside Black dragon (G17 + E15/F16/F15/F14/F13)!
  const qOuter = await askQuestionTurn(db, engine, {
    question: '角部外围的黑棋大龙安全吗？',
    anchors: [],
    customSetup: cornerSplitSetup
  });
  assert.equal(qOuter.ok, true);
  assert.equal(qOuter.proposition.predicate, 'is_alive_or_strong');
  const outerGroupAnchor = qOuter.proposition.anchors.find((a) => a.kind === 'group');
  assert.ok(outerGroupAnchor);
  assert.ok(
    ['G17', 'E15', 'F16', 'F15', 'F14', 'F13'].includes(outerGroupAnchor.point),
    `Expected outside dragon stone, got ${outerGroupAnchor.point}`
  );
  assert.equal(outerGroupAnchor.position_role, '角部外围');
});

test('Multi-Tool Intent Decomposer & Counterfactual Fear Verifier: handles compound worry + tenuki questions', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { askQuestionTurn } = require('../src/modules/qa/session');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  const cornerSplitSetup = {
    initialStones: {
      B: ['D18', 'E18', 'D17', 'D16', 'E15', 'F16', 'F15', 'F14', 'F13', 'G17', 'D12'],
      W: ['F18', 'E17', 'E16', 'C15', 'D15', 'G16', 'E14', 'E13', 'E12', 'D11']
    },
    toPlay: 'B',
    userColor: 'B'
  };

  // Compound question combining dragon worry ("怕角部大龙不安定") + tenuki comparison ("不补直接抢大场会怎样")
  const res = await askQuestionTurn(db, engine, {
    question: '我怕角部大龙不安定，如果不补直接脱先抢右边大场会怎样？',
    anchors: [],
    customSetup: cornerSplitSetup
  });
  assert.equal(res.ok, true);
  assert.ok(!res.needs_anchor);
  assert.ok(
    res.proposition.secondary_tools && res.proposition.secondary_tools.some((t) => t.tool === 'verify_tenuki_fear'),
    'Should automatically schedule verify_tenuki_fear secondary tool'
  );
  const fearEv = res.evidence.find((e) => e.kind === 'tenuki_fear_check');
  assert.ok(fearEv && typeof fearEv.data.tenuki_ownership_pct === 'number', 'Should attach tenuki_fear_check evidence');
  assert.ok(res.answer.includes('担忧核验'), `Expected rendered answer to include fear verification, got: ${res.answer}`);
});

test('Review Per-Move Commentary: getGamePositionDetail & generateReviewMoveLlmCommentary return structured move commentary', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { importAndReviewSgf, getGamePositionDetail, generateReviewMoveLlmCommentary } = require('../src/modules/review');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  const sampleSgf = '(;GM[1]FF[4]SZ[19]KM[7.5]PB[Player]PW[Opp]BR[12k]WR[12k]RE[B+R];B[pd];W[dp];B[pp];W[dd];B[fq];W[cn])';
  const report = await importAndReviewSgf(db, engine, { rawSgf: sampleSgf });

  const pos0 = await getGamePositionDetail(db, engine, report.game_id, 0);
  assert.ok(pos0.move_commentary);
  assert.equal(pos0.move_commentary.eval_tag, 'opening');
  assert.ok(pos0.move_commentary.commentary.length > 0);

  const pos3 = await getGamePositionDetail(db, engine, report.game_id, 3);
  assert.ok(pos3.move_commentary);
  assert.equal(pos3.move_commentary.move_no, 3);
  assert.equal(pos3.move_commentary.color, 'B');
  assert.equal(pos3.move_commentary.coord, 'Q4');
  assert.ok(['good', 'inaccuracy', 'blunder'].includes(pos3.move_commentary.eval_tag));
  assert.equal(typeof pos3.move_commentary.winrate_delta_pct, 'number');
  assert.equal(typeof pos3.move_commentary.obj_loss, 'number');
  assert.ok(Array.isArray(pos3.move_commentary.best_line));
  assert.ok(pos3.move_commentary.commentary.includes('第 3 手'));

  // Without LLM key, generateReviewMoveLlmCommentary gracefully returns deterministic commentary
  const fallback = await generateReviewMoveLlmCommentary(db, engine, report.game_id, 3, null);
  assert.equal(fallback.move_no, 3);
  assert.equal(fallback.source, 'rule_engine');
});

test('Joseki Lab Free-Play Opening Study: alternating Black/White moves, winrate delta, commentary & legality', async () => {
  const { initDatabase } = require('../src/db/schema');
  const { KataGoEngine } = require('../src/engine/katago');
  const { analyzeStudyPosition } = require('../src/modules/joseki');

  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  // Move 0: empty 19x19 opening board
  const root = await analyzeStudyPosition(db, engine, { moves: [], komi: 7.5 });
  assert.equal(root.move_no, 0);
  assert.equal(root.to_play, 'B');
  assert.equal(root.move_commentary.eval_tag, 'opening');
  assert.equal(typeof root.winrate_black, 'number');

  // Alternating Black & White opening moves
  const after2 = await analyzeStudyPosition(db, engine, {
    moves: [
      { c: 'B', m: 'Q16' },
      { c: 'W', m: 'D4' }
    ],
    komi: 7.5
  });
  assert.equal(after2.move_no, 2);
  assert.equal(after2.to_play, 'B');
  assert.equal(after2.last_color, 'W');
  assert.equal(after2.last_move, 'D4');
  assert.equal(typeof after2.played_winrate_delta_pct, 'number');
  assert.equal(typeof after2.move_commentary.obj_loss, 'number');
  assert.ok(['good', 'inaccuracy', 'blunder'].includes(after2.move_commentary.eval_tag));
  assert.ok(after2.move_commentary.commentary.includes('第 2 手'));

  // Rejects illegal duplicate stone
  await assert.rejects(
    () => analyzeStudyPosition(db, engine, {
      moves: [
        { c: 'B', m: 'Q16' },
        { c: 'W', m: 'Q16' }
      ]
    }),
    /非法落子/
  );
});
