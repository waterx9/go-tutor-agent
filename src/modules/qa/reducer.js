const { isValidCoord, oppositeColor } = require('../../go/board');
const { callLlmJson } = require('../../engine/llm');
const thresholds = require('../../../config/thresholds.json');

// Spatial deixis terms referring to distant/arbitrary regions that require explicit user selection if unanchored
const DISTANT_SPATIAL_RE = /(左边|右边|上边|下边|上方|下方|左侧|右侧|左上|右上|左下|右下|中腹|中央|这块厚势|那块|那边|这片|那片)/;

// Out-of-scope / banned syllabus topics
const OUT_OF_SCOPE_RE = /(大雪崩|大斜|妖刀|柯洁|申真谞|股票|天气|写代码|足球)/;

// High-order Go strategic predicates
const FORCING_EXCHANGE_RE = /(点刺|先刺|先点|先手便宜|先便宜|占便宜|损味|卖味|保留味道|先靠一下|先冲一下|先交换|先手交换|先扳一下|先打一下|先尖一下|先挤一下|试应手)/;
const SEQUENCE_ORDER_RE = /(先走|先下|先打|先冲|先点|先靠|先扳|先贴|先断|先收|先补).{0,8}(再|后)|(次序|顺序|官子顺序|逆收|双先|先手官子|后手官子|哪个更大|先走哪)/;
const MOYO_STRATEGY_RE = /(模样|大模样|打入|浅削|侵消|消空|取地|取势|实地还是外势|地势|围空还是破空|破空|洗空|打进去|太深|太浅|不敢打入)/;

/**
 * Determine which side's perspective the coach should answer from.
 * Rule: ALWAYS default to the user's side (`userColor`), unless the user explicitly asks
 * how the opponent / Black / White should play (as the acting subject, not as a target object like "怎么杀白棋").
 */
function resolvePerspective(rawQuestion, userColor = 'B') {
  const q = String(rawQuestion || '').trim();
  const oppColor = oppositeColor(userColor);

  // Explicit opponent subject: "那么对方应该如何行棋", "对手会怎么应", "对面怎么下"
  if (/(对方|对手|对面)(应该|该|会|能|要|可以|怎么|如何|下一步|接下来|怎么应|如何应|怎么下|如何行棋)/.test(q)) {
    return { perspectiveColor: oppColor, explicitPerspective: true };
  }

  // Explicit White subject: "那么白棋应该如何行棋", "白方怎么下", "白该走哪"
  if (/(白棋|白方|白)(应该|该|会|能|要|怎么|如何|下一步|接下来|怎么应|如何应|怎么下|如何行棋)/.test(q)) {
    return { perspectiveColor: 'W', explicitPerspective: true };
  }

  // Explicit Black subject: "那么黑棋应该如何行棋", "黑方怎么下", "黑该走哪"
  if (/(黑棋|黑方|黑)(应该|该|会|能|要|怎么|如何|下一步|接下来|怎么应|如何应|怎么下|如何行棋)/.test(q)) {
    return { perspectiveColor: 'B', explicitPerspective: true };
  }

  return { perspectiveColor: userColor, explicitPerspective: false };
}

/**
 * Stage 1: Question Reducer + Implicit/Explicit Anchor Resolver (Architecture v1.1 §4.1 & §4.2)
 *
 * Converts natural language + UI anchors (including 1-3 step trial_sequence) + recent multi-turn history
 * into a strict Proposition JSON.
 * - Never invents coordinates.
 * - Automatically injects implicit anchors (`played_move`, `best_move`) for current-move questions.
 * - Requests explicit UI anchor ONLY when distant spatial deixis is detected without an explicit region/group anchor.
 */
async function reduceQuestionToProposition({
  question,
  explicitAnchors = [],
  implicitContext = {}, // { playedCoord, bestCoord, userColor }
  recentHistory = [],   // last 3 turns: [{ question, answer, verdict, variations }]
  llmConfig = null
}) {
  const raw = String(question || '').trim();
  if (!raw) {
    return {
      status: 'error',
      message: '提问内容不能为空'
    };
  }

  // 1. Out-of-scope / banned complex joseki check
  if (OUT_OF_SCOPE_RE.test(raw) || thresholds.banned_terms.some((t) => raw.includes(t))) {
    return {
      status: 'ok',
      proposition: {
        claim_type: 'out_of_scope',
        predicate: 'out_of_syllabus',
        anchors: [],
        raw
      }
    };
  }

  // Extract any explicit valid Go coordinates typed directly by the user (e.g. "如果先点刺 D14 再走 F15 呢？")
  const userTypedCoords = [];
  const coordMatches = raw.toUpperCase().match(/\b([A-HJ-T](?:1[0-9]|[1-9]))\b/g) || [];
  for (const c of coordMatches) {
    if (isValidCoord(c) && !userTypedCoords.includes(c)) {
      userTypedCoords.push(c);
    }
  }

  const normalizedAnchors = [];
  for (const a of explicitAnchors || []) {
    if (!a) continue;
    if (a.kind === 'trial_sequence' && Array.isArray(a.moves) && a.moves.length > 0) {
      const cleanMoves = a.moves
        .map((m) => String(m || '').trim().toUpperCase())
        .filter((m) => isValidCoord(m) && m !== 'PASS')
        .slice(0, 3);
      if (cleanMoves.length > 0) {
        normalizedAnchors.push({
          kind: 'trial_sequence',
          moves: cleanMoves,
          coord: cleanMoves[0],
          label: `试下序列 ${cleanMoves.join(' → ')}`
        });
      }
    } else {
      normalizedAnchors.push(a);
    }
  }

  // If user typed 2+ coords in text and no trial_sequence anchor exists, register them as an ordered trial_sequence
  const hasTrialSeq = normalizedAnchors.some((a) => a.kind === 'trial_sequence');
  if (!hasTrialSeq && userTypedCoords.length >= 2) {
    normalizedAnchors.push({
      kind: 'trial_sequence',
      moves: userTypedCoords.slice(0, 3),
      coord: userTypedCoords[0],
      label: `试下序列 ${userTypedCoords.slice(0, 3).join(' → ')}`
    });
  } else {
    for (const tc of userTypedCoords) {
      const alreadyPresent = normalizedAnchors.some(
        (a) =>
          (a.coord && a.coord.toUpperCase() === tc) ||
          (a.point && a.point.toUpperCase() === tc) ||
          (Array.isArray(a.moves) && a.moves.includes(tc))
      );
      if (!alreadyPresent) {
        normalizedAnchors.push({ kind: 'trial_move', coord: tc, label: `试下 ${tc}` });
      }
    }
  }

  const hasExplicitSpatial = normalizedAnchors.some((a) => a.kind === 'region' || a.kind === 'group');
  const hasAnyTrial = normalizedAnchors.some((a) => a.kind === 'trial_move' || a.kind === 'trial_sequence');

  // 2. Intercept distant spatial reference if user didn't select a region/dragon on the board
  if (!hasExplicitSpatial && !hasAnyTrial && DISTANT_SPATIAL_RE.test(raw)) {
    const isGlobalScoreQuestion = /(谁领先|落后多少|形势|目数差|我明明没落后|赢了还是输了)/.test(raw);
    if (!isGlobalScoreQuestion) {
      return {
        status: 'needs_anchor',
        prompt: '检测到你在指代特定区域或棋块（如“左边/那块棋”）。请先在棋盘上【拖拽框选区域】或【点击目标棋块】，确保分析零偏差。'
      };
    }
  }

  // 3. Inject implicit anchors (current played move & AI recommended move) when no explicit anchor was provided
  if (normalizedAnchors.length === 0) {
    if (implicitContext.playedCoord && implicitContext.playedCoord !== 'PASS') {
      normalizedAnchors.push({
        kind: 'implicit_played',
        coord: implicitContext.playedCoord,
        point: implicitContext.playedCoord,
        label: `实战当前手 (${implicitContext.playedCoord})`
      });
    }
    if (implicitContext.bestCoord && implicitContext.bestCoord !== 'PASS') {
      normalizedAnchors.push({
        kind: 'implicit_best',
        coord: implicitContext.bestCoord,
        label: `引擎推荐手 (${implicitContext.bestCoord})`
      });
    }
  }

  const userColor = implicitContext.userColor || 'B';
  const { perspectiveColor, explicitPerspective } = resolvePerspective(raw, userColor);

  // Deterministic high-priority strategic intents take precedence over generic LLM misrouting
  const detProp = deterministicReduce(raw, normalizedAnchors);
  const isHighOrderStrategic =
    detProp.predicate === 'forcing_exchange' ||
    detProp.predicate === 'sequence_order' ||
    detProp.predicate === 'moyo_invasion_tradeoff';

  // Optional fast LLM reduction if API key configured, always constrained to normalizedAnchors
  if (llmConfig && llmConfig.apiKey && !isHighOrderStrategic) {
    try {
      const llmProp = await callFastLlmReducer(raw, normalizedAnchors, recentHistory, llmConfig);
      if (llmProp && llmProp.claim_type && llmProp.predicate) {
        return {
          status: 'ok',
          proposition: {
            ...llmProp,
            anchors: normalizedAnchors, // Enforce anchor immutability: LLM cannot alter coordinates!
            user_color: userColor,
            perspective_color: perspectiveColor,
            explicit_perspective: explicitPerspective,
            raw
          }
        };
      }
    } catch {
      // Fallback seamlessly to deterministic rule reducer
    }
  }

  const proposition = {
    ...detProp,
    user_color: userColor,
    perspective_color: perspectiveColor,
    explicit_perspective: explicitPerspective
  };
  return {
    status: 'ok',
    proposition
  };
}

function deterministicReduce(raw, anchors) {
  const hasRegion = anchors.some((a) => a.kind === 'region');
  const hasGroup = anchors.some((a) => a.kind === 'group');
  const hasTrial = anchors.some((a) => a.kind === 'trial_move' || a.kind === 'trial_sequence');
  const hasMultiStepSeq = anchors.some((a) => a.kind === 'trial_sequence' && a.moves && a.moves.length >= 2);

  // 0. High-order Go strategic intents: Forcing exchange (先手点刺/便宜/损味) & Sequence order (次序/官子顺序)
  if (FORCING_EXCHANGE_RE.test(raw)) {
    return {
      claim_type: 'move',
      predicate: 'forcing_exchange',
      anchors,
      metric: 'move_comparison',
      raw
    };
  }

  if (SEQUENCE_ORDER_RE.test(raw) || hasMultiStepSeq) {
    return {
      claim_type: 'move',
      predicate: 'sequence_order',
      anchors,
      metric: 'move_comparison',
      raw
    };
  }

  if (!hasRegion && MOYO_STRATEGY_RE.test(raw)) {
    return {
      claim_type: 'move',
      predicate: 'moyo_invasion_tradeoff',
      anchors,
      metric: 'move_comparison',
      raw
    };
  }

  // 1. Global score / "am I behind?"
  if (/(落后|领先|形势|目数账|差在哪|明明没输|谁优|局势)/.test(raw)) {
    return {
      claim_type: 'conclusion',
      predicate: 'am_i_behind',
      anchors,
      metric: 'score_lead',
      raw
    };
  }

  // 2. Region territory / potential ("围不住", "能围多少目", "空有多大")
  if (hasRegion || /(围不住|围多少|成空|潜力|多少目|空大不大)/.test(raw)) {
    if (hasRegion) {
      return {
        claim_type: 'value',
        predicate: 'can_make_territory',
        anchors,
        metric: 'territory_points',
        raw
      };
    }
  }

  // 3. Group life/death/strength ("死活", "活了吗", "厚不厚", "是不是弱棋", "救得活吗", "能杀吗")
  if (hasGroup || /(活了吗|死棋|活棋|厚势|厚不厚|弱棋|危险|几气|救得活|杀得死|需要补吗)/.test(raw)) {
    if (hasGroup || anchors.some((a) => a.point)) {
      return {
        claim_type: 'value',
        predicate: 'is_alive_or_strong',
        anchors,
        metric: 'dragon_ownership',
        raw
      };
    }
  }

  // 4. What-if variation ("如果下", "要是走", "试下", "接下来怎么走")
  if (hasTrial && /(如果|要是|试下|走这里会怎样|怎么应|后续变化)/.test(raw) && !/(为什么不|亏在哪)/.test(raw)) {
    return {
      claim_type: 'variation',
      predicate: 'what_if',
      anchors,
      metric: 'variation_pv',
      raw
    };
  }

  // 5. Move comparison ("为什么不走", "这步棋亏在哪", "实战和推荐差多少")
  return {
    claim_type: 'move',
    predicate: 'why_not_here',
    anchors,
    metric: 'move_comparison',
    raw
  };
}

async function callFastLlmReducer(raw, anchors, recentHistory, llmConfig) {
  return callLlmJson({
    llmConfig,
    modelKind: 'fast',
    temperature: 0,
    timeoutMs: 8000,
    systemPrompt:
      '你是围棋教学命题归约器。只输出严格JSON：{"claim_type":"value|move|conclusion|variation","predicate":"can_make_territory|is_alive_or_strong|why_not_here|am_i_behind|what_if|forcing_exchange|sequence_order|moyo_invasion_tradeoff"}。严禁编造或输出任何棋盘坐标。',
    userPayload: {
      question: raw,
      anchor_kinds: anchors.map((a) => a.kind),
      recent_questions: (recentHistory || []).slice(-3).map((h) => h.question)
    }
  });
}

module.exports = {
  reduceQuestionToProposition,
  resolvePerspective
};
