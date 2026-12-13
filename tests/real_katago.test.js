const test = require('node:test');
const assert = require('node:assert/strict');
const { initDatabase } = require('../src/db/schema');
const { KataGoEngine } = require('../src/engine/katago');
const { GoBoard } = require('../src/go/board');
const {
  startSparringSession,
  playSparringMove,
  getSparringHint,
  getSparringBoardAtMove
} = require('../src/modules/sparring');

test('Live KataGo v1.18.1 GPU Dual-Model Sparring & Real-Time Coach Verification', async () => {
  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: false });

  try {
    const initStatus = engine.getStatus();
    assert.equal(initStatus.mode, 'katago_gpu', 'Should attach real KataGo GPU process');
    assert.equal(initStatus.has_human_model, true, 'Should load -human-model humanv0');

    // 1. Warmup & Benchmark 120 visits latency on GPU
    const board = GoBoard.fromSetup(null, [
      { c: 'B', m: 'Q16' },
      { c: 'W', m: 'D16' },
      { c: 'B', m: 'Q3' },
      { c: 'W', m: 'D4' }
    ]);
    await engine.analyze({ board, komi: 7.5, visits: 20, profile: 'objective', skipCache: true });

    const t0 = Date.now();
    const obj120 = await engine.analyze({
      board,
      komi: 7.5,
      visits: 120,
      profile: 'objective',
      skipCache: true
    });
    const elapsed120 = Date.now() - t0;
    console.log(`[Live GPU Benchmark] 19x19 120 visits: ${elapsed120}ms | Top: ${obj120.moveInfos[0].move} | scoreLead: ${obj120.scoreLead}`);
    assert.ok(elapsed120 < 3000, `Expected < 3000ms, got ${elapsed120}ms`);

    // 2. Live Human-like Sparring against rank_14k KataGo with Real-Time Coach Commentary
    const sess = await startSparringSession(db, engine, {
      userColor: 'B',
      opponentProfile: 'rank_14k'
    });
    assert.equal(sess.status, 'playing');

    // Move 1: Good opening move Q16 -> Coach should praise & AI replies human-like
    const turn1 = await playSparringMove(db, engine, {
      sessionId: sess.session_id,
      coord: 'Q16'
    });
    assert.equal(turn1.move_no, 2);
    const u1 = turn1.turns[0];
    const a1 = turn1.turns[1];
    console.log(`[Live Sparring Move 1 (Good Q16)] Tag=${u1.eval_tag} | Loss=${u1.obj_loss} | Coach: ${u1.commentary}`);
    console.log(`[Live Sparring Move 2 (AI ${a1.coord})] OppAlert=${a1.opportunity_alert} | Coach: ${a1.commentary}`);
    assert.ok(['good', 'brilliant'].includes(u1.eval_tag), `Q16 should be rated good/brilliant, got ${u1.eval_tag}`);
    assert.notEqual(a1.coord, 'PASS');

    // Move 3: Intentional blunder at A1 (1-1 corner!) -> Coach MUST catch loss and provide best variation
    const turn2 = await playSparringMove(db, engine, {
      sessionId: sess.session_id,
      coord: 'A1'
    });
    const u2 = turn2.turns[2];
    console.log(`[Live Sparring Move 3 (Blunder A1)] Tag=${u2.eval_tag} | Loss=${u2.obj_loss} | Best=${u2.best_move} | PV(${u2.best_variation.length} moves)=${u2.best_variation.join('->')}`);
    assert.ok(u2.obj_loss >= 3.0, `A1 on move 3 should incur >= 3.0 mu loss, got ${u2.obj_loss}`);
    assert.ok(['inaccuracy', 'blunder'].includes(u2.eval_tag));
    assert.ok(u2.best_variation.length >= 10, `Expected extended PV >= 10 moves, got ${u2.best_variation.length}`);

    // Verify historical board rollback before move 3 does NOT include blunder stone 'A1'
    const snapBeforeBlunder = getSparringBoardAtMove(db, sess.session_id, u2.move_no - 1);
    assert.equal(snapBeforeBlunder.move_no, 2);
    assert.equal(snapBeforeBlunder.stones.B.includes('A1'), false, 'Blunder stone A1 must NOT be on rollback base board');

    // 3. Progressive Coach Hints on live sparring board
    const h1 = await getSparringHint(db, engine, { sessionId: sess.session_id, level: 1 });
    const h2 = await getSparringHint(db, engine, { sessionId: sess.session_id, level: 2 });
    console.log(`[Live Hint L1] ${h1.hint}`);
    console.log(`[Live Hint L2 (${h2.pv.length} moves)] ${h2.hint}`);
    assert.equal(h1.level, 1);
    assert.equal(h2.level, 2);
    assert.ok(h2.ai_best && h2.human_recommend);
    assert.ok(h2.pv.length >= 10, `Expected hint L2 PV >= 10 moves, got ${h2.pv.length}`);
  } finally {
    engine.shutdown();
  }
});
