const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppServer } = require('../src/server');
const { runGoldenSet } = require('./golden_set');

test('Golden Set 25-case anti-hallucination release gate passes 100%', async () => {
  await runGoldenSet();
});

test('E2E Full Journey: Live Sparring & Real-Time Coach -> Inline Q&A -> Save to Review -> Fox SGF -> Joseki -> Calibration -> Weekly Report', async () => {
  const { server, engine } = createAppServer({
    dbPath: ':memory:',
    engineOptions: { forceFallback: true }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Check status (tsumego counts removed, sparring_sessions active)
    const stRes = await fetch(`${base}/api/status`).then((r) => r.json());
    assert.equal(stRes.ok, true);
    assert.equal(stRes.user.fox_rank, '12k');
    assert.equal(stRes.counts.sparring_sessions, 0);
    assert.ok(stRes.counts.joseki >= 10);

    // 1b. Security: verify cross-origin CSRF request is rejected with 403
    const csrfRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ fox_rank: '9d' })
    });
    assert.equal(csrfRes.status, 403);

    // 1c. Rank selector validation & automatic humanSL profile adaptation
    const badRankRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fox_rank: '25k' })
    });
    assert.equal(badRankRes.status, 400);

    const upRankRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '棋友A', fox_rank: '3d' })
    }).then((r) => r.json());
    assert.equal(upRankRes.ok, true);
    assert.equal(upRankRes.user.fox_rank, '3d');
    assert.equal(upRankRes.user.human_profile, 'rank_2k');
    assert.equal(upRankRes.user.plus2_profile, 'rank_2d');

    // Restore back to 12k for downstream checks
    await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Player', fox_rank: '12k' })
    });

    // 2. Start Live Sparring as Black vs human_plus2
    const startRes = await fetch(`${base}/api/sparring/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_color: 'B', opponent_profile: 'human_plus2' })
    }).then((r) => r.json());
    assert.equal(startRes.ok, true);
    const sid = startRes.session.session_id;
    assert.equal(startRes.session.status, 'playing');
    assert.equal(startRes.session.move_no, 0);

    // 3. Play Move 1 over SSE stream & verify real-time coach commentary + AI reply
    const moveSse = await fetch(`${base}/api/sparring/${sid}/move/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ coord: 'Q16' })
    });
    assert.equal(moveSse.status, 200);
    const moveSseText = await moveSse.text();
    assert.ok(moveSseText.includes('event: stage'));
    assert.ok(moveSseText.includes('event: result'));

    // Play Move 3 (REST)
    const move3 = await fetch(`${base}/api/sparring/${sid}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ coord: 'D4' })
    }).then((r) => r.json());
    assert.equal(move3.ok, true);
    assert.equal(move3.session.move_no, 4);
    assert.equal(move3.session.turns.length, 4);

    // 4. Two-tier Progressive Coach Hints (Level 1 non-spoiler direction + Level 2 concrete candidates)
    const hint1 = await fetch(`${base}/api/sparring/${sid}/hint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 1 })
    }).then((r) => r.json());
    assert.equal(hint1.ok, true);
    assert.equal(hint1.hint.level, 1);
    assert.ok(hint1.hint.zone);

    const hint2 = await fetch(`${base}/api/sparring/${sid}/hint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 2 })
    }).then((r) => r.json());
    assert.equal(hint2.ok, true);
    assert.equal(hint2.hint.level, 2);
    assert.ok(hint2.hint.ai_best);

    // 5. Inline Q&A directly on active live sparring board
    const inlineQa = await fetch(`${base}/api/qa/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sparring_id: sid,
        question: '我目前落后多少目？拆一下四维目数账单。',
        anchors: []
      })
    }).then((r) => r.json());
    assert.equal(inlineQa.ok, true);
    assert.ok(inlineQa.answer.includes('目'));

    // 6. Undo last round (rolls back from move 4 to move 2)
    const undoRes = await fetch(`${base}/api/sparring/${sid}/undo`, {
      method: 'POST',
      body: '{}'
    }).then((r) => r.json());
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.session.move_no, 2);

    // Play again to reach 4 moves, finish by scoring & save into Review Library
    await fetch(`${base}/api/sparring/${sid}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ coord: 'Q4' })
    });
    const finRes = await fetch(`${base}/api/sparring/${sid}/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'score' })
    }).then((r) => r.json());
    assert.equal(finRes.ok, true);
    assert.equal(finRes.session.status, 'finished');
    assert.ok(finRes.session.result);

    const savedRep = await fetch(`${base}/api/sparring/${sid}/save-review`, {
      method: 'POST',
      body: '{}'
    }).then((r) => r.json());
    assert.equal(savedRep.ok, true);
    assert.equal(savedRep.report.total_moves, 4);

    // 7. Import & dual-perspective review of built-in Fox 12k sample SGF
    const revRes = await fetch(`${base}/api/review/demo`, { method: 'POST', body: '{}' }).then((r) => r.json());
    assert.equal(revRes.ok, true);
    assert.equal(revRes.report.komi, 7.5);
    assert.equal(revRes.report.total_moves, 78);

    // 8. Joseki recall & punish demo
    const recallRes = await fetch(`${base}/api/joseki/j01_star_33/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moves: ['Q16', 'R17', 'Q17', 'R16', 'Q15', 'S15'] })
    }).then((r) => r.json());
    assert.equal(recallRes.ok, true);
    assert.equal(recallRes.result.passed, true);

    // 9. Run MLE Calibration & Weekly Report (with sparring_stats!)
    const calRes = await fetch(`${base}/api/calibration/run`, { method: 'POST', body: '{}' }).then((r) => r.json());
    assert.equal(calRes.ok, true);
    assert.equal(calRes.calibration.calibrated, true);

    const weeklyRes = await fetch(`${base}/api/report/weekly`).then((r) => r.json());
    assert.equal(weeklyRes.ok, true);
    assert.equal(weeklyRes.report.sparring_stats.sessions_count, 1);
    assert.equal(weeklyRes.report.sparring_stats.finished_count, 1);
    assert.ok(weeklyRes.report.games_reviewed >= 2);
  } finally {
    engine.shutdown();
    await new Promise((resolve) => server.close(resolve));
  }
});
