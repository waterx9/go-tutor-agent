const crypto = require('node:crypto');

/**
 * Weekly Report & Questions Notebook Aggregator
 * Clusters 7-day game review blunders, KataGo live sparring performance, and top recurring misconceptions.
 */
function generateWeeklyReport(db, userId = 'user_default') {
  const sinceIso = new Date(Date.now() - 7 * 86400 * 1000).toISOString();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

  const games = db.prepare(`
    SELECT id, source, result, user_color, black_rank, white_rank, played_at, review_report, created_at
    FROM games
    WHERE user_id = ? AND created_at >= ?
    ORDER BY created_at ASC
  `).all(userId, sinceIso);

  const issueStats = new Map();
  let totalBlunders = 0;
  let avgLossAcc = 0;
  let josekiHitGames = 0;
  const gameTrend = [];

  for (const g of games) {
    const rep = g.review_report ? JSON.parse(g.review_report) : null;
    if (!rep) continue;
    totalBlunders += rep.summary.big_blunders || 0;
    avgLossAcc += rep.summary.avg_loss || 0;
    if ((rep.summary.joseki_hits_count || 0) > 0) josekiHitGames++;

    gameTrend.push({
      game_id: g.id,
      source: g.source,
      played_at: g.played_at,
      result: g.result,
      rank: g.user_color === 'B' ? g.black_rank : g.white_rank,
      big_blunders: rep.summary.big_blunders,
      avg_loss: rep.summary.avg_loss
    });

    for (const pt of rep.points || []) {
      const cur = issueStats.get(pt.type) || { type: pt.type, count: 0, total_loss: 0, total_prac_loss: 0 };
      cur.count += 1;
      cur.total_loss += pt.obj_loss || pt.loss || 0;
      cur.total_prac_loss += pt.prac_loss || pt.loss || 0;
      issueStats.set(pt.type, cur);
    }
  }

  // Live sparring turns in the last 7 days
  const sparringSessions = db.prepare(`
    SELECT id, user_color, opponent_profile, status, result
    FROM sparring_sessions
    WHERE user_id = ? AND created_at >= ?
  `).all(userId, sinceIso);

  const userTurns = db.prepare(`
    SELECT t.obj_loss, t.eval_tag, t.feature_type
    FROM sparring_turns t
    JOIN sparring_sessions s ON s.id = t.session_id
    WHERE s.user_id = ? AND t.actor = 'user' AND t.created_at >= ?
  `).all(userId, sinceIso);

  let goodMovesCnt = 0;
  let brilliantCnt = 0;
  let sparringLossSum = 0;
  for (const ut of userTurns) {
    sparringLossSum += ut.obj_loss || 0;
    if (ut.eval_tag === 'good' || ut.eval_tag === 'brilliant') goodMovesCnt++;
    if (ut.eval_tag === 'brilliant') brilliantCnt++;
    if (ut.feature_type) {
      const cur = issueStats.get(ut.feature_type) || {
        type: ut.feature_type,
        count: 0,
        total_loss: 0,
        total_prac_loss: 0
      };
      cur.count += 1;
      cur.total_loss += ut.obj_loss || 0;
      cur.total_prac_loss += ut.obj_loss || 0;
      issueStats.set(ut.feature_type, cur);
    }
  }

  let sparringWins = 0;
  let sparringFinished = 0;
  for (const s of sparringSessions) {
    if (s.status === 'finished' && s.result) {
      sparringFinished++;
      if (s.result.startsWith(s.user_color + '+')) sparringWins++;
    }
  }

  const issueClusters = Array.from(issueStats.values())
    .map((x) => ({
      type: x.type,
      count: x.count,
      avg_obj_loss: Number((x.total_loss / x.count).toFixed(1)),
      avg_prac_loss: Number((x.total_prac_loss / x.count).toFixed(1))
    }))
    .sort((a, b) => b.count * b.avg_obj_loss - a.count * a.avg_obj_loss);

  const misconceptions = db.prepare(`
    SELECT misconception_tag, SUM(recurred_count) as total_count, MAX(raw_question) as example_question
    FROM questions_notebook
    WHERE user_id = ?
    GROUP BY misconception_tag
    ORDER BY total_count DESC
    LIMIT 5
  `).all(userId);

  const now = new Date();
  const weekNum = Math.ceil(((now - new Date(now.getFullYear(), 0, 1)) / 86400000 + 1) / 7);
  const period = `${now.getFullYear()}-W${String(weekNum).padStart(2, '0')}`;

  const payload = {
    period,
    user: {
      name: (user && user.name) || 'Player',
      fox_rank: (user && user.fox_rank) || '12k',
      calibrated_profile: (user && user.human_profile) || 'rank_16k'
    },
    games_reviewed: games.length,
    avg_move_loss: games.length > 0 ? Number((avgLossAcc / games.length).toFixed(2)) : 0,
    total_big_blunders: totalBlunders,
    joseki_hit_rate: games.length > 0 ? Number((josekiHitGames / games.length).toFixed(2)) : 0,
    issue_clusters: issueClusters,
    sparring_stats: {
      sessions_count: sparringSessions.length,
      finished_count: sparringFinished,
      win_rate: sparringFinished > 0 ? Number((sparringWins / sparringFinished).toFixed(2)) : 0,
      moves_played: userTurns.length,
      good_move_rate: userTurns.length > 0 ? Number((goodMovesCnt / userTurns.length).toFixed(2)) : 0,
      brilliant_moves: brilliantCnt,
      avg_turn_loss: userTurns.length > 0 ? Number((sparringLossSum / userTurns.length).toFixed(2)) : 0
    },
    top_misconceptions: misconceptions,
    game_trend: gameTrend,
    focus_advice: buildWeeklyAdvice(issueClusters, sparringSessions.length, userTurns.length, goodMovesCnt)
  };

  const reportId = 'rep_' + crypto.randomUUID().slice(0, 8);
  db.prepare(
    'INSERT INTO reports (id, user_id, period, payload, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(reportId, userId, period, JSON.stringify(payload), now.toISOString());

  return { id: reportId, ...payload };
}

function buildWeeklyAdvice(clusters, sparringSessionsCnt, movesCnt, goodCnt) {
  const tips = [];
  if (clusters.length > 0) {
    const top = clusters[0];
    tips.push(`本周头号失分点为「${top.type}」（累计 ${top.count} 次，场均亏 ${top.avg_obj_loss} 目），在对弈跟盘时遇到接触战请多核查己方棋串断点与气数。`);
  } else {
    tips.push('本周尚未累计失误样本，建议开启一局「KataGo 拟人对弈」或导入 2–3 盘野狐棋谱。');
  }
  if (sparringSessionsCnt === 0) {
    tips.push('建议每日与高于自身 2 档（human_plus2）的拟人 KataGo 慢下 1 局，开启实时教练点评并善用「悔棋重下」即时修正大勺。');
  } else if (movesCnt > 0 && goodCnt / movesCnt >= 0.65) {
    tips.push(`近期对弈好手率达 ${Math.round((goodCnt / movesCnt) * 100)}%，发挥非常扎实，可将陪练对手段位上调 2 级挑战更高强度！`);
  }
  return tips;
}

module.exports = {
  generateWeeklyReport
};
