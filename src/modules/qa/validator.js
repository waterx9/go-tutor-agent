const thresholds = require('../../../config/thresholds.json');

// Matches {{ev_001.ownership_sum}}
const SLOT_RE = /\{\{([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\}\}/g;

// Strict 19x19 Go coordinate regex: excludes letter 'I', requires standalone word boundary (won't match VAR_1)
const COORD_RE = /\b([A-HJ-T](?:1[0-9]|[1-9]))\b/g;

// Only intercepts bare metric numbers carrying quantitative Go units (allows "点三三", "拆二", "两只眼", "第2手")
const METRIC_NUM_RE = /([+-]?\d+(?:\.\d+)?)\s*(目|%|胜率|气)/g;

function resolveSlotValue(evidenceMap, evId, field) {
  const ev = evidenceMap.get(evId);
  if (!ev || !ev.data) return undefined;
  const val = ev.data[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'number') {
    return Number.isInteger(val) ? String(val) : Number(val.toFixed(1)).toString();
  }
  return String(val);
}

function renderSlots(template, evidenceMap) {
  return String(template || '').replace(SLOT_RE, (_, evId, field) => {
    const resolved = resolveSlotValue(evidenceMap, evId, field);
    return resolved !== undefined ? resolved : `{{${evId}.${field}}}`;
  });
}

/**
 * Programmatic Anti-Hallucination Gatekeeper (Architecture v1.1 §9.2 & §13)
 * Assertions:
 * 1. Slot integrity: every {{ev_x.field}} resolves cleanly from evidenceMap
 * 2. Zero unslotted metric numbers: bare "15 目" / "60%" / "3 气" outside slots is blocked
 * 3. Coordinate whitelist: all board coords in prose & variations belong to allowedCoords (letter 'I' impossible)
 * 4. Variation ID convention: all variation IDs start with "VAR_" (never colliding with L1..L19)
 * 5. Banned advanced joseki terms blocked ("大雪崩", "大斜", "妖刀")
 * 6. No conclusion without evidence: verdict !== 'unknown' requires non-empty valid used_evidence
 */
function validateRenderedOutput(llmOutput, evidenceBundle) {
  if (!llmOutput || typeof llmOutput !== 'object') {
    return { ok: false, reason: 'invalid_json', detail: 'Output is not an object' };
  }

  const template = String(llmOutput.template || '');
  const verdict = String(llmOutput.verdict || 'unknown');
  const usedEvidence = Array.isArray(llmOutput.used_evidence) ? llmOutput.used_evidence : [];
  const variations = Array.isArray(llmOutput.variations) ? llmOutput.variations : [];
  const evidenceMap = evidenceBundle.byId; // Map<evId, { kind, data }>
  const allowedCoords = evidenceBundle.allowedCoords; // Set<string>

  // 1. Check all {{ev_id.field}} slots exist in evidenceMap
  const referencedEvIds = new Set();
  let slotMatch;
  SLOT_RE.lastIndex = 0;
  while ((slotMatch = SLOT_RE.exec(template)) !== null) {
    const [, evId, field] = slotMatch;
    referencedEvIds.add(evId);
    const val = resolveSlotValue(evidenceMap, evId, field);
    if (val === undefined) {
      return {
        ok: false,
        reason: 'invalid_slot',
        detail: `Unresolvable slot {{${evId}.${field}}}`
      };
    }
  }

  // 2. Replace slots with placeholder token [SLOT_VAL] so metric regex checks ONLY unslotted prose
  const stripped = template.replace(SLOT_RE, '[SLOT_VAL]');
  METRIC_NUM_RE.lastIndex = 0;
  const bareMetric = METRIC_NUM_RE.exec(stripped);
  if (bareMetric) {
    return {
      ok: false,
      reason: 'unslotted_metric_number',
      detail: `Bare metric number "${bareMetric[0]}" must come from an evidence slot`
    };
  }

  // Also check explicitly forbidden raw letter-I coordinate hallucinations like I10, I4
  const illegalICoord = /\bI(?:1[0-9]|[1-9])\b/.exec(stripped);
  if (illegalICoord) {
    return {
      ok: false,
      reason: 'illegal_coord_I',
      detail: `Go board has no 'I' column: ${illegalICoord[0]}`
    };
  }
  const outOfRangeCoord = /\b[A-Z](?:2[0-9]|[3-9][0-9]|0)\b/.exec(stripped);
  if (outOfRangeCoord) {
    return {
      ok: false,
      reason: 'coord_out_of_range',
      detail: `Out-of-board coordinate: ${outOfRangeCoord[0]}`
    };
  }

  // 3. Variation ID naming, variation move legality & strict deduplication
  const allCoordsFound = new Set();
  const seenVarPrefixes = new Set();
  for (const v of variations) {
    if (!v.id || !String(v.id).startsWith('VAR_')) {
      return {
        ok: false,
        reason: 'invalid_var_id',
        detail: `Variation id "${v.id}" must start with "VAR_"`
      };
    }
    const movesArr = (v.moves || []).map((m) => String(m).toUpperCase());
    if (movesArr.length > 0) {
      const prefixKey = movesArr.slice(0, 3).join(',');
      if (seenVarPrefixes.has(prefixKey)) {
        return {
          ok: false,
          reason: 'duplicate_variations',
          detail: `Duplicate variation "${v.id}" has identical opening sequence (${prefixKey})`
        };
      }
      seenVarPrefixes.add(prefixKey);
    }
    for (const upper of movesArr) {
      if (upper !== 'PASS') allCoordsFound.add(upper);
    }
  }

  // Extract coordinates in prose
  COORD_RE.lastIndex = 0;
  let cm;
  while ((cm = COORD_RE.exec(stripped)) !== null) {
    allCoordsFound.add(cm[1].toUpperCase());
  }

  for (const coord of allCoordsFound) {
    if (!allowedCoords.has(coord)) {
      return {
        ok: false,
        reason: 'hallucinated_coord',
        detail: `Coordinate ${coord} is not present in verified evidence pool`
      };
    }
  }

  // 4. Banned advanced terms check
  for (const banned of thresholds.banned_terms) {
    if (stripped.includes(banned)) {
      return {
        ok: false,
        reason: 'banned_term',
        detail: `Forbidden out-of-syllabus term: ${banned}`
      };
    }
  }

  // 5. No verdict without valid evidence
  const nonUnknown = verdict !== 'unknown' && verdict !== 'insufficient_evidence';
  if (nonUnknown) {
    if (usedEvidence.length === 0) {
      return {
        ok: false,
        reason: 'unsupported_verdict',
        detail: `Verdict "${verdict}" requires non-empty used_evidence`
      };
    }
    for (const eid of usedEvidence) {
      if (!evidenceMap.has(eid)) {
        return {
          ok: false,
          reason: 'unknown_evidence_id',
          detail: `Evidence ID "${eid}" does not exist`
        };
      }
    }
  }

  const renderedText = renderSlots(template, evidenceMap);
  return {
    ok: true,
    rendered_text: renderedText,
    template_text: template,
    used_evidence: Array.from(new Set([...usedEvidence, ...referencedEvIds])),
    variations
  };
}

module.exports = {
  validateRenderedOutput,
  renderSlots,
  SLOT_RE,
  COORD_RE,
  METRIC_NUM_RE
};
