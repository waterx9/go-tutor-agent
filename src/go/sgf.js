const { sgfToCoord } = require('./board');

/**
 * Sniff buffer encoding: do NOT trust SGF CA[...] tag (Fox omits CA).
 * Strict UTF-8 first, fallback to GBK.
 */
function decodeSgfBuffer(rawInput) {
  if (typeof rawInput === 'string') {
    return { text: rawInput, encoding: 'utf-8' };
  }
  const buf = Buffer.isBuffer(rawInput) ? rawInput : Buffer.from(rawInput);
  try {
    const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
    return { text: utf8Decoder.decode(buf), encoding: 'utf-8' };
  } catch {
    const gbkDecoder = new TextDecoder('gbk', { fatal: false });
    return { text: gbkDecoder.decode(buf), encoding: 'gbk' };
  }
}

/**
 * Normalize Fox Chinese ranks ("12级" -> "12k", "3段" -> "3d", "9段" -> "9d")
 */
function normalizeRank(rawRank) {
  if (!rawRank) return '12k';
  const s = String(rawRank).trim();
  const kMatch = /(\d+)\s*(?:级|[kK])/.exec(s);
  if (kMatch) return `${kMatch[1]}k`;
  const dMatch = /(\d+)\s*(?:段|[dD])/.exec(s);
  if (dMatch) return `${dMatch[1]}d`;
  const pMatch = /(\d+)\s*(?:[pP]|职业)/.exec(s);
  if (pMatch) return `${pMatch[1]}p`;
  return s;
}

/**
 * Recursive SGF tree parser handling escaped brackets inside C[...] and multi-branch variations.
 */
function parseSgfTree(text) {
  let i = 0;
  const len = text.length;

  function skipWs() {
    while (i < len && /\s/.test(text[i])) i++;
  }

  function readPropIdent() {
    let id = '';
    while (i < len && /[A-Za-z]/.test(text[i])) {
      id += text[i++];
    }
    return id.toUpperCase();
  }

  function readPropValue() {
    // Assumes text[i] === '['
    i++;
    let val = '';
    while (i < len) {
      const ch = text[i++];
      if (ch === '\\' && i < len) {
        val += text[i++];
      } else if (ch === ']') {
        break;
      } else {
        val += ch;
      }
    }
    return val;
  }

  function parseNode() {
    // Assumes text[i] === ';'
    i++;
    const props = {};
    while (i < len) {
      skipWs();
      if (i >= len || text[i] === ';' || text[i] === '(' || text[i] === ')') break;
      const ident = readPropIdent();
      if (!ident) {
        i++;
        continue;
      }
      skipWs();
      const values = [];
      while (i < len && text[i] === '[') {
        values.push(readPropValue());
        skipWs();
      }
      if (props[ident]) {
        props[ident].push(...values);
      } else {
        props[ident] = values;
      }
    }
    return { props, children: [] };
  }

  function parseSequence() {
    // Assumes text[i] === '('
    i++;
    let root = null;
    let current = null;

    while (i < len) {
      skipWs();
      if (i >= len) break;
      const ch = text[i];
      if (ch === ';') {
        const node = parseNode();
        if (!root) {
          root = node;
          current = node;
        } else {
          current.children.push(node);
          current = node;
        }
      } else if (ch === '(') {
        const childTree = parseSequence();
        if (childTree) {
          if (!root) {
            root = childTree;
            current = childTree;
          } else {
            current.children.push(childTree);
          }
        }
      } else if (ch === ')') {
        i++;
        break;
      } else {
        i++;
      }
    }
    return root;
  }

  while (i < len && text[i] !== '(') i++;
  if (i >= len) throw new Error('Invalid SGF: missing opening parenthesis "("');
  return parseSequence();
}

/**
 * Extract longest path from SGF tree as main game line; count ignored analysis branches.
 */
function extractLongestPath(rootNode) {
  let branchCounter = 0;

  function dfs(node) {
    if (!node.children || node.children.length === 0) {
      return [node];
    }
    if (node.children.length > 1) {
      branchCounter += node.children.length - 1;
    }
    let bestSub = [];
    for (const child of node.children) {
      const candidate = dfs(child);
      if (candidate.length > bestSub.length) {
        bestSub = candidate;
      }
    }
    return [node, ...bestSub];
  }

  const mainNodes = dfs(rootNode);
  return { mainNodes, ignoredBranchesCount: branchCounter };
}

/**
 * Fox Go SGF Parser implementing Architecture v1.1 §2.1 rules:
 * - UTF-8 / GBK sniffing
 * - KM >= 50 under Chinese rules -> KM / 50 (e.g., KM[375] -> 7.5)
 * - Handicap games explicitly intercepted (even-game focus per user requirement)
 * - Longest path selected; C[...] stripped and never used as evidence
 * - 3-tier time diagnostics detection (BL/WL vs TM/TC/TT vs none)
 */
function parseFoxSgf(rawInput, userPlayerName = null) {
  const { text, encoding } = decodeSgfBuffer(rawInput);
  const root = parseSgfTree(text);
  const rootProps = root.props || {};

  const sz = parseInt((rootProps.SZ && rootProps.SZ[0]) || '19', 10);
  if (sz !== 19) {
    const err = new Error(`暂仅支持 19 路棋谱（当前棋谱为 ${sz} 路）`);
    err.code = 'BOARD_SIZE_UNSUPPORTED';
    throw err;
  }

  // Handicap check: prioritize AB stone count, also check HA > 0
  const abCount = (rootProps.AB || []).filter(Boolean).length;
  const haProp = parseInt((rootProps.HA && rootProps.HA[0]) || '0', 10) || 0;
  const handicap = abCount > 0 ? abCount : haProp;
  if (handicap > 0) {
    const err = new Error(`检测到让子局（让 ${handicap} 子）。让子棋功能作为后续补充暂不启用，请导入分先对局棋谱。`);
    err.code = 'HANDICAP_UNSUPPORTED';
    throw err;
  }

  const rawRule = ((rootProps.RU && rootProps.RU[0]) || 'Chinese').trim();
  const isChinese = /chinese|中国|cn/i.test(rawRule);
  const rawKm = parseFloat((rootProps.KM && rootProps.KM[0]) || (isChinese ? '7.5' : '6.5'));
  let komi = Number.isFinite(rawKm) ? rawKm : 7.5;
  if (isChinese && komi >= 50) {
    // Fox Chinese komi in "stones * 100": KM[375] = 3.75 stones = 7.5 mu
    komi = komi / 50;
  }

  const blackName = (rootProps.PB && rootProps.PB[0]) || '黑方';
  const whiteName = (rootProps.PW && rootProps.PW[0]) || '白方';
  const blackRank = normalizeRank(rootProps.BR && rootProps.BR[0]);
  const whiteRank = normalizeRank(rootProps.WR && rootProps.WR[0]);
  const result = (rootProps.RE && rootProps.RE[0]) || 'Unknown';
  const playedAt = (rootProps.DT && rootProps.DT[0]) || new Date().toISOString().slice(0, 10);

  const { mainNodes, ignoredBranchesCount } = extractLongestPath(root);

  const moves = [];
  let strippedCommentsCount = 0;
  let blWlCount = 0;

  for (const node of mainNodes) {
    const p = node.props;
    if (p.C && p.C.length > 0) {
      strippedCommentsCount += p.C.length;
    }
    const hasB = Array.isArray(p.B);
    const hasW = Array.isArray(p.W);
    if (!hasB && !hasW) continue;

    const color = hasB ? 'B' : 'W';
    const rawSgfCoord = hasB ? p.B[0] : p.W[0];
    const coord = sgfToCoord(rawSgfCoord);
    if (!coord) continue;

    let timeLeft = null;
    if (color === 'B' && p.BL && p.BL[0] !== undefined) {
      timeLeft = parseFloat(p.BL[0]);
      if (Number.isFinite(timeLeft)) blWlCount++;
    } else if (color === 'W' && p.WL && p.WL[0] !== undefined) {
      timeLeft = parseFloat(p.WL[0]);
      if (Number.isFinite(timeLeft)) blWlCount++;
    }

    moves.push({
      moveNo: moves.length + 1,
      color,
      coord,
      sgfCoord: rawSgfCoord,
      timeLeft: Number.isFinite(timeLeft) ? timeLeft : null
    });
  }

  const hasGlobalTime = Boolean(rootProps.TM || rootProps.TC || rootProps.TT);
  const hasTimeData = blWlCount > 0;
  const timeLevel = hasTimeData ? 'full' : hasGlobalTime ? 'global_only' : 'none';

  // Determine user's color
  let userColor = 'B';
  if (userPlayerName) {
    if (whiteName.toLowerCase() === userPlayerName.toLowerCase()) userColor = 'W';
    else if (blackName.toLowerCase() === userPlayerName.toLowerCase()) userColor = 'B';
  }

  return {
    encoding,
    rules: isChinese ? 'chinese' : rawRule.toLowerCase(),
    rawKomi: rawKm,
    komi,
    handicap: 0,
    blackName,
    whiteName,
    blackRank,
    whiteRank,
    result,
    playedAt,
    userColor,
    moves,
    totalMoves: moves.length,
    hasTimeData,
    timeLevel,
    meta: {
      encoding,
      rawKomi: rawKm,
      ignoredBranchesCount,
      strippedCommentsCount,
      ap: (rootProps.AP && rootProps.AP[0]) || null,
      tm: (rootProps.TM && rootProps.TM[0]) || null,
      tc: (rootProps.TC && rootProps.TC[0]) || null,
      tt: (rootProps.TT && rootProps.TT[0]) || null
    }
  };
}

module.exports = {
  decodeSgfBuffer,
  normalizeRank,
  parseSgfTree,
  parseFoxSgf
};
