const { validateRenderedOutput } = require('./validator');
const { callLlmJson } = require('../../engine/llm');

/**
 * Stage 4: Slot-Based Explanation Renderer with Validator Retry & Deterministic Fallback
 * (Architecture v1.1 §9 & §10)
 *
 * Guarantees:
 * - Every metric number comes from {{ev_xxx.field}}
 * - Every variation ID uses VAR_1 / VAR_2 and is strictly deduplicated
 * - 3-part pro coach structure (150-300 chars) grounded in 8-dimension Tactical Diff
 * - If external LLM is configured and fails Validator, retries once with validator feedback,
 *   then degrades cleanly to deterministic slot template (never emits unverified text).
 */
async function renderExplanation({
  proposition,
  verdict,
  evidenceBundle,
  userFoxRank = '12k',
  recentHistory = [],
  llmConfig = null
}) {
  if (proposition.claim_type === 'out_of_scope') {
    const out = {
      title: '超出本局证据与当前阶段范围',
      verdict: 'unknown',
      used_evidence: [],
      variations: [],
      template: '这个问题超出了当前棋局的引擎证据范围（或属于 1d 以下暂不建议死背的超纲复杂套路）。建议把精力集中在本局的断点、死活与大场得失上。'
    };
    const v = validateRenderedOutput(out, evidenceBundle);
    return { ...v, title: out.title, verdict: 'unknown', source: 'deterministic_guard' };
  }

  if (verdict === 'unknown' || evidenceBundle.byId.size === 0) {
    const out = {
      title: '当前证据不足',
      verdict: 'unknown',
      used_evidence: [],
      variations: [],
      template: '当前局面缺少足够的锚点或引擎证据，暂时无法下定论（insufficient_evidence）。请点击具体棋块或框选目标区域后再试。'
    };
    const v = validateRenderedOutput(out, evidenceBundle);
    return { ...v, title: out.title, verdict: 'unknown', source: 'deterministic_guard' };
  }

  // Try external LLM if API key is configured (max 1 retry on Validator failure)
  if (llmConfig && llmConfig.apiKey) {
    let lastFailDetail = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const candidateJson = await callLlmSlotRenderer({
          proposition,
          verdict,
          evidenceBundle,
          userFoxRank,
          recentHistory,
          llmConfig,
          retryError: lastFailDetail
        });
        const check = validateRenderedOutput(candidateJson, evidenceBundle);
        if (check.ok) {
          const fullVars = _ensureFullVariationPvs(check.variations, evidenceBundle);
          return {
            ...check,
            rendered_text: _humanizeInternalIds(check.rendered_text, evidenceBundle),
            variations: fullVars,
            title: _humanizeInternalIds(candidateJson.title || '局面解析', evidenceBundle),
            verdict,
            source: 'llm_validated'
          };
        }
        lastFailDetail = `${check.reason}: ${check.detail}`;
      } catch (err) {
        lastFailDetail = err.message;
      }
    }
  }

  // Deterministic Slot-Template Renderer (100% Validator-compliant, zero latency overhead)
  const detJson = buildDeterministicSlotOutput(proposition, verdict, evidenceBundle);
  const extraClause = _buildMultiToolSlotSuffix(evidenceBundle);
  if (extraClause.text) {
    detJson.template = `${detJson.template} ${extraClause.text}`;
    detJson.used_evidence = Array.from(new Set([...(detJson.used_evidence || []), ...extraClause.evIds]));
  }
  const check = validateRenderedOutput(detJson, evidenceBundle);
  if (!check.ok) {
    return {
      ok: true,
      title: '引擎原始证据数据',
      verdict,
      rendered_text: '文字渲染未通过断言门禁，已降级为纯引擎证据与变化图展示。',
      template_text: '',
      used_evidence: evidenceBundle.list.map((e) => e.id),
      variations: [],
      source: 'degraded_data_only'
    };
  }

  return {
    ...check,
    variations: _deduplicateVariations(check.variations),
    title: detJson.title,
    verdict,
    source: 'deterministic_slot'
  };
}

function _humanizeInternalIds(text, evidenceBundle) {
  if (!text) return text;
  const map = new Map();
  for (const ev of (evidenceBundle && evidenceBundle.byId ? evidenceBundle.byId.values() : [])) {
    const d = ev.data || {};
    if (d.dragon_id && d.dragon_name_zh) {
      map.set(d.dragon_id, d.dragon_name_zh);
    }
  }
  return String(text).replace(/\b[DC]_[BW]_\d+\b/g, (id) => {
    if (map.has(id)) return map.get(id);
    const side = id.includes('_B_') ? '黑棋' : '白棋';
    return `该${side}棋块`;
  });
}

function _stripInternalDragonId(data) {
  if (!data || typeof data !== 'object') return data;
  const copy = { ...data };
  delete copy.dragon_id;
  return copy;
}

function _findEvByKind(evidenceBundle, kind) {
  for (const ev of evidenceBundle.byId.values()) {
    if (ev.kind === kind) return ev;
  }
  return null;
}

function _buildMultiToolSlotSuffix(evidenceBundle) {
  const parts = [];
  const evIds = [];
  for (const ev of evidenceBundle.byId.values()) {
    const d = ev.data || {};
    if (ev.kind === 'tenuki_fear_check') {
      evIds.push(ev.id);
      if (d.fear_justified) {
        parts.push(
          `【担忧核验】若脱先走 ${d.tenuki_move}，对手紧逼 ${d.opp_reply_after_tenuki} 后该棋块（${d.label}）仍处于「${d.tenuki_status_zh}」（存活归属率仅 {{${ev.id}.tenuki_ownership_pct}}%），你的担忧有充分依据。`
        );
      } else {
        parts.push(
          `【担忧核验】即使脱先走 ${d.tenuki_move}，该棋块（${d.label}）依然保持「${d.tenuki_status_zh}」（存活归属率 {{${ev.id}.tenuki_ownership_pct}}%），你担心的被杀/被断风险并不成立。`
        );
      }
    } else if (ev.kind === 'extra_dragon_state') {
      evIds.push(ev.id);
      parts.push(
        `【附加棋块状态】${d.label}当前判定为「${d.status_zh}」（存活归属率 {{${ev.id}.ownership_pct}}%，最薄处 {{${ev.id}.min_liberties}} 气）。`
      );
    } else if (ev.kind === 'extra_region_stats') {
      evIds.push(ev.id);
      parts.push(
        `【附加区域评估】${d.label}的${d.region_side_zh}实地归属度净值约为 {{${ev.id}.ownership_sum}} 目。`
      );
    }
  }
  return { text: parts.join(' '), evIds };
}

function _deduplicateVariations(variations) {
  if (!Array.isArray(variations)) return [];
  const out = [];
  const seen = new Set();
  for (const v of variations) {
    const moves = Array.isArray(v.moves) ? v.moves : [];
    const key = moves.slice(0, 3).map((m) => String(m).toUpperCase()).join(',');
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push({
      ...v,
      id: `VAR_${out.length + 1}`
    });
  }
  return out;
}

function buildDeterministicSlotOutput(proposition, verdict, evidenceBundle) {
  const pred = proposition.predicate;
  const p = evidenceBundle.perspective || {
    user_side_zh: '黑方',
    perspective_side_zh: '黑方',
    is_user_perspective: true,
    board_to_play_zh: '黑方',
    is_perspective_turn: true,
    turn_best_move: null,
    perspective_next_move: null
  };
  const subjectLabel = p.is_user_perspective ? `你（${p.perspective_side_zh}）` : `${p.perspective_side_zh}（对方）`;

  const nextMoveGuidance = (turnBest, followBest) => {
    if (p.is_perspective_turn) {
      return `下一步建议${subjectLabel}优先走 ${turnBest}（见 VAR_1）`;
    }
    if (followBest && followBest !== turnBest) {
      return `当前盘面轮到${p.board_to_play_zh}行棋，若${p.board_to_play_zh}走最强应手 ${turnBest}，站在${subjectLabel}视角下一步应重点关注 ${followBest}（见 VAR_1）`;
    }
    return `当前盘面轮到${p.board_to_play_zh}行棋（最强应对在 ${turnBest}），请结合 VAR_1 提前做好${subjectLabel}的后续准备`;
  };

  if (pred === 'can_make_territory') {
    const ev1 = _findEvByKind(evidenceBundle, 'region_stats') || evidenceBundle.byId.get('ev_001');
    const ev2 = _findEvByKind(evidenceBundle, 'engine_best') || evidenceBundle.byId.get('ev_002');
    const d1 = ev1.data;
    const d2 = ev2.data;
    const variations = [
      { id: 'VAR_1', moves: d2.pv, label: '引擎推荐主变' }
    ];

    const targetSideZh = d1.region_side_zh || p.perspective_side_zh;
    let leadText;
    if (verdict === 'user_right') {
      leadText = `站在${subjectLabel}视角，你的判断基本准确——这片区域（${d1.label}）${targetSideZh}归属度净值约为 {{${ev1.id}.ownership_sum}} 目。`;
    } else if (verdict === 'user_wrong') {
      leadText = `站在${subjectLabel}视角，你的直觉略有偏差——引擎归属度评估显示这片区域（${d1.label}）${targetSideZh}实际能稳定产出 {{${ev1.id}.ownership_sum}} 目实地。`;
    } else {
      leadText = `站在${subjectLabel}视角，你的感觉对了一半——这片区域（${d1.label}）并未完全定型，${targetSideZh}预计能成空 {{${ev1.id}.ownership_sum}} 目左右。`;
    }

    return {
      title: `区域成空评估（${d1.label} · ${p.perspective_side_zh}视角）`,
      verdict,
      used_evidence: [ev1.id, ev2.id],
      variations,
      template: `${leadText}${nextMoveGuidance(d2.best_move, d2.perspective_next_move)}，当前${subjectLabel}局面目数差约为 {{${ev2.id}.score_self}} 目。`
    };
  }

  if (pred === 'is_alive_or_strong') {
    const ev1 = _findEvByKind(evidenceBundle, 'dragon_state') || evidenceBundle.byId.get('ev_001');
    const d1 = ev1.data;
    const variations = [
      { id: 'VAR_1', moves: d1.pv, label: '局部急所参考变化' }
    ];

    let body;
    if (d1.status === 'alive_strong') {
      body = `这块棋判定为「${d1.status_zh}」（存活归属率 {{${ev1.id}.ownership_pct}}%），眼位与联络充足，不需要再花一手棋去补。${nextMoveGuidance(d1.best_move, p.perspective_next_move)}。`;
    } else if (d1.status === 'dead') {
      body = `这块棋判定为「${d1.status_zh}」（存活归属率仅 {{${ev1.id}.ownership_pct}}%），强行往里添子属于“救死子”，不仅救不活还会连带亏损外围。${nextMoveGuidance(d1.best_move, p.perspective_next_move)}。`;
    } else {
      body = `这块棋目前处于「${d1.status_zh}」状态（存活归属率 {{${ev1.id}.ownership_pct}}%，最薄棋串仅 {{${ev1.id}.min_liberties}} 气），攻防尚未定型。${nextMoveGuidance(d1.best_move, p.perspective_next_move)}。`;
    }

    const displayName = d1.dragon_name_zh || '该棋块';
    return {
      title: `棋块死活与强弱诊断（${displayName} · ${p.perspective_side_zh}视角）`,
      verdict,
      used_evidence: [ev1.id],
      variations,
      template: body
    };
  }

  if (pred === 'am_i_behind') {
    const ev1 = _findEvByKind(evidenceBundle, 'score_bill') || evidenceBundle.byId.get('ev_001');
    const d1 = ev1.data;
    const variations = [
      { id: 'VAR_1', moves: d1.pv, label: '当前最佳争胜路线' }
    ];

    return {
      title: `全局四维目数账单拆解（${p.perspective_side_zh}视角）`,
      verdict,
      used_evidence: [ev1.id],
      variations,
      template: `按中国规则核算，${subjectLabel}当前处于「${d1.state_zh}」（净目差 {{${ev1.id}.self_lead}} 目）。拆开四维账单看：确定实地差 {{${ev1.id}.territory_diff}} 目，厚薄与中腹潜力差 {{${ev1.id}.potential_diff}} 目，死子与提子折算 {{${ev1.id}.dead_captures_diff}} 目（贴目基准 {{${ev1.id}.komi}} 目）。${nextMoveGuidance(d1.best_move, d1.perspective_next_move)}。`
    };
  }

  if (pred === 'forcing_exchange' || pred === 'sequence_order') {
    const evCmp = _findEvByKind(evidenceBundle, 'move_compare');
    const evDiff = _findEvByKind(evidenceBundle, 'tactical_diff');
    const d1 = evCmp.data;
    const diff = evDiff ? evDiff.data : null;

    const variations = _deduplicateVariations([
      { id: 'VAR_1', moves: d1.best_pv, label: d1.var1_role || `推荐路线 ${d1.best_move}` },
      { id: 'VAR_2', moves: d1.alt_pv, label: d1.var2_role || `对比路线 ${d1.alt_move}` }
    ]);

    const used = [evCmp.id];
    if (evDiff) used.push(evDiff.id);

    const reasonClause = diff ? `核心棋理：${diff.key_reason_text}。` : '';
    const verdictIntro =
      verdict === 'both_ok'
        ? `站在${subjectLabel}视角，先走 ${d1.alt_move} 与直接走 ${d1.best_move} 差距仅 {{${evCmp.id}.delta_mu}} 目，两种次序都成立。`
        : verdict === 'user_right'
          ? `站在${subjectLabel}视角，你的思路很敏锐！先走 ${d1.alt_move} 确实更主动，比直接下 ${d1.best_move} 多赚约 {{${evCmp.id}.delta_mu}} 目。`
          : `站在${subjectLabel}视角，这里不建议先走 ${d1.alt_move}（见 VAR_2）——对比直接走 ${d1.best_move}（见 VAR_1），先交换反而要亏损约 {{${evCmp.id}.delta_mu}} 目。`;

    const varContrast =
      variations.length >= 2
        ? `变化图对比：VAR_1 展示${variations[0].label}，VAR_2 展示${variations[1].label}，建议在棋盘上依次点开体会两路厚薄与味道差异。`
        : `建议按 VAR_1 主变推进。`;

    return {
      title: pred === 'forcing_exchange'
        ? `先手点刺与味道评估：${d1.alt_move} vs ${d1.best_move}`
        : `行棋次序对比：${d1.alt_move} vs ${d1.best_move}`,
      verdict,
      used_evidence: used,
      variations,
      template: `${verdictIntro}${reasonClause}${varContrast}`
    };
  }

  if (pred === 'moyo_invasion_tradeoff') {
    const evCmp = _findEvByKind(evidenceBundle, 'move_compare');
    const evDiff = _findEvByKind(evidenceBundle, 'tactical_diff');
    const d1 = evCmp.data;
    const diff = evDiff ? evDiff.data : null;

    const variations = _deduplicateVariations([
      { id: 'VAR_1', moves: d1.best_pv, label: d1.var1_role || `推荐方向 ${d1.best_move}` },
      { id: 'VAR_2', moves: d1.alt_pv, label: d1.var2_role || `对比方向 ${d1.alt_move}` }
    ]);

    const used = [evCmp.id];
    if (evDiff) used.push(evDiff.id);

    const moyoLine = diff ? `大局棋理：${diff.moyo_verdict_zh}。` : '';
    const extraLine = diff && diff.zone_tradeoff_zh ? `区域转换：${diff.zone_tradeoff_zh}。` : '';
    const leadLine =
      verdict === 'both_ok'
        ? `站在${subjectLabel}视角，${d1.best_move}（${diff ? diff.strategy_var1_zh : '推荐方向'}）与 ${d1.alt_move}（${diff ? diff.strategy_var2_zh : '对比方向'}）差距仅 {{${evCmp.id}.delta_mu}} 目，取地与取势各有千秋，均属可行方向。`
        : verdict === 'user_right'
          ? `站在${subjectLabel}视角，你的大局方向很准！选择 ${d1.alt_move}（${diff ? diff.strategy_var2_zh : '对比方向'}）比 ${d1.best_move} 更契合当前地势平衡，多赚约 {{${evCmp.id}.delta_mu}} 目。`
          : `站在${subjectLabel}视角，此处更推荐 ${d1.best_move}（${diff ? diff.strategy_var1_zh : '推荐方向'}，见 VAR_1）；若改走 ${d1.alt_move}（${diff ? diff.strategy_var2_zh : '对比方向'}，见 VAR_2）将亏损约 {{${evCmp.id}.delta_mu}} 目。`;

    return {
      title: `大局模样与地势抉择：${d1.best_move} vs ${d1.alt_move}`,
      verdict,
      used_evidence: used,
      variations,
      template: `${leadLine}${moyoLine}${extraLine}建议依次点开 VAR_1 与 VAR_2 体会两路变化在模样、实地与厚薄上的消长。`
    };
  }

  if (pred === 'what_if') {
    const ev1 = _findEvByKind(evidenceBundle, 'variation_eval') || evidenceBundle.byId.get('ev_001');
    const evDiff = _findEvByKind(evidenceBundle, 'tactical_diff');
    const d1 = ev1.data;
    const variations = _deduplicateVariations([
      { id: 'VAR_1', moves: d1.trial_pv, label: `试下 ${d1.trial_move} 后续应对` },
      { id: 'VAR_2', moves: d1.best_pv, label: `推荐手 ${d1.best_move} 正解路线` }
    ]);

    const reasonClause = evDiff ? ` 棋理分析：${evDiff.data.key_reason_text}。` : '';
    const verdictLine =
      verdict === 'both_ok'
        ? `试下 ${d1.trial_move} 完全可行！它与首选点 ${d1.best_move} 差距仅 {{${ev1.id}.delta_mu}} 目，属于两分可下的选点。${reasonClause}`
        : `如果试下 ${d1.trial_move}（按 VAR_1 应对），本方局面为 {{${ev1.id}.trial_score}} 目；对比正着 ${d1.best_move}（VAR_2，{{${ev1.id}.best_score}} 目）要亏损 {{${ev1.id}.delta_mu}} 目。${reasonClause}`;

    return {
      title: `试下推演：${d1.trial_move} vs ${d1.best_move}`,
      verdict,
      used_evidence: evDiff ? [ev1.id, evDiff.id] : [ev1.id],
      variations,
      template: verdictLine
    };
  }

  // Default: why_not_here (move_compare)
  const ev1 = _findEvByKind(evidenceBundle, 'move_compare') || evidenceBundle.byId.get('ev_001');
  const evDiff = _findEvByKind(evidenceBundle, 'tactical_diff');
  const d1 = ev1.data;
  const variations = _deduplicateVariations([
    { id: 'VAR_1', moves: d1.best_pv, label: `最佳选点 ${d1.best_move} 变化` },
    { id: 'VAR_2', moves: d1.alt_pv, label: `对比选点 ${d1.alt_move} 变化` }
  ]);
  const reasonClause = evDiff ? ` 核心棋理：${evDiff.data.key_reason_text}。` : '';

  let msg;
  if (verdict === 'both_ok') {
    msg = `${d1.alt_move} 其实并不坏！它与首选 ${d1.best_move} 的分差只有 {{${ev1.id}.delta_mu}} 目（同段位棋友有 {{${ev1.id}.human_prob_pct}}% 概率也会这样下），不用纠结这一手。${reasonClause}`;
  } else if (verdict === 'suboptimal') {
    msg = `走 ${d1.alt_move}（见 VAR_2）稍缓，比最佳选点 ${d1.best_move}（见 VAR_1）少拿了 {{${ev1.id}.delta_mu}} 目；在当前段位有 {{${ev1.id}.human_prob_pct}}% 的人类棋手会犯同样的小亏损。${reasonClause}`;
  } else {
    msg = `走 ${d1.alt_move}（见 VAR_2，局面 {{${ev1.id}.alt_score}} 目）明显吃亏，比正着 ${d1.best_move}（见 VAR_1，局面 {{${ev1.id}.best_score}} 目）净亏 {{${ev1.id}.delta_mu}} 目。虽然同段位有 {{${ev1.id}.human_prob_pct}}% 概率随手下这里，但按 VAR_1 才是紧扣急所的正解。${reasonClause}`;
  }

  return {
    title: `选点对比：${d1.alt_move} vs 推荐手 ${d1.best_move}`,
    verdict,
    used_evidence: evDiff ? [ev1.id, evDiff.id] : [ev1.id],
    variations,
    template: msg
  };
}

async function callLlmSlotRenderer({
  proposition,
  verdict,
  evidenceBundle,
  userFoxRank = '12k',
  recentHistory = [],
  llmConfig,
  retryError
}) {
  const facts = {};
  let tacticalDiff = null;
  const multiToolFindings = [];
  for (const [id, ev] of evidenceBundle.byId.entries()) {
    const cleanData = _stripInternalDragonId(ev.data);
    facts[id] = cleanData;
    if (ev.kind === 'tactical_diff') {
      tacticalDiff = cleanData;
    } else if (['tenuki_fear_check', 'extra_dragon_state', 'extra_region_stats'].includes(ev.kind)) {
      multiToolFindings.push({ id, kind: ev.kind, data: cleanData });
    }
  }

  const p = evidenceBundle.perspective || {
    user_side_zh: '黑方',
    perspective_side_zh: '黑方',
    is_user_perspective: true,
    board_to_play_zh: '黑方',
    is_perspective_turn: true,
    turn_best_move: null,
    perspective_next_move: null
  };

  const perspectiveRule = p.is_user_perspective
    ? `【回答视角铁律】使用者执${p.user_side_zh}。本次回答必须严格站在「你（${p.user_side_zh}）」的视角给出建议！` +
      (p.is_perspective_turn
        ? `当前正好轮到你（${p.user_side_zh}）落子。`
        : `【特别注意】当前盘面实际轮到对手（${p.board_to_play_zh}）行棋！绝不可把对手的最佳应手 ${p.turn_best_move} 说成是“建议你走 ${p.turn_best_move}”！请明确说明：“当前轮到${p.board_to_play_zh}行棋，若对手走 ${p.turn_best_move}，站在你（${p.user_side_zh}）的视角下一步应关注 ${p.perspective_next_move}”。`)
    : `【回答视角铁律】使用者执${p.user_side_zh}，但本次明确指定询问「${p.perspective_side_zh}（对方）」该如何行棋。请站在${p.perspective_side_zh}的角度客观分析其最佳应对与思路，并清晰点明黑/白归属。`;

  const sysPrompt = [
    `你是一位面向野狐 ${userFoxRank} 棋友的资深职业围棋私教，请采用「三段式深度教练讲解」（约150-300字）：`,
    '【第1段·直击思路】先用一句话精准回应 USER_HYPOTHESIS（直接证实或打消棋友的具体设想与担忧，如“你担心脱先会被杀/冲断，实测结果是……”），点明结论与视角；若存在 MULTI_TOOL_FINDINGS（如脱先担忧核验、附加棋块状态或附加区域评估），务必全部串联回应，绝不遗漏棋友的任何一层问题！',
    '【第2段·棋理拆解】必须结合 TACTICAL_DIFF 与 FACTS 中的客观棋理证据讲透“为什么”——例如对手会局部应还是脱先反击、是否帮对手补断/撞厚、是否保留味道、棋形缺陷或手筋（双打吃/倒扑/征子/枷吃/挖/渡过/破眼/弃子腾挪）、九宫格区域得失、大局模样与打入/浅削时机（敌厚宜浅削/己弱莫深打/实空领先浅削控局/实空落后打入破空或拼模样）、取地与取势的权衡、官子双先/逆收价值、人类段位可达性等，切忌只报枯燥目数！',
    '【第3段·变化对比】清晰区分 VAR_1 与 VAR_2 各自代表什么方案及关键分叉，严禁输出两条完全相同的变化图！',
    perspectiveRule,
    '只输出严格JSON：{"title":str,"verdict":str,"used_evidence":[str],"variations":[{"id":"VAR_1","moves":[str],"label":str}],"template":str}。',
    '不可违背的五条防幻觉铁律：',
    '1. template中凡涉及目数、百分比、胜率、气数的数字，一律只能写槽位 {{ev_xxx.field}}（使用FACTS里的精确字段名），严禁裸写带单位的数字！',
    `2. 严禁出现 ALLOWED_COORDS 以外的任何棋盘坐标；ALLOWED_COORDS = ${JSON.stringify(Array.from(evidenceBundle.allowedCoords))}。`,
    '3. 变化线 id 必须以 VAR_ 开头（如 VAR_1、VAR_2），严禁用 L1；且 VAR_1 与 VAR_2 的前3手绝对不能相同！严禁提及大雪崩、大斜、妖刀。',
    '4. 必须严格遵循裁决 verdict，不得推翻引擎结论。',
    '5. 若 RECENT_HISTORY 中有上一轮追问上下文，请自然承接不要重复废话。',
    '6. 严禁在正文或标题中出现内部程序编号（如 D_B_1、D_W_3、C_B_1），一律使用人类可读称呼（如“上方14子白棋”“左上角内侧9子白棋”）；也不要把“【第1段·直击思路】”这类提示词标题照抄进正文，直接自然流畅地分段表述即可。',
    retryError ? `【重要】上次输出被防幻觉校验器拦截，原因：${retryError}，请务必修正！` : ''
  ].filter(Boolean).join('\n');

  const compactHistory = (recentHistory || []).slice(-3).map((h) => ({
    turn: h.turn_no,
    q: h.question,
    verdict: h.verdict,
    a_brief: String(h.answer || '').slice(0, 100)
  }));

  return callLlmJson({
    llmConfig,
    modelKind: 'render',
    temperature: 0.25,
    timeoutMs: 28000,
    systemPrompt: sysPrompt,
    userPayload: {
      question: proposition.raw,
      USER_HYPOTHESIS: proposition.user_hypothesis || proposition.raw,
      predicate: proposition.predicate,
      verdict,
      PERSPECTIVE: p,
      TACTICAL_DIFF: tacticalDiff,
      MULTI_TOOL_FINDINGS: multiToolFindings,
      RECENT_HISTORY: compactHistory,
      FACTS: facts
    }
  });
}

function _ensureFullVariationPvs(llmVars, evidenceBundle) {
  const canonicalPvs = [];
  for (const ev of evidenceBundle.list || []) {
    const d = ev.data || {};
    if (Array.isArray(d.best_pv) && d.best_pv.length > 0) canonicalPvs.push(d.best_pv);
    if (Array.isArray(d.trial_pv) && d.trial_pv.length > 0) canonicalPvs.push(d.trial_pv);
    if (Array.isArray(d.alt_pv) && d.alt_pv.length > 0) canonicalPvs.push(d.alt_pv);
    if (Array.isArray(d.pv) && d.pv.length > 0) canonicalPvs.push(d.pv);
  }
  if (!Array.isArray(llmVars) || llmVars.length === 0) {
    return _deduplicateVariations(
      canonicalPvs.slice(0, 2).map((moves, idx) => ({
        id: `VAR_${idx + 1}`,
        moves,
        label: idx === 0 ? '引擎推荐完整演变' : '对比演变'
      }))
    );
  }
  const expanded = llmVars.map((v, idx) => {
    const first = v.moves && v.moves[0];
    const matched = canonicalPvs.find((p) => p[0] === first && p.length > (v.moves || []).length);
    if (matched) return { ...v, moves: matched };
    if (canonicalPvs[idx] && canonicalPvs[idx].length > (v.moves || []).length) {
      return { ...v, moves: canonicalPvs[idx] };
    }
    return v;
  });
  return _deduplicateVariations(expanded);
}

module.exports = {
  renderExplanation,
  buildDeterministicSlotOutput
};
