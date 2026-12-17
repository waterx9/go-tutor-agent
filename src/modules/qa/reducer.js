const { isValidCoord, xyToCoord, coordToXY, oppositeColor } = require('../../go/board');
const { callLlmJson } = require('../../engine/llm');
const thresholds = require('../../../config/thresholds.json');

// Pure vague spatial deixis with NO named board zone (still requires explicit click/box-select)
const VAGUE_DEIXIS_RE = /(这块厚势|那块|那边|这片|那片|这边)/;

// Named 9-zone spatial lookup (auto-resolved deterministically without nagging user to box-select!)
const NAMED_ZONES = [
  { re: /(左上角|左上)/, name: '左上角', bbox: [0, 0, 6, 6] },
  { re: /(右上角|右上)/, name: '右上角', bbox: [12, 0, 18, 6] },
  { re: /(左下角|左下)/, name: '左下角', bbox: [0, 12, 6, 18] },
  { re: /(右下角|右下)/, name: '右下角', bbox: [12, 12, 18, 18] },
  { re: /(上边|上方|上面)/, name: '上边', bbox: [4, 0, 14, 5] },
  { re: /(下边|下方|下面)/, name: '下边', bbox: [4, 13, 14, 18] },
  { re: /(左边|左侧|左面)/, name: '左边', bbox: [0, 4, 5, 14] },
  { re: /(右边|右侧|右面)/, name: '右边', bbox: [13, 4, 18, 14] },
  { re: /(中腹|中央|中间)/, name: '中腹', bbox: [5, 5, 13, 13] }
];

const GROUP_INTENT_RE = /(大龙|棋块|活了吗|死棋|活棋|厚势|厚不厚|弱棋|危险|几气|救得活|杀得死|需要补吗|能活吗|死了吗|安全吗|有没有危险|不安定|安定|孤棋|做活|眼位|薄弱|太薄)/;
const TERRITORY_INTENT_RE = /(围不住|围多少|成空|全成空|全部成空|潜力|多少目|空大不大|实地)/;
const GENERIC_CORNER_RE = /(角部|角上|角里|角内)/;
const INNER_LOCATOR_RE = /(里面|内侧|角里|角内|靠边|靠角)/;
const OUTER_LOCATOR_RE = /(外围|外面|外势|外头|中腹方向)/;

const CORNERS = [
  { name: '左上角', x: 0, y: 0 },
  { name: '右上角', x: 18, y: 0 },
  { name: '左下角', x: 0, y: 18 },
  { name: '右下角', x: 18, y: 18 }
];

function _coordDist(c1, c2) {
  const a = coordToXY(c1);
  const b = coordToXY(c2);
  if (!a || !b || a.pass || b.pass) return 99;
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

/**
 * Build a deterministic Semantic Dragon Catalog so both rule matching and fast LLM reducer
 * can accurately distinguish "角部内侧" (inside corner) vs "角部外围" (outside) vs "边路" vs "中腹"
 * without ever hallucinating board coordinates.
 */
function buildSemanticDragonCatalog(dragons = [], { playedCoord = null, bestCoord = null } = {}) {
  return (dragons || []).map((d) => {
    const xys = (d.stones || []).map(coordToXY).filter((p) => p && !p.pass);
    if (xys.length === 0) {
      return {
        dragon_id: d.dragon_id,
        color: d.color,
        stones_count: d.stones_count || 0,
        min_liberties: d.min_liberties || 0,
        zone: '中腹',
        position_role: '中腹',
        is_inner_corner: false,
        is_outer_corner: false,
        corner_depth: 18,
        min_edge_line: 9,
        near_current_action: false,
        dragon: d
      };
    }

    const cx = xys.reduce((s, p) => s + p.x, 0) / xys.length;
    const cy = xys.reduce((s, p) => s + p.y, 0) / xys.length;
    const minEdgeLine = Math.min(...xys.map((p) => Math.min(p.x, p.y, 18 - p.x, 18 - p.y) + 1));

    let nearestCorner = CORNERS[0];
    let cornerDepth = Infinity;
    for (const c of CORNERS) {
      const dist = Math.abs(cx - c.x) + Math.abs(cy - c.y);
      if (dist < cornerDepth) {
        cornerDepth = dist;
        nearestCorner = c;
      }
    }
    const minStoneCornerDist = Math.min(
      ...xys.map((p) => Math.abs(p.x - nearestCorner.x) + Math.abs(p.y - nearestCorner.y))
    );

    const isInnerCorner = minStoneCornerDist <= 5 && minEdgeLine <= 3;
    const isOuterCorner = !isInnerCorner && cornerDepth <= 11;

    let zone = nearestCorner.name;
    let positionRole = '中腹';
    if (isInnerCorner) {
      zone = nearestCorner.name;
      positionRole = '角部内侧';
    } else if (isOuterCorner) {
      zone = nearestCorner.name;
      positionRole = '角部外围';
    } else if (minEdgeLine <= 3) {
      if (cy <= 5) zone = '上边';
      else if (cy >= 13) zone = '下边';
      else if (cx <= 5) zone = '左边';
      else if (cx >= 13) zone = '右边';
      else zone = '中腹';
      positionRole = '边路内侧';
    } else {
      zone = '中腹';
      positionRole = '外围/中腹';
    }

    const nearCurrentAction = Boolean(
      (playedCoord && (d.stones || []).some((s) => _coordDist(s, playedCoord) <= 4)) ||
      (bestCoord && (d.stones || []).some((s) => _coordDist(s, bestCoord) <= 4))
    );

    return {
      dragon_id: d.dragon_id,
      color: d.color,
      stones_count: d.stones_count || xys.length,
      min_liberties: d.min_liberties || 0,
      zone,
      position_role: positionRole,
      is_inner_corner: isInnerCorner,
      is_outer_corner: isOuterCorner,
      corner_depth: Number(cornerDepth.toFixed(1)),
      min_edge_line: minEdgeLine,
      near_current_action: nearCurrentAction,
      dragon: d
    };
  });
}

function _detectMentionedColor(raw, userColor = 'B') {
  const hasB = /(黑棋|黑方|黑龙|黑子|黑的)/.test(raw);
  const hasW = /(白棋|白方|白龙|白子|白的)/.test(raw);
  if (hasB && !hasW) return 'B';
  if (hasW && !hasB) return 'W';
  if (/(我方|己方|我的大龙|我这块|我那块)/.test(raw)) return userColor;
  if (/(对方|对手|对面)/.test(raw)) return oppositeColor(userColor);
  return null;
}

function _bboxToPoints([x1, y1, x2, y2]) {
  const pts = [];
  for (let y = y1; y <= y2; y++) {
    for (let x = x1; x <= x2; x++) {
      pts.push(xyToCoord(x, y));
    }
  }
  return pts;
}

/**
 * Automatically resolve natural-language spatial references like
 * "左上黑棋大龙有危险" -> group anchor on top-left Black dragon,
 * "下方白棋全部成空" -> region anchor on bottom zone (target_color: 'W'),
 * without forcing manual box-select! Manual explicit anchors always take precedence.
 */
function resolveNaturalSpatialAnchor(raw, dragons = [], userColor = 'B', implicitContext = {}) {
  const matchedZone = NAMED_ZONES.find((z) => z.re.test(raw));
  const isGenericCorner = !matchedZone && GENERIC_CORNER_RE.test(raw);
  if (!matchedZone && !isGenericCorner) {
    return { status: 'none' };
  }

  let targetColor = _detectMentionedColor(raw, userColor);
  const colorZh = targetColor === 'B' ? '黑棋' : targetColor === 'W' ? '白棋' : '';
  const isTerritory = TERRITORY_INTENT_RE.test(raw);
  const isGroup = GROUP_INTENT_RE.test(raw) && !isTerritory;
  const isMoyoOrStrategic = MOYO_STRATEGY_RE.test(raw) || FORCING_EXCHANGE_RE.test(raw);
  const wantsOuter = OUTER_LOCATOR_RE.test(raw);
  const wantsInner = !wantsOuter && (INNER_LOCATOR_RE.test(raw) || GENERIC_CORNER_RE.test(raw));

  const catalog = buildSemanticDragonCatalog(dragons, implicitContext);

  // 1. Territory / Region evaluation ("下方白棋全部成空", "左边能围多少目", "中腹围不住")
  if (isTerritory && matchedZone) {
    return {
      status: 'resolved',
      anchor: {
        kind: 'region',
        points: _bboxToPoints(matchedZone.bbox),
        target_color: targetColor,
        label: `自动定位：${matchedZone.name}${colorZh ? `(${colorZh})` : ''}`,
        auto_resolved: true
      }
    };
  }

  // 2. Group / Dragon life-death / danger ("角部大龙不安定", "左上黑棋大龙有危险", "角部外围黑棋安全吗")
  if ((isGroup || isGenericCorner) && catalog.length > 0) {
    let candidates;
    if (matchedZone) {
      const [x1, y1, x2, y2] = matchedZone.bbox;
      candidates = catalog
        .map((entry) => {
          let inZone = 0;
          for (const s of entry.dragon.stones || []) {
            const xy = coordToXY(s);
            if (xy && xy.x >= x1 && xy.x <= x2 && xy.y >= y1 && xy.y <= y2) inZone++;
          }
          return { ...entry, inZone };
        })
        .filter((item) => item.inZone > 0);
    } else {
      // Generic "角部/角上/角里" without specifying 左上/右下 -> all corner-related dragons
      candidates = catalog
        .filter((entry) => entry.is_inner_corner || entry.is_outer_corner)
        .map((entry) => ({ ...entry, inZone: entry.stones_count }));
    }

    // If user said "角部大龙不安定" without explicitly naming Black/White, default to userColor
    // (unless vague "左边那块棋活了吗" without "角部" & with both colors -> still ask!)
    if (!targetColor && isGenericCorner) {
      const ownCorner = candidates.filter((c) => c.color === userColor);
      if (ownCorner.length > 0) targetColor = userColor;
    }

    const filtered = targetColor
      ? candidates.filter((item) => item.color === targetColor)
      : candidates;

    if (filtered.length > 0) {
      const distinctColors = new Set(filtered.map((item) => item.color));
      if (!targetColor && distinctColors.size > 1 && matchedZone) {
        return {
          status: 'ambiguous',
          prompt: `检测到【${matchedZone.name}】同时存在黑棋和白棋多个棋块。请说明黑/白方（例如“${matchedZone.name}黑棋大龙”），或在棋盘上直接【点击目标棋块】。`
        };
      }

      // Rank candidates:
      // 1. Respect explicit inner ("角部/里面") vs outer ("外围/外面") locator first!
      // 2. Prefer dragons near current action (playedCoord / bestCoord) when generic corner was used
      // 3. Then by corner_depth (smaller for inner, larger for outer) & stone count
      filtered.sort((a, b) => {
        if (wantsInner) {
          if (a.is_inner_corner !== b.is_inner_corner) return a.is_inner_corner ? -1 : 1;
          if (isGenericCorner && a.near_current_action !== b.near_current_action) {
            return a.near_current_action ? -1 : 1;
          }
          if (Math.abs(a.corner_depth - b.corner_depth) >= 1.5) {
            return a.corner_depth - b.corner_depth;
          }
        } else if (wantsOuter) {
          if (a.is_outer_corner !== b.is_outer_corner) return a.is_outer_corner ? -1 : 1;
          if (isGenericCorner && a.near_current_action !== b.near_current_action) {
            return a.near_current_action ? -1 : 1;
          }
          if (Math.abs(a.corner_depth - b.corner_depth) >= 1.5) {
            return b.corner_depth - a.corner_depth;
          }
        } else if (isGenericCorner && a.near_current_action !== b.near_current_action) {
          return a.near_current_action ? -1 : 1;
        }
        return b.inZone - a.inZone || b.stones_count - a.stones_count;
      });

      const best = filtered[0];
      return {
        status: 'resolved',
        anchor: {
          kind: 'group',
          point: best.dragon.stones[0],
          dragon_id: best.dragon_id,
          position_role: best.position_role,
          label: `自动定位：${best.zone}${best.position_role}${best.color === 'B' ? '黑' : '白'}棋 (${best.stones_count}子)`,
          auto_resolved: true
        }
      };
    }
  }

  // 3. Moyo / Invasion / Reduction / General strategic question mentioning a zone ("右边白棋模样怎么打入")
  if (isMoyoOrStrategic) {
    return { status: 'strategic_pass' };
  }

  // 4. Fallback for named zone without matching dragon (e.g. empty area): resolve as region
  if (matchedZone) {
    return {
      status: 'resolved',
      anchor: {
        kind: 'region',
        points: _bboxToPoints(matchedZone.bbox),
        target_color: targetColor,
        label: `自动定位：${matchedZone.name}${colorZh ? `(${colorZh})` : ''}`,
        auto_resolved: true
      }
    };
  }

  return { status: 'none' };
}

// Out-of-scope / banned syllabus topics
const OUT_OF_SCOPE_RE = /(大雪崩|大斜|妖刀|柯洁|申真谞|股票|天气|写代码|足球)/;

// High-order Go strategic predicates
const FORCING_EXCHANGE_RE = /(点刺|先刺|先点|先手便宜|先便宜|占便宜|损味|卖味|保留味道|先靠一下|先冲一下|先交换|先手交换|先扳一下|先打一下|先尖一下|先挤一下|试应手)/;
const SEQUENCE_ORDER_RE = /(先走|先下|先打|先冲|先点|先靠|先扳|先贴|先断|先收|先补).{0,8}(再|后)|(次序|顺序|官子顺序|逆收|双先|先手官子|后手官子|哪个更大|先走哪)/;
const MOYO_STRATEGY_RE = /(模样|大模样|打入|浅削|侵消|消空|取地|取势|实地还是外势|地势|围空还是破空|破空|洗空|打进去|太深|太浅|不敢打入)/;

const FEAR_WORRY_RE = /(怕|担心|担忧|害怕|不补会|不理会|脱先会|被杀|被冲断|被分断|会死吗|会不会死|不安定|怕他|怕对手|怕白|怕黑)/;
const COMPOUND_TENUKI_RE = /(脱先|不补|不理|抢大场|去抢|改走|走别处|直接走|而不是|还是先|大场)/;

function _coordToZoneName(coord) {
  const xy = coordToXY(coord);
  if (!xy || xy.pass) return '全局';
  if (xy.x <= 5 && xy.y <= 5) return '左上角';
  if (xy.x >= 13 && xy.y <= 5) return '右上角';
  if (xy.x <= 5 && xy.y >= 13) return '左下角';
  if (xy.x >= 13 && xy.y >= 13) return '右下角';
  if (xy.y <= 4) return '上边';
  if (xy.y >= 14) return '下边';
  if (xy.x <= 4) return '左边';
  if (xy.x >= 14) return '右边';
  return '中腹';
}

/**
 * Deterministically extract compound secondary tools & user hypothesis when a question
 * combines a local worry/fear (e.g. "怕角部大龙不安定") with a move/tenuki/region comparison.
 */
function extractDeterministicSecondaryTools(raw, primaryPredicate, normalizedAnchors, dragonCatalog, userColor) {
  const tools = [];
  const hasFear = FEAR_WORRY_RE.test(raw);
  const hasTenukiCompare = COMPOUND_TENUKI_RE.test(raw);
  const groupAnchor = normalizedAnchors.find((a) => a.kind === 'group');

  // Compound Case 1: User expresses fear/worry about a dragon AND asks about tenuki / playing elsewhere / comparing moves
  if (hasFear && (hasTenukiCompare || primaryPredicate !== 'is_alive_or_strong')) {
    let targetEntry = groupAnchor && groupAnchor.dragon_id
      ? dragonCatalog.find((c) => c.dragon_id === groupAnchor.dragon_id)
      : null;
    if (!targetEntry) {
      // Try finding the worried own dragon near current action or in corner
      targetEntry =
        dragonCatalog.find((c) => c.color === userColor && c.near_current_action) ||
        dragonCatalog.find((c) => c.color === userColor && c.is_inner_corner) ||
        dragonCatalog.find((c) => c.color === userColor);
    }
    if (targetEntry) {
      if (primaryPredicate !== 'is_alive_or_strong') {
        tools.push({
          tool: 'check_dragon',
          dragon_id: targetEntry.dragon_id,
          point: targetEntry.dragon.stones[0],
          label: `${targetEntry.zone}${targetEntry.position_role}${targetEntry.color === 'B' ? '黑' : '白'}棋`
        });
      }
      tools.push({
        tool: 'verify_tenuki_fear',
        dragon_id: targetEntry.dragon_id,
        point: targetEntry.dragon.stones[0],
        label: `脱先抗打击验证（${targetEntry.zone}${targetEntry.position_role}）`
      });
    }
  }

  // Compound Case 2: Primary is dragon/move, but user ALSO mentions another named zone's territory
  if (primaryPredicate !== 'can_make_territory' && TERRITORY_INTENT_RE.test(raw)) {
    const z = NAMED_ZONES.find((nz) => nz.re.test(raw));
    if (z) {
      tools.push({
        tool: 'check_region',
        zone: z.name,
        points: _bboxToPoints(z.bbox),
        target_color: _detectMentionedColor(raw, userColor)
      });
    }
  }

  return tools.slice(0, 2);
}

/**
 * Sanitize LLM-requested secondary_tools strictly against verified dragonCatalog & NAMED_ZONES.
 */
function sanitizeSecondaryTools(rawTools, dragonCatalog, userColor) {
  if (!Array.isArray(rawTools)) return [];
  const out = [];
  const seen = new Set();
  for (const t of rawTools) {
    if (!t || typeof t !== 'object') continue;
    if (t.tool === 'check_dragon' || t.tool === 'verify_tenuki_fear') {
      const picked = dragonCatalog.find((c) => c.dragon_id === t.dragon_id);
      if (!picked) continue;
      const key = `${t.tool}:${picked.dragon_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        tool: t.tool,
        dragon_id: picked.dragon_id,
        point: picked.dragon.stones[0],
        label: `${picked.zone}${picked.position_role}${picked.color === 'B' ? '黑' : '白'}棋`
      });
    } else if (t.tool === 'check_region' && t.zone) {
      const z = NAMED_ZONES.find((nz) => nz.name === t.zone || nz.re.test(String(t.zone)));
      if (!z) continue;
      const key = `check_region:${z.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const col = t.color === 'B' || t.color === '黑' ? 'B' : t.color === 'W' || t.color === '白' ? 'W' : userColor;
      out.push({
        tool: 'check_region',
        zone: z.name,
        points: _bboxToPoints(z.bbox),
        target_color: col
      });
    }
    if (out.length >= 2) break;
  }
  return out;
}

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
  const userColor = implicitContext.userColor || 'B';

  // 2. Smart Natural-Language Spatial Resolution (replaces cumbersome needs_anchor whenever zone/color is clear!)
  if (!hasExplicitSpatial && !hasAnyTrial) {
    const isGlobalScoreQuestion = /(谁领先|落后多少|形势|目数差|我明明没落后|赢了还是输了)/.test(raw);
    if (!isGlobalScoreQuestion) {
      const nat = resolveNaturalSpatialAnchor(raw, implicitContext.dragons || [], userColor, implicitContext);
      if (nat.status === 'resolved' && nat.anchor) {
        normalizedAnchors.push(nat.anchor);
      } else if (nat.status === 'ambiguous') {
        return {
          status: 'needs_anchor',
          prompt: nat.prompt
        };
      } else if (nat.status === 'none' && VAGUE_DEIXIS_RE.test(raw)) {
        return {
          status: 'needs_anchor',
          prompt: '检测到你在指代未明确方位的区域或棋块（如“那块棋/这片”）。你可以直接说出方位与颜色（如“左上黑棋大龙”“下方白棋”），或在棋盘上【拖拽框选区域】/【点击目标棋块】。'
        };
      }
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

  const { perspectiveColor, explicitPerspective } = resolvePerspective(raw, userColor);

  // Build deterministic fallback proposition + compound secondary tools
  const detProp = deterministicReduce(raw, normalizedAnchors);
  const dragonCatalog = buildSemanticDragonCatalog(implicitContext.dragons || [], implicitContext);
  const detSecondaryTools = extractDeterministicSecondaryTools(
    raw,
    detProp.predicate,
    normalizedAnchors,
    dragonCatalog,
    userColor
  );

  // Multi-Tool Agentic LLM Intent Decomposer (runs whenever LLM API key is configured — no crude regex bypass!)
  if (llmConfig && llmConfig.apiKey) {
    try {
      const llmProp = await callFastLlmReducer(
        raw,
        normalizedAnchors,
        recentHistory,
        dragonCatalog,
        implicitContext.topCandidates || [],
        userColor,
        llmConfig
      );
      if (llmProp && llmProp.claim_type && llmProp.predicate) {
        let finalAnchors = normalizedAnchors;
        // Allow LLM to refine auto-resolved dragon selection strictly within verified dragonCatalog IDs
        // (NEVER overrides manual explicit UI anchors!)
        if (!hasExplicitSpatial && llmProp.target_dragon_id) {
          const picked = dragonCatalog.find((c) => c.dragon_id === llmProp.target_dragon_id);
          if (picked) {
            finalAnchors = [
              ...normalizedAnchors.filter((a) => !a.auto_resolved),
              {
                kind: 'group',
                point: picked.dragon.stones[0],
                dragon_id: picked.dragon_id,
                position_role: picked.position_role,
                label: `语义定位：${picked.zone}${picked.position_role}${picked.color === 'B' ? '黑' : '白'}棋 (${picked.stones_count}子)`,
                auto_resolved: true
              }
            ];
          }
        }
        const llmTools = sanitizeSecondaryTools(llmProp.secondary_tools, dragonCatalog, userColor);
        const mergedTools = llmTools.length > 0 ? llmTools : detSecondaryTools;
        return {
          status: 'ok',
          proposition: {
            ...llmProp,
            anchors: finalAnchors,
            user_hypothesis: typeof llmProp.user_hypothesis === 'string' && llmProp.user_hypothesis.trim()
              ? llmProp.user_hypothesis.trim()
              : raw,
            secondary_tools: mergedTools,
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
    user_hypothesis: raw,
    secondary_tools: detSecondaryTools,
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

  // 3. Group life/death/strength ("死活", "活了吗", "厚不厚", "是不是弱棋", "救得活吗", "能杀吗", "不安定")
  if (hasGroup || GROUP_INTENT_RE.test(raw)) {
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

async function callFastLlmReducer(raw, anchors, recentHistory, dragonCatalog, topCandidates, userColor, llmConfig) {
  const compactDragons = (dragonCatalog || []).slice(0, 14).map((c) => ({
    dragon_id: c.dragon_id,
    color: c.color === 'B' ? '黑' : '白',
    stones_count: c.stones_count,
    min_liberties: c.min_liberties,
    zone: c.zone,
    position_role: c.position_role,
    corner_depth: c.corner_depth,
    near_current_action: c.near_current_action
  }));

  const compactCandidates = (topCandidates || []).slice(0, 3).map((m, idx) => ({
    rank: idx + 1,
    zone: _coordToZoneName(m.move),
    prior_pct: m.prior_pct
  }));

  return callLlmJson({
    llmConfig,
    modelKind: 'render', // Use full-strength model for deep natural-language intent & multi-tool planning
    temperature: 0,
    timeoutMs: 12000,
    systemPrompt: [
      '你是围棋私教系统的「多工具意图拆解与取证规划器」。',
      '你的职责是彻底听懂棋友的真实设想或担忧，并从确定性工具库中编排 1~2 个辅助取证工具，让 KataGo 一次性查全所有事实。',
      '只输出严格JSON：',
      '{"claim_type":"value|move|conclusion|variation","predicate":"can_make_territory|is_alive_or_strong|why_not_here|am_i_behind|what_if|forcing_exchange|sequence_order|moyo_invasion_tradeoff","user_hypothesis":"一句话复述棋友的真实设想或担忧","target_dragon_id":null|"D_B_1","secondary_tools":[{"tool":"check_dragon|verify_tenuki_fear|check_region","dragon_id":"D_B_1","zone":"右边","color":"B|W"}]}',
      '规则：',
      '1. 若棋友提及某块棋/大龙（如“角部大龙不安定”“外围黑棋”），必须结合 DRAGON_CATALOG 的 zone、position_role（区分“角部内侧”与“角部外围”）、color 和 user_color 选出最精准的 target_dragon_id。',
      '2. 若棋友表达担忧/前提假设（如“我怕角部大龙被杀才补的，不补去抢右边大场会怎样？”），请在 secondary_tools 中加入 {"tool":"verify_tenuki_fear","dragon_id":"对应龙ID"} 来验证脱先不补是否真会出事！',
      '3. 若棋友同时问到另一片区域的成空/模样，可在 secondary_tools 中加入 {"tool":"check_region","zone":"方位名","color":"B|W"}。',
      '4. 严禁编造不存在的 dragon_id 或任何棋盘坐标！不需要辅助工具时 secondary_tools 填 []。'
    ].join('\n'),
    userPayload: {
      question: raw,
      user_color: userColor === 'B' ? '黑' : '白',
      anchor_kinds: anchors.map((a) => a.kind),
      DRAGON_CATALOG: compactDragons,
      TOP_CANDIDATES_ZONES: compactCandidates,
      recent_questions: (recentHistory || []).slice(-3).map((h) => h.question)
    }
  });
}

module.exports = {
  reduceQuestionToProposition,
  resolvePerspective,
  buildSemanticDragonCatalog
};
