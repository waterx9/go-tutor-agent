const { GoBoard, coordToXY, SIZE } = require('../go/board');
const { PROFILE_RANKS, getPlusProfile } = require('./katago');

/**
 * Fox Rank <-> humanSL Maximum Log-Likelihood (MLE) Calibrator (Architecture v1.1 §10)
 *
 * Replaces Top-k accuracy (which suffers from sharper entropy bias on strong profiles)
 * with average log-likelihood:
 *   L(p) = (1 / N) * sum_{i=1..N} log max(P_p(m_i | s_i), 1e-6)
 * Filters out first 6 opening corner moves and last 20 small dame/endgame moves.
 */
async function calibrateUserProfile(db, engine, userId = 'user_default', maxGames = 10) {
  const games = db.prepare(`
    SELECT id, user_color, komi, total_moves
    FROM games
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(userId, maxGames);

  if (games.length === 0) {
    const user = db.prepare('SELECT fox_rank, human_profile FROM users WHERE id = ?').get(userId);
    return {
      calibrated: false,
      reason: '暂无已导入的分先棋谱，使用默认校准档位',
      selected_profile: (user && user.human_profile) || 'rank_16k',
      plus2_profile: getPlusProfile((user && user.human_profile) || 'rank_16k', 2),
      samples: 0,
      scores: []
    };
  }

  // Collect user's real played positions across recent games
  const samplePositions = [];
  for (const g of games) {
    const posRows = db.prepare(`
      SELECT move_no, sgf_moves, played_coord, to_play
      FROM positions
      WHERE game_id = ?
      ORDER BY move_no ASC
    `).all(g.id);

    const cutoffEnd = Math.max(12, g.total_moves - 20);
    for (const row of posRows) {
      if (row.move_no <= 6 || row.move_no > cutoffEnd) continue;
      if (row.to_play !== g.user_color || !row.played_coord || row.played_coord === 'PASS') continue;
      samplePositions.push({
        komi: g.komi || 7.5,
        movesBefore: JSON.parse(row.sgf_moves),
        playedCoord: row.played_coord,
        userColor: g.user_color
      });
    }
  }

  // Subsample up to 60 representative moves to keep calibration fast (< 3s)
  const stride = Math.max(1, Math.floor(samplePositions.length / 60));
  const sampled = samplePositions.filter((_, idx) => idx % stride === 0).slice(0, 60);

  if (sampled.length === 0) {
    return {
      calibrated: false,
      reason: '有效中盘样本不足（需超过 8 手）',
      selected_profile: 'rank_16k',
      plus2_profile: 'rank_12k',
      samples: 0,
      scores: []
    };
  }

  const profileLogSums = new Map(PROFILE_RANKS.map((p) => [p, 0]));

  for (const item of sampled) {
    const board = GoBoard.fromSetup(null, item.movesBefore, item.userColor);
    const xy = coordToXY(item.playedCoord);
    for (const profile of PROFILE_RANKS) {
      const res = await engine.analyze({
        board,
        komi: item.komi,
        visits: 2,
        profile,
        includeOwnership: false,
        skipCache: true
      });
      let prob;
      if (Array.isArray(res.policy_grid) && xy && !xy.pass) {
        const rawP = res.policy_grid[xy.y * SIZE + xy.x];
        prob = Number.isFinite(rawP) && rawP > 0 ? Math.max(rawP, 1e-6) : 1e-6;
      } else {
        const hit = (res.moveInfos || []).find((m) => m.move === item.playedCoord);
        prob = hit ? Math.max(hit.prior || 1e-4, 1e-6) : 5e-4;
      }
      profileLogSums.set(profile, profileLogSums.get(profile) + Math.log(prob));
    }
  }

  const now = new Date().toISOString();
  const scores = [];
  let bestProfile = 'rank_16k';
  let bestLL = -Infinity;

  const upsertStmt = db.prepare(`
    INSERT INTO calibration (user_id, profile, avg_log_likelihood, samples, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, profile) DO UPDATE SET
      avg_log_likelihood = excluded.avg_log_likelihood,
      samples = excluded.samples,
      updated_at = excluded.updated_at
  `);

  for (const profile of PROFILE_RANKS) {
    const avgLL = Number((profileLogSums.get(profile) / sampled.length).toFixed(4));
    scores.push({ profile, avg_log_likelihood: avgLL });
    upsertStmt.run(userId, profile, avgLL, sampled.length, now);
    if (avgLL > bestLL) {
      bestLL = avgLL;
      bestProfile = profile;
    }
  }

  db.prepare('UPDATE users SET human_profile = ? WHERE id = ?').run(bestProfile, userId);

  return {
    calibrated: true,
    selected_profile: bestProfile,
    plus2_profile: getPlusProfile(bestProfile, 2),
    plus4_profile: getPlusProfile(bestProfile, 4),
    best_avg_log_likelihood: bestLL,
    samples: sampled.length,
    scores
  };
}

module.exports = {
  calibrateUserProfile
};
