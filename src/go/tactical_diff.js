const { SIZE, coordToXY, xyToCoord, neighbors, oppositeColor } = require('./board');
const { analyzeBoard } = require('./analyzer');
const { decomposeScoreLead } = require('./features');

const ZONE_NAMES = [
  '左上角', '右上角', '左下角', '右下角',
  '上边', '下边', '左边', '右边', '中腹'
];

function manhattan(coordA, coordB) {
  const a = coordToXY(coordA);
  const b = coordToXY(coordB);
  if (!a || !b || a.pass || b.pass) return 99;
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function getZoneIndex(x, y) {
  if (x <= 5 && y <= 5) return 0; // 左上角
  if (x >= 13 && y <= 5) return 1; // 右上角
  if (x <= 5 && y >= 13) return 2; // 左下角
  if (x >= 13 && y >= 13) return 3; // 右下角
  if (y <= 4) return 4; // 上边
  if (y >= 14) return 5; // 下边
  if (x <= 4) return 6; // 左边
  if (x >= 14) return 7; // 右边
  return 8; // 中腹
}

/**
 * Dim 4: 9-Zone Ownership Swing between Variation A and Variation B (in perspectiveColor view).
 * Positive delta means Variation B gains more in that zone than Variation A.
 */
function computeNineZoneSwings(ownA, ownB, perspectiveColor = 'B') {
  const sign = perspectiveColor === 'B' ? 1 : -1;
  const diffs = new Array(9).fill(0);
  if (Array.isArray(ownA) && ownA.length === 361 && Array.isArray(ownB) && ownB.length === 361) {
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const idx = y * SIZE + x;
        const z = getZoneIndex(x, y);
        diffs[z] += (ownB[idx] - ownA[idx]) * sign;
      }
    }
  }

  const zones = ZONE_NAMES.map((name, i) => ({
    zone: name,
    delta_mu: Number(diffs[i].toFixed(1))
  }));

  const significant = zones
    .filter((z) => Math.abs(z.delta_mu) >= 1.2)
    .sort((a, b) => Math.abs(b.delta_mu) - Math.abs(a.delta_mu));

  const gained = significant.filter((z) => z.delta_mu > 0).slice(0, 2);
  const lost = significant.filter((z) => z.delta_mu < 0).slice(0, 2);

  let tradeoffZh = '两路变化各区域得失接近';
  if (gained.length > 0 && lost.length > 0) {
    tradeoffZh = `在${gained.map((g) => g.zone).join('、')}略有收获，但在${lost.map((l) => l.zone).join('、')}受损更重`;
  } else if (lost.length > 0) {
    tradeoffZh = `主要在${lost.map((l) => l.zone).join('、')}净损实地或厚薄`;
  } else if (gained.length > 0) {
    tradeoffZh = `主要在${gained.map((g) => g.zone).join('、')}净增优势`;
  }

  return {
    zones,
    top_swings: significant.slice(0, 4),
    zone_tradeoff_zh: tradeoffZh
  };
}

/**
 * Dim 3: Deterministic Shape Flaws Detector
 * Detects: empty_triangle (愚形空三角), self_atari (自撞气), early_low_crawl (过早爬二路/一路), split_shape (裂形)
 */
function detectShapeFlaws(boardBefore, color, coord) {
  const flaws = [];
  const labelsZh = [];
  const xy = coordToXY(coord);
  if (!xy || xy.pass || !boardBefore.isLegal(color, coord)) {
    return { flaws, labels_zh: labelsZh, summary_zh: '无明显棋形缺陷' };
  }

  const { x, y } = xy;
  const opp = oppositeColor(color);
  const sim = boardBefore.clone();
  const playRes = sim.play(color, coord);
  const capturedAny = playRes.captured && playRes.captured.length > 0;

  // 1. Self-atari (when not capturing)
  const selfGroup = sim._collectGroup(x, y);
  if (!capturedAny && selfGroup.liberties.size === 1) {
    flaws.push('self_atari');
    labelsZh.push('自撞气成一气');
  }

  // 2. Empty triangle (2x2 square with 3 friendly stones and 1 empty corner, no capture)
  if (!capturedAny) {
    const offsets = [
      [0, 0], [-1, 0], [0, -1], [-1, -1]
    ];
    let hasEmptyTri = false;
    for (const [ox, oy] of offsets) {
      const bx = x + ox;
      const by = y + oy;
      if (bx < 0 || by < 0 || bx + 1 >= SIZE || by + 1 >= SIZE) continue;
      let ownCnt = 0;
      let emptyCnt = 0;
      for (let dx = 0; dx <= 1; dx++) {
        for (let dy = 0; dy <= 1; dy++) {
          const c = sim.get(bx + dx, by + dy);
          if (c === color) ownCnt++;
          else if (c === null) emptyCnt++;
        }
      }
      if (ownCnt === 3 && emptyCnt === 1) {
        hasEmptyTri = true;
        break;
      }
    }
    if (hasEmptyTri) {
      flaws.push('empty_triangle');
      labelsZh.push('愚形空三角');
    }
  }

  // 3. Early low crawl (moveNumber < 70 on 1st/2nd line adjacent to own stone on same low line)
  const minEdge = Math.min(x, y, SIZE - 1 - x, SIZE - 1 - y);
  if (boardBefore.moveNumber < 70 && minEdge <= 1) {
    const adjOwnLow = neighbors(x, y).some(([nx, ny]) => {
      const nEdge = Math.min(nx, ny, SIZE - 1 - nx, SIZE - 1 - ny);
      return boardBefore.get(nx, ny) === color && nEdge === minEdge;
    });
    const adjOpp = neighbors(x, y).some(([nx, ny]) => boardBefore.get(nx, ny) === opp);
    if (adjOwnLow && adjOpp) {
      flaws.push('early_low_crawl');
      labelsZh.push('过早低位爬行效率偏低');
    }
  }

  // 4. Split shape (diagonally adjacent to own stone while both shoulders are occupied by enemy)
  const diagDirs = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  for (const [dx, dy] of diagDirs) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= SIZE || ny >= SIZE) continue;
    if (boardBefore.get(nx, ny) === color) {
      if (boardBefore.get(x + dx, y) === opp && boardBefore.get(x, y + dy) === opp) {
        flaws.push('split_shape');
        labelsZh.push('被对手双跨裂形');
        break;
      }
    }
  }

  return {
    flaws,
    labels_zh: labelsZh,
    summary_zh: labelsZh.length > 0 ? labelsZh.join('、') : '棋形端正无明显缺陷'
  };
}

/**
 * Dim 7: Deterministic 30-step Ladder Simulator (征子计算器)
 */
function simulateLadder(boardBefore, attackerColor, firstMoveCoord, maxPlies = 30) {
  const xy = coordToXY(firstMoveCoord);
  if (!xy || xy.pass || !boardBefore.isLegal(attackerColor, firstMoveCoord)) {
    return { is_ladder: false, result: 'none', plies: 0, target_stones: 0, breaker_coord: null };
  }

  const opp = oppositeColor(attackerColor);
  const sim = boardBefore.clone();
  sim.play(attackerColor, firstMoveCoord);

  // Find adjacent enemy chain now in atari (1 liberty)
  let targetXY = null;
  let targetGroup = null;
  for (const [nx, ny] of neighbors(xy.x, xy.y)) {
    if (sim.get(nx, ny) === opp) {
      const g = sim._collectGroup(nx, ny);
      if (g.liberties.size === 1) {
        targetXY = [nx, ny];
        targetGroup = g;
        break;
      }
    }
  }

  if (!targetXY || !targetGroup) {
    return { is_ladder: false, result: 'none', plies: 0, target_stones: 0, breaker_coord: null };
  }

  let plies = 1;
  let curGroup = targetGroup;
  let curAnchor = targetXY;

  while (plies < maxPlies) {
    // Defender must play the unique liberty to escape
    const libIdx = Array.from(curGroup.liberties)[0];
    const lx = libIdx % SIZE;
    const ly = Math.floor(libIdx / SIZE);
    const defCoord = xyToCoord(lx, ly);

    if (!sim.isLegal(opp, defCoord)) {
      return {
        is_ladder: plies >= 3,
        result: 'captures',
        plies,
        target_stones: curGroup.stones.length,
        breaker_coord: null
      };
    }

    const defPlay = sim.play(opp, defCoord);
    plies++;

    // If defender captures an attacking stone, ladder fails immediately!
    if (defPlay.captured && defPlay.captured.length > 0) {
      return {
        is_ladder: plies >= 3,
        result: 'escapes',
        plies,
        target_stones: curGroup.stones.length,
        breaker_coord: defCoord
      };
    }

    const afterDef = sim._collectGroup(curAnchor[0], curAnchor[1]);
    if (afterDef.liberties.size >= 3) {
      // Escaped into open space or connected to a ladder breaker!
      return {
        is_ladder: plies >= 3,
        result: 'escapes',
        plies,
        target_stones: afterDef.stones.length,
        breaker_coord: defCoord
      };
    }
    if (afterDef.liberties.size <= 1) {
      return {
        is_ladder: plies >= 3,
        result: 'captures',
        plies,
        target_stones: afterDef.stones.length,
        breaker_coord: null
      };
    }

    // Defender has exactly 2 liberties: attacker tries both and picks the one that keeps chasing
    const candLibs = Array.from(afterDef.liberties).map((idx) => {
      const cx = idx % SIZE;
      const cy = Math.floor(idx / SIZE);
      return { cx, cy, coord: xyToCoord(cx, cy) };
    });

    let bestChoice = null;
    for (const c of candLibs) {
      if (!sim.isLegal(attackerColor, c.coord)) continue;
      const testSim = sim.clone();
      testSim.play(attackerColor, c.coord);
      const attSelf = testSim._collectGroup(c.cx, c.cy);
      if (attSelf.liberties.size <= 1) continue; // Don't self-atari while chasing
      const oppAfter = testSim._collectGroup(curAnchor[0], curAnchor[1]);
      if (oppAfter.liberties.size !== 1) continue;

      // Look ahead 1 ply: simulate defender's forced escape and check defender's resulting liberty count!
      const nextLibIdx = Array.from(oppAfter.liberties)[0];
      const nlx = nextLibIdx % SIZE;
      const nly = Math.floor(nextLibIdx / SIZE);
      const nextDefCoord = xyToCoord(nlx, nly);
      let defNextLibs = 0;
      let defCapturesAttacker = false;
      if (testSim.isLegal(opp, nextDefCoord)) {
        const nextPlay = testSim.play(opp, nextDefCoord);
        if (nextPlay.captured && nextPlay.captured.length > 0) {
          defCapturesAttacker = true;
        }
        defNextLibs = testSim._collectGroup(curAnchor[0], curAnchor[1]).liberties.size;
      }

      if (defCapturesAttacker) continue;
      const edgeDist = Math.min(nlx, nly, SIZE - 1 - nlx, SIZE - 1 - nly);
      // Strongly prefer keeping defender at <= 2 liberties (true ladder chase), then pushing toward edge
      const score = -defNextLibs * 10 - edgeDist * 0.5 + attSelf.liberties.size * 0.2;
      if (!bestChoice || score > bestChoice.score) {
        bestChoice = { ...c, score };
      }
    }

    if (!bestChoice) {
      return {
        is_ladder: plies >= 3,
        result: 'escapes',
        plies,
        target_stones: afterDef.stones.length,
        breaker_coord: defCoord
      };
    }

    sim.play(attackerColor, bestChoice.coord);
    plies++;
    curGroup = sim._collectGroup(curAnchor[0], curAnchor[1]);
    if (curGroup.liberties.size === 0) {
      return {
        is_ladder: plies >= 3,
        result: 'captures',
        plies,
        target_stones: afterDef.stones.length,
        breaker_coord: null
      };
    }
  }

  return {
    is_ladder: true,
    result: 'escapes',
    plies,
    target_stones: curGroup.stones.length,
    breaker_coord: null
  };
}

/**
 * Dim 7: Specific Tesuji Detector
 * Detects: double_atari, throw_in_snapback, connect_and_die, ladder, net_geta,
 *          squeeze_roll, wedge, underneath_connect, vital_eye_point, sacrifice_sabaki
 */
function detectTesuji(boardBefore, color, coord, ownBefore = null, ownAfter = null) {
  const tags = [];
  const labelsZh = [];
  const xy = coordToXY(coord);
  if (!xy || xy.pass || !boardBefore.isLegal(color, coord)) {
    return { tags, labels_zh: labelsZh, ladder: null, summary_zh: '常规行棋' };
  }

  const { x, y } = xy;
  const opp = oppositeColor(color);
  const sim = boardBefore.clone();
  const playRes = sim.play(color, coord);
  const capturedCount = (playRes.captured || []).length;
  const selfGroup = sim._collectGroup(x, y);

  // Collect unique adjacent enemy chains after move
  const adjOppGroups = [];
  const seenOppKeys = new Set();
  for (const [nx, ny] of neighbors(x, y)) {
    if (sim.get(nx, ny) === opp) {
      const g = sim._collectGroup(nx, ny);
      const key = g.stones.map(([sx, sy]) => `${sx},${sy}`).sort().join('|');
      if (!seenOppKeys.has(key)) {
        seenOppKeys.add(key);
        adjOppGroups.push(g);
      }
    }
  }

  const atariOppGroups = adjOppGroups.filter((g) => g.liberties.size === 1);

  // 1. Double atari (双打吃)
  if (atariOppGroups.length >= 2) {
    tags.push('double_atari');
    labelsZh.push('双打吃手筋');
  }

  // 2. Throw-in / Snapback (扑 / 倒扑)
  if (selfGroup.stones.length === 1 && selfGroup.liberties.size === 1 && capturedCount === 0) {
    const capLibIdx = Array.from(selfGroup.liberties)[0];
    const clx = capLibIdx % SIZE;
    const cly = Math.floor(capLibIdx / SIZE);
    const capCoord = xyToCoord(clx, cly);
    if (sim.isLegal(opp, capCoord)) {
      const simCap = sim.clone();
      const capRes = simCap.play(opp, capCoord);
      if (capRes.captured && capRes.captured.includes(coord)) {
        const oppAfterCap = simCap._collectGroup(clx, cly);
        if (oppAfterCap.liberties.size === 1) {
          tags.push('throw_in_snapback');
          labelsZh.push('倒扑吃子手筋');
        } else if (adjOppGroups.some((g) => g.liberties.size <= 2)) {
          tags.push('throw_in_eye_break');
          labelsZh.push('扑破眼/紧气手筋');
        }
      }
    }
  }

  // 3. Connect-and-die (接不归)
  for (const ag of atariOppGroups) {
    const libIdx = Array.from(ag.liberties)[0];
    const lx = libIdx % SIZE;
    const ly = Math.floor(libIdx / SIZE);
    const connCoord = xyToCoord(lx, ly);
    if (sim.isLegal(opp, connCoord)) {
      const simConn = sim.clone();
      const connRes = simConn.play(opp, connCoord);
      if (!connRes.captured || connRes.captured.length === 0) {
        const oppConn = simConn._collectGroup(lx, ly);
        if (oppConn.liberties.size === 1 && oppConn.stones.length > ag.stones.length) {
          tags.push('connect_and_die');
          labelsZh.push('接不归手筋');
          break;
        }
      }
    }
  }

  // 4. Ladder (征子)
  let ladder = null;
  if (atariOppGroups.length >= 1) {
    const lad = simulateLadder(boardBefore, color, coord, 30);
    if (lad.is_ladder) {
      ladder = lad;
      if (lad.result === 'captures') {
        tags.push('ladder_captures');
        labelsZh.push(`征子成立（${lad.plies}手征吃）`);
      } else {
        tags.push('ladder_escapes');
        labelsZh.push(`征子不利（存在引征逃出）`);
      }
    }
  }

  // 5. Net / Geta (枷吃): plays diagonally adjacent to a 2-liberty enemy stone/chain,
  //    such that any escape move by enemy still leaves enemy with <= 2 liberties and attacker can atari.
  if (atariOppGroups.length === 0 && capturedCount === 0) {
    const diagDirs = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    let isNet = false;
    for (const [dx, dy] of diagDirs) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= SIZE || ny >= SIZE) continue;
      if (sim.get(nx, ny) !== opp) continue;
      const target = sim._collectGroup(nx, ny);
      if (target.liberties.size !== 2) continue;
      const libs = Array.from(target.liberties);
      let allTrapped = true;
      for (const libIdx of libs) {
        const lx = libIdx % SIZE;
        const ly = Math.floor(libIdx / SIZE);
        const escCoord = xyToCoord(lx, ly);
        if (!sim.isLegal(opp, escCoord)) continue;
        const simEsc = sim.clone();
        const escRes = simEsc.play(opp, escCoord);
        if (escRes.captured && escRes.captured.length > 0) {
          allTrapped = false;
          break;
        }
        const escGroup = simEsc._collectGroup(nx, ny);
        if (escGroup.liberties.size > 2) {
          allTrapped = false;
          break;
        }
      }
      if (allTrapped) {
        isNet = true;
        break;
      }
    }
    if (isNet) {
      tags.push('net_geta');
      labelsZh.push('枷吃手筋');
    }
  }

  // 6. Squeeze / Roll (滚打包收)
  if (capturedCount >= 1 && adjOppGroups.some((g) => g.liberties.size <= 2)) {
    tags.push('squeeze_roll');
    labelsZh.push('滚打包收紧气');
  }

  // 7. Wedge (挖): enemy stones on two opposite orthogonal sides (left & right, or up & down)
  const leftOpp = x > 0 && boardBefore.get(x - 1, y) === opp;
  const rightOpp = x < SIZE - 1 && boardBefore.get(x + 1, y) === opp;
  const upOpp = y > 0 && boardBefore.get(x, y - 1) === opp;
  const downOpp = y < SIZE - 1 && boardBefore.get(x, y + 1) === opp;
  if ((leftOpp && rightOpp) || (upOpp && downOpp)) {
    const hasOwnNeighbor = neighbors(x, y).some(([nx, ny]) => boardBefore.get(nx, ny) === color);
    if (hasOwnNeighbor || adjOppGroups.length >= 2) {
      tags.push('wedge');
      labelsZh.push('挖断手筋');
    }
  }

  // 8. Underneath connect (渡过): on 1st/2nd line merging >= 2 previously separate friendly chains
  const minEdge = Math.min(x, y, SIZE - 1 - x, SIZE - 1 - y);
  if (minEdge <= 1) {
    const prevOwnChains = new Set();
    for (const [nx, ny] of neighbors(x, y)) {
      if (boardBefore.get(nx, ny) === color) {
        const g = boardBefore._collectGroup(nx, ny);
        const key = g.stones.map(([sx, sy]) => `${sx},${sy}`).sort().join('|');
        prevOwnChains.add(key);
      }
    }
    if (prevOwnChains.size >= 2) {
      tags.push('underneath_connect');
      labelsZh.push('边路渡过联络');
    }
  }

  // 9. Vital eye point (破眼/做眼急所): >= 3 orthogonal neighbors are same color (enemy -> 破眼, own -> 做眼)
  let oppOrtho = 0;
  let ownOrtho = 0;
  for (const [nx, ny] of neighbors(x, y)) {
    const c = boardBefore.get(nx, ny);
    if (c === opp) oppOrtho++;
    else if (c === color) ownOrtho++;
  }
  if (oppOrtho >= 3 && capturedCount === 0) {
    tags.push('vital_eye_point');
    labelsZh.push('点眼破眼急所');
  }

  // 10. Sacrifice / Sabaki (弃子腾挪)
  if (Array.isArray(ownBefore) && Array.isArray(ownAfter) && ownBefore.length === 361 && ownAfter.length === 361) {
    const sign = color === 'B' ? 1 : -1;
    let localDrop = 0;
    let outsideGain = 0;
    for (let py = 0; py < SIZE; py++) {
      for (let px = 0; px < SIZE; px++) {
        const idx = py * SIZE + px;
        const dist = Math.abs(px - x) + Math.abs(py - y);
        const delta = (ownAfter[idx] - ownBefore[idx]) * sign;
        if (dist <= 3 && boardBefore.get(px, py) === color && delta < -0.35) {
          localDrop += -delta;
        } else if (dist > 3 && dist <= 8 && delta > 0.2) {
          outsideGain += delta;
        }
      }
    }
    if (localDrop >= 1.2 && outsideGain >= 2.5) {
      tags.push('sacrifice_sabaki');
      labelsZh.push('弃子取势腾挪');
    }
  }

  return {
    tags,
    labels_zh: labelsZh,
    ladder,
    summary_zh: labelsZh.length > 0 ? labelsZh.join('、') : '常规行棋'
  };
}

/**
 * Dim 8: Endgame Bidirectional Value & Type Analyzer (双先 / 先手 / 逆收 / 后手)
 */
async function analyzeEndgameMove(engine, board, move, komi, perspectiveColor = 'B') {
  const toPlay = board.toPlay;
  const opp = oppositeColor(toPlay);
  if (!move || move === 'PASS' || !board.isLegal(toPlay, move)) {
    return null;
  }

  const simSelf = board.clone();
  simSelf.play(toPlay, move);

  const simOpp = board.clone();
  simOpp.play(toPlay, 'PASS');
  if (!simOpp.isLegal(opp, move)) {
    return null;
  }
  simOpp.play(opp, move);

  const [resSelf, resOpp] = await Promise.all([
    engine.analyze({ board: simSelf, komi, visits: 60, profile: 'objective', includeOwnership: false }),
    engine.analyze({ board: simOpp, komi, visits: 60, profile: 'objective', includeOwnership: false })
  ]);

  const sign = perspectiveColor === 'B' ? 1 : -1;
  const scoreSelf = resSelf.scoreLead * sign;
  const scoreOpp = resOpp.scoreLead * sign;
  const swingMu = Number(Math.abs(scoreSelf - scoreOpp).toFixed(1));

  const oppBestReply = (resSelf.moveInfos && resSelf.moveInfos[0] && resSelf.moveInfos[0].move) || 'PASS';
  const selfBestReply = (resOpp.moveInfos && resOpp.moveInfos[0] && resOpp.moveInfos[0].move) || 'PASS';

  const selfIsSente = manhattan(move, oppBestReply) <= 4;
  const oppIsSente = manhattan(move, selfBestReply) <= 4;

  let endgameType = 'gote';
  let endgameTypeZh = '双方后手';
  let priorityNote = '双方后手官子，可按纯目数大小排序';
  if (selfIsSente && oppIsSente) {
    endgameType = 'double_sente';
    endgameTypeZh = '双先官子';
    priorityNote = '双先官子优先级最高，抢到即白赚先手与出入目数';
  } else if (selfIsSente && !oppIsSente) {
    endgameType = 'sente';
    endgameTypeZh = '己方先手官子';
    priorityNote = '己方先手官子，但若尚未定型应保留先手权利，避免盲目交换损味';
  } else if (!selfIsSente && oppIsSente) {
    endgameType = 'reverse_sente';
    endgameTypeZh = '逆收官子';
    priorityNote = '逆收官子实际等效价值约为双方后手的两倍，优先级高于普通同目数后手';
  }

  return {
    move,
    endgame_swing_mu: swingMu,
    endgame_type: endgameType,
    endgame_type_zh: endgameTypeZh,
    self_is_sente: selfIsSente,
    opp_is_sente: oppIsSente,
    endgame_order_verdict: `${move} 属于「${endgameTypeZh}」（出入约 ${swingMu} 目），${priorityNote}`
  };
}

/**
 * Dim 9: Global Moyo Detection (模样识别)
 * Scans 9 zones for unsettled framework/moyo points (0.18 <= |own| <= 0.72) vs solid territory (|own| > 0.72).
 */
function detectMoyoZones(ownershipGrid, perspectiveColor = 'B') {
  const sign = perspectiveColor === 'B' ? 1 : -1;
  const selfMoyo = new Array(9).fill(0);
  const oppMoyo = new Array(9).fill(0);
  let totalSelfMoyo = 0;
  let totalOppMoyo = 0;

  if (Array.isArray(ownershipGrid) && ownershipGrid.length === 361) {
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const val = ownershipGrid[y * SIZE + x] * sign;
        const z = getZoneIndex(x, y);
        if (val >= 0.18 && val <= 0.72) {
          selfMoyo[z] += val;
          totalSelfMoyo += val;
        } else if (val <= -0.18 && val >= -0.72) {
          oppMoyo[z] += -val;
          totalOppMoyo += -val;
        }
      }
    }
  }

  let topSelfIdx = -1;
  let topSelfVal = 0;
  let topOppIdx = -1;
  let topOppVal = 0;
  for (let i = 0; i < 9; i++) {
    if (selfMoyo[i] > topSelfVal) {
      topSelfVal = selfMoyo[i];
      topSelfIdx = i;
    }
    if (oppMoyo[i] > topOppVal) {
      topOppVal = oppMoyo[i];
      topOppIdx = i;
    }
  }

  return {
    self_moyo_zone: topSelfVal >= 2.5 ? ZONE_NAMES[topSelfIdx] : null,
    self_moyo_pts: Number(topSelfVal.toFixed(1)),
    opp_moyo_zone: topOppVal >= 2.5 ? ZONE_NAMES[topOppIdx] : null,
    opp_moyo_pts: Number(topOppVal.toFixed(1)),
    total_self_moyo_pts: Number(totalSelfMoyo.toFixed(1)),
    total_opp_moyo_pts: Number(totalOppMoyo.toFixed(1))
  };
}

/**
 * Dim 9: Classify a move's global strategic intent:
 * invasion (深入打入) | reduction (浅削消空) | moyo_expansion (扩张模样) | territory_grab (捞取实地) | influence_build (取势走厚) | balanced (均衡行棋)
 */
function classifyGlobalStrategy(board, coord, color, ownershipGrid = null, dragons = []) {
  const xy = coordToXY(coord);
  if (!xy || xy.pass) {
    return { type: 'balanced', label_zh: '均衡行棋', line: 0, own_before: 0, near_opp_strong_wall: false };
  }
  const { x, y } = xy;
  const line = Math.min(x, y, SIZE - 1 - x, SIZE - 1 - y) + 1; // 1-based line (1=一路, 3=三路, 4=四路, 5+=高位)
  const sign = color === 'B' ? 1 : -1;
  const opp = oppositeColor(color);
  const ownBefore = Array.isArray(ownershipGrid) && ownershipGrid.length === 361
    ? Number((ownershipGrid[y * SIZE + x] * sign).toFixed(2))
    : 0;

  // Count nearby enemy strong stones & friendly support within Manhattan <= 4
  let nearbyOpp = 0;
  let nearbyOwn = 0;
  for (let py = Math.max(0, y - 4); py <= Math.min(SIZE - 1, y + 4); py++) {
    for (let px = Math.max(0, x - 4); px <= Math.min(SIZE - 1, x + 4); px++) {
      const dist = Math.abs(px - x) + Math.abs(py - y);
      if (dist === 0 || dist > 4) continue;
      const c = board.get(px, py);
      if (c === opp) nearbyOpp++;
      else if (c === color) nearbyOwn++;
    }
  }

  // Check if surrounded by an alive_strong enemy dragon nearby
  const nearOppStrongWall = (dragons || []).some((d) => {
    if (d.color !== opp || d.status !== 'alive_strong' || d.stones_count < 3) return false;
    const [bx1, by1, bx2, by2] = d.bbox || [0, 0, 0, 0];
    return x >= bx1 - 4 && x <= bx2 + 4 && y >= by1 - 4 && y <= by2 + 4;
  });

  let type = 'balanced';
  let labelZh = '均衡行棋';

  if (ownBefore <= -0.35 && (line <= 4 || nearbyOpp >= 2)) {
    type = 'invasion';
    labelZh = line <= 3 ? '低位深入打入破空' : '深入敌阵打入分断';
  } else if (ownBefore <= -0.10 && ownBefore > -0.35 && line >= 4) {
    type = 'reduction';
    labelZh = '高位浅削消空';
  } else if (ownBefore >= 0.15 && line >= 4) {
    type = 'moyo_expansion';
    labelZh = '高位扩张己方模样';
  } else if (line <= 3) {
    type = 'territory_grab';
    labelZh = '低位捞取实地';
  } else if (line >= 4 && nearbyOwn >= 1) {
    type = 'influence_build';
    labelZh = '高位取势走厚';
  }

  return {
    type,
    label_zh: labelZh,
    line,
    own_before: ownBefore,
    near_opp_strong_wall: nearOppStrongWall,
    nearby_opp_stones: nearbyOpp,
    nearby_own_stones: nearbyOwn
  };
}

/**
 * Dim 9: Synthesize Moyo / Invasion vs Reduction / Territory vs Influence Trade-off Facts
 */
function analyzeMoyoAndStrategy({
  board,
  ownershipGrid,
  baseScoreLead = 0,
  komi = 7.5,
  dragons = [],
  perspectiveColor = 'B',
  var1First = null,
  var2First = null,
  billDiff = null,
  scoreDiffMu = 0
}) {
  const sign = perspectiveColor === 'B' ? 1 : -1;
  const moyo = detectMoyoZones(ownershipGrid, perspectiveColor);
  const strat1 = var1First
    ? classifyGlobalStrategy(board, var1First, board.toPlay, ownershipGrid, dragons)
    : { type: 'balanced', label_zh: '均衡行棋', line: 0, own_before: 0, near_opp_strong_wall: false };
  const strat2 = var2First
    ? classifyGlobalStrategy(board, var2First, board.toPlay, ownershipGrid, dragons)
    : { type: 'balanced', label_zh: '均衡行棋', line: 0, own_before: 0, near_opp_strong_wall: false };

  const selfWeakDragons = (dragons || []).filter(
    (d) => d.color === perspectiveColor && d.status === 'weak_unsettled'
  ).length;

  // Base territory standing (cash territory lead vs behind)
  let selfTerrLead = 0;
  if (Array.isArray(ownershipGrid) && ownershipGrid.length === 361) {
    const baseBill = decomposeScoreLead(board, ownershipGrid, dragons, komi, baseScoreLead);
    selfTerrLead = Number((baseBill.territory_diff * sign).toFixed(1));
  }

  let scoreStrategyZh = '实地与外势大体均衡，打入还是浅削取决于周围厚薄与援军配合';
  if (selfTerrLead >= 3.5) {
    scoreStrategyZh = '当前实空占优，面对对手模样宜优先「浅削」或稳健定型控局，避免深入打入引发无谓乱战';
  } else if (selfTerrLead <= -3.5) {
    scoreStrategyZh = '当前实空偏落后，单靠浅削难以追回，需择机「深入打入」破空或全力扩张己方大模样争胜';
  }

  // Territory vs Influence tradeoff between VAR_1 and VAR_2
  const td = billDiff ? billDiff.territory_diff_mu : 0; // VAR_2 - VAR_1 territory
  const pd = billDiff ? billDiff.potential_diff_mu : 0; // VAR_2 - VAR_1 potential/influence
  let territoryVsInfluenceZh = '';
  if (td >= 2.0 && pd <= -2.0) {
    territoryVsInfluenceZh = `存在明显「取地 vs 取势」转换：对比方案偏重捞取实地，但让对手外势大幅增厚；正着则更重视外势厚薄与全局控场`;
  } else if (td <= -2.0 && pd >= 2.0) {
    territoryVsInfluenceZh = `存在明显「取势 vs 取地」转换：对比方案偏重外势模样，但实地落空偏多；正着先捞取扎实实地更符合当前局面`;
  }

  // Invasion vs Reduction specific diagnosis
  let invasionVsReductionZh = '';
  if (strat1.type === 'reduction' && strat2.type === 'invasion') {
    const extra = strat2.near_opp_strong_wall
      ? '周围敌方外势已厚，强行打入极易陷入孤棋苦战'
      : selfWeakDragons > 0
        ? '己方盘面仍有弱棋未安，此时深入打入易遭两面夹攻'
        : '浅削即可充分压缩对手模样且自身轻灵';
    invasionVsReductionZh = `此处「浅削优于打入」：${extra}，高位浅削定型更稳健`;
  } else if (strat1.type === 'invasion' && strat2.type === 'reduction') {
    invasionVsReductionZh = `此处「打入优于浅削」：对手模样尚有明显弱点或实空压力较大，仅在外围浅削会让对手围成大空，应果断深入破空`;
  } else if (strat2.type === 'invasion' && strat2.near_opp_strong_wall && scoreDiffMu > 1.0) {
    invasionVsReductionZh = `敌方周围厚壁林立，强行深入打入（${var2First}）易成无根孤棋，应改用浅削或先在厚势外围借力定型`;
  } else if (strat1.type === 'moyo_expansion' && strat2.type === 'invasion' && scoreDiffMu > 1.0) {
    invasionVsReductionZh = `与其深入对手势力圈冒险打入，不如优先扩张己方模样（${var1First}），以大模样对峙掌握全局主动`;
  }

  const summaryParts = [invasionVsReductionZh, territoryVsInfluenceZh].filter(Boolean);
  if (summaryParts.length === 0 && (moyo.opp_moyo_zone || moyo.self_moyo_zone)) {
    if (moyo.opp_moyo_zone && moyo.opp_moyo_pts >= 4.0) {
      summaryParts.push(`对手在${moyo.opp_moyo_zone}已形成较大模样，${scoreStrategyZh}`);
    } else if (moyo.self_moyo_zone && moyo.self_moyo_pts >= 4.0) {
      summaryParts.push(`己方在${moyo.self_moyo_zone}拥有可观模样潜力，行棋应兼顾模样扩张与厚薄呼应`);
    }
  }

  return {
    opp_moyo_zone: moyo.opp_moyo_zone,
    opp_moyo_pts: moyo.opp_moyo_pts,
    self_moyo_zone: moyo.self_moyo_zone,
    self_moyo_pts: moyo.self_moyo_pts,
    strategy_var1_type: strat1.type,
    strategy_var1_zh: strat1.label_zh,
    strategy_var2_type: strat2.type,
    strategy_var2_zh: strat2.label_zh,
    self_territory_standing_mu: selfTerrLead,
    score_strategy_zh: scoreStrategyZh,
    invasion_vs_reduction_zh: invasionVsReductionZh,
    territory_vs_influence_zh: territoryVsInfluenceZh,
    moyo_verdict_zh: summaryParts.join('；') || scoreStrategyZh
  };
}

/**
 * Determine game phase & core Go principle (Dim 4)
 */
function getPhaseAndPrinciple(moveNumber) {
  if (moveNumber < 50) {
    return { phase: 'opening', phase_zh: '布局阶段', principle_zh: '急所优先于大场，宽阔方向优先于狭小局部' };
  }
  if (moveNumber < 140) {
    return { phase: 'middlegame', phase_zh: '中盘作战', principle_zh: '厚薄攻防为先，急于定型或卖味往往得不偿失' };
  }
  return { phase: 'endgame', phase_zh: '官子阶段', principle_zh: '遵循双先 > 逆收 > 大后手的官子次序原则' };
}

/**
 * Master 8-Dimension, 29-Item Deterministic Tactical & Positional Diff Engine.
 * Compares Variation 1 (e.g., AI direct best) vs Variation 2 (e.g., user's probe / alt move).
 */
async function computeVariationTacticalDiff(engine, {
  board,
  komi = 7.5,
  perspectiveColor = 'B',
  userBaseProfile = 'rank_16k',
  var1Moves = [],
  var2Moves = [],
  var1Role = '引擎直接正着',
  var2Role = '对比/试下方案',
  probeCoord = null,
  includeEndgame = false,
  baseOwnership = null,
  baseScoreLead = 0
}) {
  const sign = perspectiveColor === 'B' ? 1 : -1;
  const oppColor = oppositeColor(perspectiveColor);

  // Advance both variations up to 6 plies to inspect settled tactical state
  const depth = 6;
  const sim1 = board.clone();
  const applied1 = [];
  for (const m of (var1Moves || []).slice(0, depth)) {
    if (!m || m === 'PASS' || !sim1.isLegal(sim1.toPlay, m)) break;
    sim1.play(sim1.toPlay, m);
    applied1.push(m);
  }

  const sim2 = board.clone();
  const applied2 = [];
  for (const m of (var2Moves || []).slice(0, depth)) {
    if (!m || m === 'PASS' || !sim2.isLegal(sim2.toPlay, m)) break;
    sim2.play(sim2.toPlay, m);
    applied2.push(m);
  }

  // Parallel engine analyses for end-of-variation ownership, human policies, and tenuki test
  const tasks = [
    engine.analyze({ board: sim1, komi, visits: 70, profile: 'objective', includeOwnership: true }),
    engine.analyze({ board: sim2, komi, visits: 70, profile: 'objective', includeOwnership: true }),
    engine.analyze({ board, komi, visits: 50, profile: 'human_user', userBaseProfile, includeOwnership: false }),
    engine.analyze({ board, komi, visits: 50, profile: 'human_plus2', userBaseProfile, includeOwnership: false })
  ];

  // If comparing a probe move (applied2[0]), also evaluate opponent's direct reply & tenuki value
  const firstMove2 = applied2[0] || probeCoord;
  let simAfterProbe = null;
  if (firstMove2 && board.isLegal(board.toPlay, firstMove2)) {
    simAfterProbe = board.clone();
    simAfterProbe.play(board.toPlay, firstMove2);
    tasks.push(
      engine.analyze({ board: simAfterProbe, komi, visits: 60, profile: 'objective', includeOwnership: false })
    );
    tasks.push(
      engine.analyze({ board: simAfterProbe, komi, visits: 50, profile: 'human_plus2', userBaseProfile, includeOwnership: false })
    );
  }

  const results = await Promise.all(tasks);
  const res1 = results[0];
  const res2 = results[1];
  const humanUserRes = results[2];
  const humanPlus2Res = results[3];
  const afterProbeObj = simAfterProbe ? results[4] : null;
  const afterProbeHuman = simAfterProbe ? results[5] : null;

  // --- Dim 1: Sente / Tenuki / Initiative ---
  const oppReplyTo2 = (afterProbeObj && afterProbeObj.moveInfos && afterProbeObj.moveInfos[0] && afterProbeObj.moveInfos[0].move) || applied2[1] || 'PASS';
  const oppReplyDist = firstMove2 ? manhattan(firstMove2, oppReplyTo2) : 99;
  let opponentResponseType = 'local_answer';
  let opponentResponseZh = '对手局部老实应手';
  if (oppReplyDist > 5) {
    opponentResponseType = 'tenuki';
    opponentResponseZh = `对手根本不理，直接脱先反击 ${oppReplyTo2}`;
  } else if (simAfterProbe && oppReplyTo2 !== 'PASS') {
    const oppTesuji = detectTesuji(simAfterProbe, simAfterProbe.toPlay, oppReplyTo2);
    if (oppTesuji.tags.length > 0) {
      opponentResponseType = 'counter_attack';
      opponentResponseZh = `对手局部强硬反击 ${oppReplyTo2}（${oppTesuji.summary_zh}）`;
    }
  }

  // Does VAR_2 end in sente for perspectiveColor?
  const lastMover2 = applied2.length > 0
    ? (applied2.length % 2 === 1 ? board.toPlay : oppositeColor(board.toPlay))
    : board.toPlay;
  const var2NextBest = (res2.moveInfos && res2.moveInfos[0] && res2.moveInfos[0].move) || 'PASS';
  const var2LastMove = applied2[applied2.length - 1];
  const endsInSente = lastMover2 === perspectiveColor
    ? manhattan(var2LastMove, var2NextBest) <= 4
    : manhattan(var2LastMove, var2NextBest) > 5;

  // Estimate tenuki value if opponent ignores probe
  let tenukiValueMu = 0;
  if (afterProbeObj && afterProbeObj.moveInfos && afterProbeObj.moveInfos.length >= 2) {
    const localReply = afterProbeObj.moveInfos.find((m) => manhattan(firstMove2, m.move) <= 4);
    const tenukiReply = afterProbeObj.moveInfos.find((m) => manhattan(firstMove2, m.move) > 5);
    if (localReply && tenukiReply) {
      tenukiValueMu = Number(Math.abs(localReply.scoreLead - tenukiReply.scoreLead).toFixed(1));
    }
  }

  // --- Dim 2 & Dim 3: Structural Board Analysis (Dragons, Cuts, Thickness, Liberties, Shape) ---
  const structBase = analyzeBoard(board, null);
  const struct1 = analyzeBoard(sim1, res1.ownership_grid);
  const struct2 = analyzeBoard(sim2, res2.ownership_grid);

  const countCuts = (dragons, col) =>
    dragons.filter((d) => d.color === col).reduce((acc, d) => acc + (d.cut_points ? d.cut_points.length : 0), 0);

  const oppCuts1 = countCuts(struct1.dragons, oppColor);
  const oppCuts2 = countCuts(struct2.dragons, oppColor);
  const selfCuts1 = countCuts(struct1.dragons, perspectiveColor);
  const selfCuts2 = countCuts(struct2.dragons, perspectiveColor);
  const oppCutsRepaired = Math.max(0, oppCuts1 - oppCuts2);

  // Opponent thickness gained (sum of opponent alive/strong stones + liberties diff)
  const calcThickness = (dragons, col) =>
    dragons
      .filter((d) => d.color === col && d.ownership >= 0.45)
      .reduce((acc, d) => acc + d.total_liberties + d.stones_count * 0.5, 0);
  const oppThicknessGained = Number(
    Math.max(0, calcThickness(struct2.dragons, oppColor) - calcThickness(struct1.dragons, oppColor)).toFixed(1)
  );

  // Self heaviness flag (more self weak stones with fewer liberties in VAR_2 than VAR_1)
  const calcWeakStones = (dragons, col) =>
    dragons
      .filter((d) => d.color === col && d.status === 'weak_unsettled')
      .reduce((acc, d) => acc + d.stones_count, 0);
  const selfHeavinessFlag = calcWeakStones(struct2.dragons, perspectiveColor) > calcWeakStones(struct1.dragons, perspectiveColor);

  // Aji still alive in VAR_1? (Does VAR_1 preserve the probeCoord as empty and still valuable?)
  const probeXY = firstMove2 ? coordToXY(firstMove2) : null;
  const ajiStillAlive = Boolean(
    probeXY && !probeXY.pass && sim1.get(probeXY.x, probeXY.y) === null && oppCuts1 >= oppCuts2
  );

  // Shape flaws on VAR_2 first move
  const shape2 = firstMove2 ? detectShapeFlaws(board, board.toPlay, firstMove2) : { flaws: [], labels_zh: [], summary_zh: '无' };

  // Liberty race summary (minimum liberties of weak dragons)
  const minWeakLib = (dragons, col) => {
    const weak = dragons.filter((d) => d.color === col && d.status === 'weak_unsettled');
    if (weak.length === 0) return null;
    return Math.min(...weak.map((d) => d.min_liberties));
  };
  const selfMinLib1 = minWeakLib(struct1.dragons, perspectiveColor);
  const selfMinLib2 = minWeakLib(struct2.dragons, perspectiveColor);
  const oppMinLib1 = minWeakLib(struct1.dragons, oppColor);
  const oppMinLib2 = minWeakLib(struct2.dragons, oppColor);
  let libertyRaceSummary = '局部无紧迫对杀气数危机';
  if (selfMinLib2 !== null && (selfMinLib1 === null || selfMinLib2 < selfMinLib1)) {
    libertyRaceSummary = `对比变化导致己方弱棋最薄处收紧至 ${selfMinLib2} 气`;
  } else if (oppMinLib2 !== null && oppMinLib1 !== null && oppMinLib2 < oppMinLib1) {
    libertyRaceSummary = `对比变化将敌方弱棋压紧至 ${oppMinLib2} 气`;
  }

  // Dragon status flips between VAR_1 and VAR_2
  const dragonStatusFlips = [];
  for (const d1 of struct1.dragons) {
    const matching2 = struct2.dragons.find(
      (d2) => d2.color === d1.color && d2.stones.some((s) => d1.stones.includes(s))
    );
    if (matching2 && matching2.status !== d1.status) {
      const side = d1.color === perspectiveColor ? '己方' : '敌方';
      dragonStatusFlips.push(`${side}${d1.stones_count}子棋块状态变化（${d1.status} → ${matching2.status}）`);
    }
  }

  // --- Dim 4: Direction / 9-Zone Trade-off / 4D Score Bill Diff ---
  const score1Self = Number((res1.scoreLead * sign).toFixed(1));
  const score2Self = Number((res2.scoreLead * sign).toFixed(1));
  const scoreDiffMu = Number((score1Self - score2Self).toFixed(1)); // >0 means VAR_1 better

  const wr1Self = perspectiveColor === 'B' ? res1.winrate : 1 - res1.winrate;
  const wr2Self = perspectiveColor === 'B' ? res2.winrate : 1 - res2.winrate;
  const winrateDiffPct = Number(((wr1Self - wr2Self) * 100).toFixed(1));

  const bill1 = decomposeScoreLead(sim1, res1.ownership_grid, struct1.dragons, komi, res1.scoreLead);
  const bill2 = decomposeScoreLead(sim2, res2.ownership_grid, struct2.dragons, komi, res2.scoreLead);
  const billDiff = {
    territory_diff_mu: Number(((bill2.territory_diff - bill1.territory_diff) * sign).toFixed(1)),
    potential_diff_mu: Number(((bill2.potential_diff - bill1.potential_diff) * sign).toFixed(1)),
    dead_captures_diff_mu: Number(((bill2.dead_and_captures_diff - bill1.dead_and_captures_diff) * sign).toFixed(1))
  };

  const nineZone = computeNineZoneSwings(res1.ownership_grid, res2.ownership_grid, perspectiveColor);
  const phaseInfo = getPhaseAndPrinciple(board.moveNumber);

  // --- Dim 5: Move Order / Ko / Dual-Perspective Human Reachability ---
  const koInvolved = sim1.koIndex !== -1 || sim2.koIndex !== -1;

  const findPriorPct = (res, coord) => {
    if (!res || !Array.isArray(res.moveInfos) || !coord) return 0;
    const hit = res.moveInfos.find((m) => m.move === coord);
    return Math.round(((hit && hit.prior) || 0) * 100);
  };
  const var1First = applied1[0] || null;
  const userPrior1 = findPriorPct(humanUserRes, var1First);
  const plus2Prior1 = findPriorPct(humanPlus2Res, var1First);
  const userPrior2 = findPriorPct(humanUserRes, firstMove2);
  const accessibleHumanMove = (humanPlus2Res && humanPlus2Res.moveInfos && humanPlus2Res.moveInfos[0] && humanPlus2Res.moveInfos[0].move) || var1First;
  const oppPunishProbPct = afterProbeHuman
    ? findPriorPct(afterProbeHuman, oppReplyTo2)
    : 0;

  // --- Dim 7: Tesuji Detection on VAR_1 & VAR_2 first moves ---
  const tesuji1 = var1First ? detectTesuji(board, board.toPlay, var1First, null, res1.ownership_grid) : { tags: [], labels_zh: [], ladder: null, summary_zh: '常规行棋' };
  const tesuji2 = firstMove2 ? detectTesuji(board, board.toPlay, firstMove2, null, res2.ownership_grid) : { tags: [], labels_zh: [], ladder: null, summary_zh: '常规行棋' };

  // --- Dim 8: Endgame Theory (when moveNumber >= 110 or explicitly requested) ---
  let endgame1 = null;
  let endgame2 = null;
  if (includeEndgame || board.moveNumber >= 110) {
    const [eg1, eg2] = await Promise.all([
      var1First ? analyzeEndgameMove(engine, board, var1First, komi, perspectiveColor) : null,
      firstMove2 && firstMove2 !== var1First ? analyzeEndgameMove(engine, board, firstMove2, komi, perspectiveColor) : null
    ]);
    endgame1 = eg1;
    endgame2 = eg2;
  }

  // --- Dim 9: Global Moyo, Invasion vs Reduction, Territory vs Influence ---
  const structBaseWithOwn = baseOwnership ? analyzeBoard(board, baseOwnership) : structBase;
  const moyoStrategy = analyzeMoyoAndStrategy({
    board,
    ownershipGrid: baseOwnership || res1.ownership_grid,
    baseScoreLead,
    komi,
    dragons: structBaseWithOwn.dragons,
    perspectiveColor,
    var1First,
    var2First: firstMove2,
    billDiff,
    scoreDiffMu
  });

  // Synthesize concise deterministic key reason bullets for slot rendering & LLM grounding
  const reasonBullets = [];
  if (opponentResponseType === 'tenuki') {
    reasonBullets.push(opponentResponseZh);
  } else if (opponentResponseType === 'counter_attack') {
    reasonBullets.push(opponentResponseZh);
  }
  if (oppCutsRepaired > 0) {
    reasonBullets.push(`强行交换反而帮对手把原本的断点补厚（敌方断点数减少）`);
  }
  if (oppThicknessGained >= 3.0) {
    reasonBullets.push(`帮对手撞厚外势（敌方厚势净增），后续利用空间变小`);
  }
  if (ajiStillAlive && scoreDiffMu > 0.8) {
    reasonBullets.push(`直接走主变可保留局部味道，把选择权留到后续`);
  }
  if (selfHeavinessFlag) {
    reasonBullets.push(`己方棋子走重，反而背上弱棋包袱`);
  }
  if (shape2.labels_zh.length > 0) {
    reasonBullets.push(`存在棋形缺陷（${shape2.summary_zh}）`);
  }
  if (tesuji1.labels_zh.length > 0) {
    reasonBullets.push(`正解蕴含手筋：${tesuji1.summary_zh}`);
  }
  if (tesuji2.labels_zh.length > 0) {
    reasonBullets.push(`对比方案涉及手筋：${tesuji2.summary_zh}`);
  }
  if (dragonStatusFlips.length > 0) {
    reasonBullets.push(dragonStatusFlips[0]);
  }
  if (moyoStrategy.invasion_vs_reduction_zh) {
    reasonBullets.push(moyoStrategy.invasion_vs_reduction_zh);
  }
  if (moyoStrategy.territory_vs_influence_zh) {
    reasonBullets.push(moyoStrategy.territory_vs_influence_zh);
  }
  if (endgame1) {
    reasonBullets.push(endgame1.endgame_order_verdict);
  }
  if (nineZone.top_swings.length > 0) {
    reasonBullets.push(`区域得失：${nineZone.zone_tradeoff_zh}`);
  }

  return {
    // Roles
    var1_role: var1Role,
    var2_role: var2Role,

    // Dim 1: Sente / Tenuki / Initiative
    opponent_response_type: opponentResponseType,
    opponent_response_zh: opponentResponseZh,
    opp_best_reply: oppReplyTo2,
    ends_in_sente: endsInSente,
    ends_in_sente_zh: endsInSente ? '先手' : '后手',
    tenuki_value_mu: tenukiValueMu,

    // Dim 2: Aji / Over-forcing / Thickness
    opp_cuts_repaired: oppCutsRepaired,
    opp_thickness_gained: oppThicknessGained,
    self_heaviness_flag: selfHeavinessFlag,
    aji_still_alive: ajiStillAlive,

    // Dim 3: Shape / Cuts / Liberties / Life-Death
    shape_flaws: shape2.flaws,
    shape_flaws_zh: shape2.summary_zh,
    cut_points_diff: {
      self_var1: selfCuts1,
      self_var2: selfCuts2,
      opp_var1: oppCuts1,
      opp_var2: oppCuts2
    },
    liberty_race_summary: libertyRaceSummary,
    dragon_status_flips: dragonStatusFlips,

    // Dim 4: Direction / 9-Zone / 4D Score Bill Diff
    score_diff_mu: scoreDiffMu,
    abs_score_diff_mu: Number(Math.abs(scoreDiffMu).toFixed(1)),
    winrate_diff_pct: winrateDiffPct,
    abs_winrate_diff_pct: Number(Math.abs(winrateDiffPct).toFixed(1)),
    bill_diff: billDiff,
    territory_diff_mu: billDiff.territory_diff_mu,
    potential_diff_mu: billDiff.potential_diff_mu,
    dead_captures_diff_mu: billDiff.dead_captures_diff_mu,
    zone_ownership_swings: nineZone.top_swings,
    zone_tradeoff_zh: nineZone.zone_tradeoff_zh,
    phase: phaseInfo.phase,
    phase_zh: phaseInfo.phase_zh,
    principle_zh: phaseInfo.principle_zh,

    // Dim 5: Move Order / Ko / Human Reachability
    ko_involved: koInvolved,
    user_rank_prior_var1_pct: userPrior1,
    plus2_rank_prior_var1_pct: plus2Prior1,
    user_rank_prior_var2_pct: userPrior2,
    accessible_human_move: accessibleHumanMove,
    opp_punish_prob_pct: oppPunishProbPct,

    // Dim 7: Tesuji
    var1_tesuji: tesuji1.tags,
    var1_tesuji_zh: tesuji1.summary_zh,
    var2_tesuji: tesuji2.tags,
    var2_tesuji_zh: tesuji2.summary_zh,
    ladder_result: tesuji1.ladder || tesuji2.ladder || null,

    // Dim 8: Endgame
    endgame_var1: endgame1,
    endgame_var2: endgame2,
    endgame_summary_zh: endgame1 ? endgame1.endgame_order_verdict : '',

    // Dim 9: Global Moyo / Invasion vs Reduction / Territory vs Influence
    opp_moyo_zone: moyoStrategy.opp_moyo_zone,
    opp_moyo_pts: moyoStrategy.opp_moyo_pts,
    self_moyo_zone: moyoStrategy.self_moyo_zone,
    self_moyo_pts: moyoStrategy.self_moyo_pts,
    strategy_var1_type: moyoStrategy.strategy_var1_type,
    strategy_var1_zh: moyoStrategy.strategy_var1_zh,
    strategy_var2_type: moyoStrategy.strategy_var2_type,
    strategy_var2_zh: moyoStrategy.strategy_var2_zh,
    score_strategy_zh: moyoStrategy.score_strategy_zh,
    invasion_vs_reduction_zh: moyoStrategy.invasion_vs_reduction_zh,
    territory_vs_influence_zh: moyoStrategy.territory_vs_influence_zh,
    moyo_verdict_zh: moyoStrategy.moyo_verdict_zh,

    // Synthesized bullets
    key_reasons_zh: reasonBullets.slice(0, 5),
    key_reason_text: reasonBullets.slice(0, 3).join('；') || '两路变化在全局效率与厚薄上存在差异'
  };
}

module.exports = {
  computeVariationTacticalDiff,
  detectTesuji,
  simulateLadder,
  detectShapeFlaws,
  computeNineZoneSwings,
  analyzeEndgameMove,
  detectMoyoZones,
  classifyGlobalStrategy,
  analyzeMoyoAndStrategy,
  getPhaseAndPrinciple,
  manhattan
};
