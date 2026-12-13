const { SIZE, xyToCoord, coordToXY, neighbors, oppositeColor } = require('./board');
const thresholds = require('../../config/thresholds.json');

/**
 * Level 1: 4-connected Chains (exact liberties, captures, stone lists)
 * Level 2: LogicalGroups / Dragons (soft connections: tiger's mouth, kosumi, 1-space jump + ownership consistency)
 *
 * Convention: ownershipGrid is 361 floats in BLACK perspective [-1.0 (White), +1.0 (Black)].
 * Chain/Dragon `.ownership` is in SELF perspective [-1.0 (dead), +1.0 (alive_strong)].
 */
function analyzeBoard(board, ownershipGrid = null) {
  const own = Array.isArray(ownershipGrid) && ownershipGrid.length === 361
    ? ownershipGrid
    : new Array(361).fill(0);

  const visited = new Uint8Array(SIZE * SIZE);
  const chains = [];
  const pointToChainId = new Int16Array(SIZE * SIZE).fill(-1);

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const idx = y * SIZE + x;
      const color = board.grid[idx];
      if (!color || visited[idx]) continue;

      const chainIdx = chains.length;
      const stonesXY = [];
      const stonesCoords = [];
      const libertiesSet = new Set();
      const stack = [[x, y]];
      visited[idx] = 1;

      while (stack.length > 0) {
        const [cx, cy] = stack.pop();
        const cIdx = cy * SIZE + cx;
        pointToChainId[cIdx] = chainIdx;
        stonesXY.push([cx, cy]);
        stonesCoords.push(xyToCoord(cx, cy));

        for (const [nx, ny] of neighbors(cx, cy)) {
          const nIdx = ny * SIZE + nx;
          const nColor = board.grid[nIdx];
          if (nColor === null) {
            libertiesSet.add(xyToCoord(nx, ny));
          } else if (nColor === color && !visited[nIdx]) {
            visited[nIdx] = 1;
            stack.push([nx, ny]);
          }
        }
      }

      let sumBlackOwn = 0;
      for (const [sx, sy] of stonesXY) {
        sumBlackOwn += own[sy * SIZE + sx];
      }
      const meanBlackOwn = sumBlackOwn / stonesXY.length;
      const selfOwn = color === 'B' ? meanBlackOwn : -meanBlackOwn;

      chains.push({
        chain_id: `C_${color}_${chainIdx + 1}`,
        index: chainIdx,
        color,
        stones: stonesCoords,
        stonesXY,
        liberties: Array.from(libertiesSet),
        libertyCount: libertiesSet.size,
        blackOwnership: Number(meanBlackOwn.toFixed(3)),
        ownership: Number(selfOwn.toFixed(3))
      });
    }
  }

  // Cluster 4-connected chains into LogicalGroups (Dragons)
  const parent = chains.map((_, i) => i);
  function find(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  function union(a, b) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  }

  for (let i = 0; i < chains.length; i++) {
    for (let j = i + 1; j < chains.length; j++) {
      if (chains[i].color !== chains[j].color) continue;
      // Do not merge an unmistakably alive chain with an unmistakably dead sacrifice stone
      if (Math.abs(chains[i].ownership - chains[j].ownership) > 1.1) continue;
      if (areChainsSoftConnected(board, chains[i], chains[j])) {
        union(i, j);
      }
    }
  }

  const groupMap = new Map();
  for (let i = 0; i < chains.length; i++) {
    const root = find(i);
    if (!groupMap.has(root)) groupMap.set(root, []);
    groupMap.get(root).push(chains[i]);
  }

  const dragons = [];
  let bCount = 0;
  let wCount = 0;
  const { alive_ownership_min, dead_ownership_max } = thresholds.dragon;

  for (const memberChains of groupMap.values()) {
    const color = memberChains[0].color;
    const seqNum = color === 'B' ? ++bCount : ++wCount;
    const dragonId = `D_${color}_${seqNum}`;

    const allStones = [];
    let minX = SIZE - 1;
    let minY = SIZE - 1;
    let maxX = 0;
    let maxY = 0;
    let minLib = Infinity;
    let weightedSelfOwn = 0;
    const allLibs = new Set();

    for (const ch of memberChains) {
      minLib = Math.min(minLib, ch.libertyCount);
      weightedSelfOwn += ch.ownership * ch.stones.length;
      for (const lib of ch.liberties) allLibs.add(lib);
      for (let k = 0; k < ch.stones.length; k++) {
        allStones.push(ch.stones[k]);
        const [sx, sy] = ch.stonesXY[k];
        if (sx < minX) minX = sx;
        if (sy < minY) minY = sy;
        if (sx > maxX) maxX = sx;
        if (sy > maxY) maxY = sy;
      }
    }

    const meanSelfOwn = weightedSelfOwn / allStones.length;
    let status = 'weak_unsettled';
    if (meanSelfOwn >= alive_ownership_min) {
      status = 'alive_strong';
    } else if (meanSelfOwn <= dead_ownership_max) {
      status = 'dead';
    }

    // Find cut/connect points between sub-chains of this dragon
    const cutPoints = findInternalCutPoints(board, memberChains);

    dragons.push({
      dragon_id: dragonId,
      color,
      chains: memberChains.map((c) => c.chain_id),
      chains_count: memberChains.length,
      stones: allStones,
      stones_count: allStones.length,
      min_liberties: minLib,
      total_liberties: allLibs.size,
      ownership: Number(meanSelfOwn.toFixed(3)),
      black_ownership: Number((color === 'B' ? meanSelfOwn : -meanSelfOwn).toFixed(3)),
      status,
      cut_points: cutPoints,
      bbox: [minX, minY, maxX, maxY]
    });
  }

  return { chains, dragons };
}

/**
 * Check if two same-color chains have an unsevered soft connection:
 * - One-space jump (dx=2,dy=0 or dx=0,dy=2) with empty midpoint
 * - Diagonal kosumi / tiger's mouth (dx=1,dy=1) where NOT both shoulder points are occupied by opponent
 */
function areChainsSoftConnected(board, chainA, chainB) {
  const opp = oppositeColor(chainA.color);
  for (const [ax, ay] of chainA.stonesXY) {
    for (const [bx, by] of chainB.stonesXY) {
      const dx = Math.abs(ax - bx);
      const dy = Math.abs(ay - by);
      if (dx + dy > 2) continue;

      if ((dx === 2 && dy === 0) || (dx === 0 && dy === 2)) {
        const mx = (ax + bx) >> 1;
        const my = (ay + by) >> 1;
        if (board.get(mx, my) === null) return true;
      } else if (dx === 1 && dy === 1) {
        const s1 = board.get(ax, by);
        const s2 = board.get(bx, ay);
        // Connected unless opponent already occupies both cross points (haned & cut)
        if (!(s1 === opp && s2 === opp)) return true;
      }
    }
  }
  return false;
}

function findInternalCutPoints(board, memberChains) {
  if (memberChains.length < 2) return [];
  const cuts = new Set();
  for (let i = 0; i < memberChains.length; i++) {
    for (let j = i + 1; j < memberChains.length; j++) {
      for (const [ax, ay] of memberChains[i].stonesXY) {
        for (const [bx, by] of memberChains[j].stonesXY) {
          const dx = Math.abs(ax - bx);
          const dy = Math.abs(ay - by);
          if ((dx === 2 && dy === 0) || (dx === 0 && dy === 2)) {
            const mx = (ax + bx) >> 1;
            const my = (ay + by) >> 1;
            if (board.get(mx, my) === null) cuts.add(xyToCoord(mx, my));
          } else if (dx === 1 && dy === 1) {
            if (board.get(ax, by) === null) cuts.add(xyToCoord(ax, by));
            if (board.get(bx, ay) === null) cuts.add(xyToCoord(bx, ay));
          }
        }
      }
    }
  }
  return Array.from(cuts);
}

function findDragonAtPoint(dragons, coord) {
  const target = coord ? coord.toUpperCase() : '';
  return dragons.find((d) => d.stones.includes(target)) || null;
}

function expandBbox(bbox, padding = thresholds.tsumego.bbox_padding) {
  const [minX, minY, maxX, maxY] = bbox;
  return [
    Math.max(0, minX - padding),
    Math.max(0, minY - padding),
    Math.min(SIZE - 1, maxX + padding),
    Math.min(SIZE - 1, maxY + padding)
  ];
}

function bboxToAllowMoves(board, bbox) {
  const [minX, minY, maxX, maxY] = bbox;
  const moves = [];
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (board.get(x, y) === null) {
        moves.push(xyToCoord(x, y));
      }
    }
  }
  return moves;
}

function getRegionStats(board, ownershipGrid, dragons, regionCoords, perspectiveColor = 'B') {
  const own = Array.isArray(ownershipGrid) && ownershipGrid.length === 361
    ? ownershipGrid
    : new Array(361).fill(0);

  let blackOwnSum = 0;
  let blackFirmPts = 0;
  let whiteFirmPts = 0;
  let contestedPts = 0;
  const coordSet = new Set();

  for (const c of regionCoords || []) {
    const xy = coordToXY(c);
    if (!xy || xy.pass) continue;
    const norm = xyToCoord(xy.x, xy.y);
    if (coordSet.has(norm)) continue;
    coordSet.add(norm);

    const val = own[xy.y * SIZE + xy.x];
    blackOwnSum += val;
    if (val >= 0.65) blackFirmPts += 1;
    else if (val <= -0.65) whiteFirmPts += 1;
    else if (Math.abs(val) < 0.45) contestedPts += 1;
  }

  const selfOwnSum = perspectiveColor === 'B' ? blackOwnSum : -blackOwnSum;
  const unsettledDragons = dragons
    .filter((d) => d.status === 'weak_unsettled' && d.stones.some((s) => coordSet.has(s)))
    .map((d) => ({
      dragon_id: d.dragon_id,
      color: d.color,
      stones_count: d.stones_count,
      min_liberties: d.min_liberties,
      ownership: d.ownership
    }));

  return {
    points_count: coordSet.size,
    ownership_sum: Number(Math.max(0, selfOwnSum).toFixed(1)),
    net_black_ownership: Number(blackOwnSum.toFixed(1)),
    black_firm_pts: blackFirmPts,
    white_firm_pts: whiteFirmPts,
    contested_pts: contestedPts,
    unsettled_dragons: unsettledDragons
  };
}

module.exports = {
  analyzeBoard,
  findDragonAtPoint,
  expandBbox,
  bboxToAllowMoves,
  getRegionStats
};
