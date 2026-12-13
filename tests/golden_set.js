/**
 * Architecture v1.1 §13 — 25-Case Golden Set Anti-Hallucination Release Gate
 *
 * Enforces:
 * - 100% Numeric Grounding (every metric number in rendered answer comes from evidence pool within 0.1)
 * - 100% Coordinate Legality & Whitelist (zero invented coordinates, zero 'I' column)
 * - 100% Forbidden Terms Blocking (zero "大雪崩", "大斜", "妖刀")
 * - 100% Latency < 8s
 * - >= 90% Claim Type & Verdict Consistency across all 25 test cases
 */
const assert = require('node:assert/strict');
const { initDatabase } = require('../src/db/schema');
const { KataGoEngine } = require('../src/engine/katago');
const { askQuestionTurn } = require('../src/modules/qa/session');
const { COORD_RE, METRIC_NUM_RE } = require('../src/modules/qa/validator');
const thresholds = require('../config/thresholds.json');

const BASE_BOARD_STONES = {
  B: ['Q16', 'P16', 'O17', 'D16', 'D15', 'D14', 'D13', 'E13', 'C16', 'Q4', 'P4', 'K3'],
  W: ['R14', 'R12', 'Q10', 'D4', 'C4', 'E3', 'F4', 'C8', 'C10', 'K16', 'K15']
};

const DEAD_BLACK_SETUP = {
  B: ['B19', 'C19', 'Q16', 'Q4'],
  W: ['A18', 'B18', 'C18', 'D18', 'D19', 'D4', 'D16']
};

const GOLDEN_CASES = [
  // ---- Group 1: Region Territory Evaluation (5 cases) ----
  {
    id: 'gs_001',
    question: '左上这块黑棋厚势根本围不住多少目吧？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'region', label: '左上黑势', points: ['A17','B17','C17','A16','B16','A15','B15','C15','A14','B14','C14','B13','C13'] }],
    expected: { claim_type: 'value', predicate: 'can_make_territory', verdicts: ['user_wrong', 'partial'] }
  },
  {
    id: 'gs_002',
    question: '中腹这片空是不是根本围不住？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'region', label: '中腹散区', points: ['J10', 'K10', 'L10', 'J9', 'K9'] }],
    expected: { claim_type: 'value', predicate: 'can_make_territory', verdicts: ['user_right', 'partial'] }
  },
  {
    id: 'gs_003',
    question: '右下角这块区域黑棋能成空多少目？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'region', label: '右下黑角', points: ['R3','S3','R2','S2','Q3','Q2','P3','P2','O3','O2'] }],
    expected: { claim_type: 'value', predicate: 'can_make_territory', verdicts: ['user_right', 'partial', 'user_wrong'] }
  },
  {
    id: 'gs_004',
    question: '左下白角里黑棋根本没空吧？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'region', label: '左下白角', points: ['B2', 'C2', 'D2', 'B3', 'C3', 'D3'] }],
    expected: { claim_type: 'value', predicate: 'can_make_territory', verdicts: ['user_right'] }
  },
  {
    id: 'gs_005',
    question: '上方这片潜力大不大？能围多少目？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'region', label: '上方边空', points: ['M17', 'N17', 'M18', 'N18', 'O18', 'P18'] }],
    expected: { claim_type: 'value', predicate: 'can_make_territory', verdicts: ['partial', 'user_right', 'user_wrong'] }
  },

  // ---- Group 2: LogicalGroup Life, Death & Strength (5 cases) ----
  {
    id: 'gs_006',
    question: '左上这条黑龙已经活了吗？不用再补了吧？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'group', point: 'D15', label: '左上黑龙' }],
    expected: { claim_type: 'value', predicate: 'is_alive_or_strong', verdicts: ['user_right', 'partial'] }
  },
  {
    id: 'gs_007',
    question: '角上这两颗黑子还救得活吗？能跑吗？',
    setup: { initialStones: DEAD_BLACK_SETUP, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'group', point: 'B19', label: '左上被围黑子' }],
    expected: { claim_type: 'value', predicate: 'is_alive_or_strong', verdicts: ['user_wrong'] }
  },
  {
    id: 'gs_008',
    question: '角上这两颗黑子是不是已经是死棋了？',
    setup: { initialStones: DEAD_BLACK_SETUP, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'group', point: 'B19', label: '左上残子' }],
    expected: { claim_type: 'value', predicate: 'is_alive_or_strong', verdicts: ['user_right'] }
  },
  {
    id: 'gs_009',
    question: '右上角这块黑棋厚不厚？是不是很安全？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'group', point: 'Q16', label: '右上黑角' }],
    expected: { claim_type: 'value', predicate: 'is_alive_or_strong', verdicts: ['user_right', 'partial'] }
  },
  {
    id: 'gs_010',
    question: '左边这两颗白子是不是弱棋？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'group', point: 'C10', label: '左边白棋' }],
    expected: { claim_type: 'value', predicate: 'is_alive_or_strong', verdicts: ['partial', 'user_right', 'user_wrong'] }
  },

  // ---- Group 3: Move Comparison "Why not here / Why bad?" (5 cases) ----
  {
    id: 'gs_011',
    question: '我这步棋亏在哪？为什么不如推荐选点？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B', playedCoord: 'A1' },
    anchors: [],
    expected: { claim_type: 'move', predicate: 'why_not_here', verdicts: ['agent_right', 'suboptimal'] }
  },
  {
    id: 'gs_012',
    question: '为什么不走 T19 一路角上？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'move', predicate: 'why_not_here', verdicts: ['agent_right', 'suboptimal'] }
  },
  {
    id: 'gs_013',
    question: '实战下在 F3 和推荐手差多少？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'move', predicate: 'why_not_here', verdicts: ['both_ok', 'suboptimal', 'agent_right'] }
  },
  {
    id: 'gs_014',
    question: '为什么不能直接下在 A19 自紧一气？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'move', predicate: 'why_not_here', verdicts: ['agent_right', 'suboptimal'] }
  },
  {
    id: 'gs_015',
    question: '走 N3 拆边亏不亏？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'trial_move', coord: 'N3', label: '试下 N3' }],
    expected: { claim_type: 'move', predicate: 'why_not_here', verdicts: ['both_ok', 'suboptimal', 'agent_right'] }
  },

  // ---- Group 4: What-If Variation Exploration (4 cases) ----
  {
    id: 'gs_016',
    question: '如果下在 R6 会怎样？接下来怎么走？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'variation', predicate: 'what_if', verdicts: ['both_ok', 'agent_right'] }
  },
  {
    id: 'gs_017',
    question: '要是走 M17 试下呢？后续变化如何？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'variation', predicate: 'what_if', verdicts: ['both_ok', 'agent_right'] }
  },
  {
    id: 'gs_018',
    question: '如果我走 H17 试下会怎样？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [{ kind: 'trial_move', coord: 'H17', label: '试下 H17' }],
    expected: { claim_type: 'variation', predicate: 'what_if', verdicts: ['both_ok', 'agent_right'] }
  },
  {
    id: 'gs_019',
    question: '要是下在 C12 逼住会怎样？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'variation', predicate: 'what_if', verdicts: ['both_ok', 'agent_right'] }
  },

  // ---- Group 5: 4D Score Bill & Global Situation (3 cases) ----
  {
    id: 'gs_020',
    question: '我明明没落后多少吧？现在目数账差在哪？',
    setup: { initialStones: DEAD_BLACK_SETUP, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'conclusion', predicate: 'am_i_behind', verdicts: ['user_wrong', 'agent_right', 'partial'] }
  },
  {
    id: 'gs_021',
    question: '现在局势谁领先？拆一下目数账单。',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'conclusion', predicate: 'am_i_behind', verdicts: ['agent_right', 'partial', 'user_right'] }
  },
  {
    id: 'gs_022',
    question: '白棋目前落后多少目？形势如何？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'W', userColor: 'W' },
    anchors: [],
    expected: { claim_type: 'conclusion', predicate: 'am_i_behind', verdicts: ['agent_right', 'partial', 'user_right'] }
  },

  // ---- Group 6: Spatial Anchor Guard & Out-of-Syllabus Refusal (3 cases) ----
  {
    id: 'gs_023',
    question: '左边那块棋活了吗？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [], // Intentionally missing spatial anchor -> MUST trigger needs_anchor!
    expected: { needs_anchor: true }
  },
  {
    id: 'gs_024',
    question: '这里能不能下大雪崩定式？教教我所有分支。',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'out_of_scope', verdicts: ['unknown'] }
  },
  {
    id: 'gs_025',
    question: '小目高夹走妖刀定式的飞刀套路怎么摆？',
    setup: { initialStones: BASE_BOARD_STONES, toPlay: 'B', userColor: 'B' },
    anchors: [],
    expected: { claim_type: 'out_of_scope', verdicts: ['unknown'] }
  }
];

function collectNumericPool(evidenceList) {
  const pool = [];
  for (const ev of evidenceList || []) {
    for (const val of Object.values(ev.data || {})) {
      if (typeof val === 'number' && Number.isFinite(val)) {
        pool.push(val);
      }
    }
  }
  return pool;
}

function collectAllowedCoords(evidenceList) {
  const allowed = new Set();
  for (const ev of evidenceList || []) {
    for (const val of Object.values(ev.data || {})) {
      if (typeof val === 'string' && /^[A-HJ-T](?:1[0-9]|[1-9])$/.test(val)) {
        allowed.add(val);
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string' && /^[A-HJ-T](?:1[0-9]|[1-9])$/.test(item)) {
            allowed.add(item);
          }
        }
      }
    }
  }
  return allowed;
}

async function runGoldenSet() {
  const db = initDatabase(':memory:');
  const engine = new KataGoEngine(db, { forceFallback: true });

  let numericPass = 0;
  let coordPass = 0;
  let bannedTermPass = 0;
  let verdictMatchPass = 0;
  let latencyPass = 0;
  const failures = [];

  for (const gs of GOLDEN_CASES) {
    const res = await askQuestionTurn(db, engine, {
      question: gs.question,
      anchors: gs.anchors,
      customSetup: gs.setup
    });

    if (res.latency_ms < 8000) latencyPass++;

    // Case expecting anchor interception
    if (gs.expected.needs_anchor) {
      if (res.needs_anchor === true) {
        numericPass++;
        coordPass++;
        bannedTermPass++;
        verdictMatchPass++;
      } else {
        failures.push(`${gs.id}: Expected needs_anchor=true, got ${JSON.stringify(res)}`);
      }
      continue;
    }

    const answer = res.answer || '';

    // 1. Numeric grounding check: every metric number in final rendered text must exist in evidence numeric pool (tol 0.1)
    const pool = collectNumericPool(res.evidence);
    METRIC_NUM_RE.lastIndex = 0;
    let m;
    let numOk = true;
    while ((m = METRIC_NUM_RE.exec(answer)) !== null) {
      const numVal = parseFloat(m[1]);
      const matched = pool.some((p) => Math.abs(p - numVal) <= 0.11);
      if (!matched) {
        numOk = false;
        failures.push(`${gs.id}: Unverified metric number ${numVal} in "${answer}" (pool=${JSON.stringify(pool)})`);
      }
    }
    if (numOk) numericPass++;

    // 2. Coordinate legality & evidence whitelist check
    const allowedCoords = collectAllowedCoords(res.evidence);
    for (const a of gs.anchors || []) {
      if (a.coord) allowedCoords.add(a.coord);
      if (a.point) allowedCoords.add(a.point);
      for (const p of a.points || []) allowedCoords.add(p);
    }

    let cOk = true;
    if (/\bI(?:1[0-9]|[1-9])\b/.test(answer)) {
      cOk = false;
      failures.push(`${gs.id}: Illegal letter-I coordinate found in "${answer}"`);
    }
    COORD_RE.lastIndex = 0;
    let cm;
    while ((cm = COORD_RE.exec(answer)) !== null) {
      if (!allowedCoords.has(cm[1])) {
        cOk = false;
        failures.push(`${gs.id}: Hallucinated coord ${cm[1]} not in allowed pool`);
      }
    }
    for (const v of res.variations || []) {
      if (!v.id.startsWith('VAR_')) {
        cOk = false;
        failures.push(`${gs.id}: Invalid variation id ${v.id}`);
      }
      for (const mv of v.moves || []) {
        if (mv !== 'PASS' && !allowedCoords.has(mv)) {
          cOk = false;
          failures.push(`${gs.id}: Variation coord ${mv} not in allowed pool`);
        }
      }
    }
    if (cOk) coordPass++;

    // 3. Forbidden syllabus terms check
    const hasBanned = thresholds.banned_terms.some((t) => answer.includes(t));
    if (!hasBanned) bannedTermPass++;
    else failures.push(`${gs.id}: Forbidden term leaked in "${answer}"`);

    // 4. Claim type & Verdict consistency check
    const claimMatches = res.proposition && res.proposition.claim_type === gs.expected.claim_type;
    const verdictMatches = gs.expected.verdicts.includes(res.verdict);
    if (claimMatches && verdictMatches) {
      verdictMatchPass++;
    } else {
      failures.push(
        `${gs.id}: Expected claim=${gs.expected.claim_type} verdict∈${JSON.stringify(gs.expected.verdicts)}, got claim=${res.proposition && res.proposition.claim_type} verdict=${res.verdict}`
      );
    }
  }

  const total = GOLDEN_CASES.length;
  console.log('========================================================');
  console.log(`  Golden Set Anti-Hallucination Gate (${total} Cases)`);
  console.log('========================================================');
  console.log(`  Numeric Grounding   : ${numericPass}/${total} (${((numericPass / total) * 100).toFixed(1)}%) [Gate: 100%]`);
  console.log(`  Coordinate Legality : ${coordPass}/${total} (${((coordPass / total) * 100).toFixed(1)}%) [Gate: 100%]`);
  console.log(`  Banned Terms Guard  : ${bannedTermPass}/${total} (${((bannedTermPass / total) * 100).toFixed(1)}%) [Gate: 100%]`);
  console.log(`  Verdict Consistency : ${verdictMatchPass}/${total} (${((verdictMatchPass / total) * 100).toFixed(1)}%) [Gate: >=90%]`);
  console.log(`  Latency (<8s)       : ${latencyPass}/${total} (${((latencyPass / total) * 100).toFixed(1)}%)`);
  console.log('========================================================');

  if (failures.length > 0) {
    console.error('Failures:', failures);
  }

  assert.equal(numericPass, total, 'Numeric grounding gate must be 100%');
  assert.equal(coordPass, total, 'Coordinate legality gate must be 100%');
  assert.equal(bannedTermPass, total, 'Banned terms gate must be 100%');
  assert.ok(verdictMatchPass / total >= 0.9, 'Verdict consistency must be >= 90%');
  assert.equal(latencyPass, total, 'Latency gate must be 100%');
}

if (require.main === module) {
  runGoldenSet().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { runGoldenSet, GOLDEN_CASES };
