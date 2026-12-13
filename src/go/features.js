const { SIZE, coordToXY, oppositeColor } = require('./board');
const thresholds = require('../../config/thresholds.json');

/**
 * Deterministic Feature Extractor (Architecture v1.1 §6.2)
 * Classifies blunders purely from scoreLead loss + LogicalGroup ownership transitions:
 * 1. 送死 (suicide_blunder)
 * 2. 漏杀 (missed_kill)
 * 3. 救死子 (saving_dead_stones)
 * 4. 漏断 (missed_cut)
 * 5. 大场缓手 (slow_move)
 * 6. 官子亏 (endgame_loss)
 * 7. 方向错 (wrong_direction)
 */
function classifyMoveFeature({
  moveNo,
  playerColor,
  playedCoord,
  objLoss,
  bestMove,
  topCandidates = [],
  punishLine = [],
  boardBefore,
  dragonsBefore,
  dragonsAfter
}) {
  const cfg = thresholds.features;
  if (objLoss < 2.0) return null;

  const oppColor = oppositeColor(playerColor);
  const playedXY = coordToXY(playedCoord);

  // 1. 救死子 (12k top habit: playing adjacent to already dead stones with ownership < -0.75)
  if (playedXY && !playedXY.pass && objLoss >= cfg.save_dead_min_loss) {
    for (const dBefore of dragonsBefore) {
      if (dBefore.color !== playerColor) continue;
      if (dBefore.ownership > cfg.save_dead_own_before_max) continue;
      if (isMoveNearDragon(playedXY, dBefore, 2)) {
        const matchingAfter = findOverlappingDragon(dBefore, dragonsAfter);
        if (!matchingAfter || matchingAfter.ownership <= cfg.save_dead_own_after_max) {
          return {
            type: '救死子',
            dragon_id: dBefore.dragon_id,
            bbox: dBefore.bbox,
            plain: `这块棋（${dBefore.stones_count}子）原本已处于死棋状态，继续往里添子救不活，白白亏损 ${objLoss.toFixed(1)} 目。`
          };
        }
      }
    }
  }

  // 2. 送死 (Own dragon with >=3 stones drops from >0.3 to <-0.6)
  if (objLoss >= cfg.suicide_min_loss) {
    for (const dBefore of dragonsBefore) {
      if (dBefore.color !== playerColor || dBefore.stones_count < cfg.suicide_min_stones) continue;
      if (dBefore.ownership < cfg.suicide_own_before_min) continue;
      const dAfter = findOverlappingDragon(dBefore, dragonsAfter);
      if (!dAfter || dAfter.ownership <= cfg.suicide_own_after_max) {
        return {
          type: '送死',
          dragon_id: dBefore.dragon_id,
          bbox: dBefore.bbox,
          plain: `未及时做活或连回要子，导致己方 ${dBefore.stones_count} 子大龙阵亡，巨亏 ${objLoss.toFixed(1)} 目。`
        };
      }
    }
    // Also check if newly played stone created a dying group >= 3 stones
    if (playedXY && !playedXY.pass) {
      const playedDragonAfter = dragonsAfter.find(
        (d) => d.color === playerColor && d.stones.includes(playedCoord)
      );
      if (
        playedDragonAfter &&
        playedDragonAfter.stones_count >= cfg.suicide_min_stones &&
        playedDragonAfter.ownership <= cfg.suicide_own_after_max
      ) {
        return {
          type: '送死',
          dragon_id: playedDragonAfter.dragon_id,
          bbox: playedDragonAfter.bbox,
          plain: `深入敌阵强行作战缺乏接应，局部 ${playedDragonAfter.stones_count} 子被吃，亏损 ${objLoss.toFixed(1)} 目。`
        };
      }
    }
  }

  // 3. 漏断 (Internal cut points existed on own dragon, opponent's punish / AI best hits near cut)
  if (objLoss >= cfg.missed_cut_min_loss) {
    const refFirst = punishLine[0] || bestMove;
    for (const dBefore of dragonsBefore) {
      if (dBefore.color !== playerColor) continue;
      if (dBefore.cut_points && dBefore.cut_points.length > 0) {
        if (
          (refFirst && dBefore.cut_points.includes(refFirst)) ||
          (refFirst && isCoordNearList(refFirst, dBefore.cut_points, 1))
        ) {
          return {
            type: '漏断',
            dragon_id: dBefore.dragon_id,
            bbox: dBefore.bbox,
            plain: `棋形存在明显断点（${dBefore.cut_points[0]} 附近），未及时补断将被分断严厉惩罚，亏损 ${objLoss.toFixed(1)} 目。`
          };
        }
      }
    }
  }

  // 4. 漏杀 (Opponent unsettled weak dragon near bestMove survived because user missed critical point)
  if (objLoss >= cfg.missed_kill_min_loss && bestMove) {
    const bestXY = coordToXY(bestMove);
    if (bestXY && !bestXY.pass) {
      for (const oppDragon of dragonsBefore) {
        if (oppDragon.color !== oppColor) continue;
        if (oppDragon.status === 'weak_unsettled' && isMoveNearDragon(bestXY, oppDragon, 2)) {
          return {
            type: '漏杀',
            dragon_id: oppDragon.dragon_id,
            bbox: oppDragon.bbox,
            plain: `错失局部击杀/搜刮敌方弱棋（${oppDragon.stones_count}子）的急所 ${bestMove}，放虎归山亏损 ${objLoss.toFixed(1)} 目。`
          };
        }
      }
    }
  }

  // 5. 官子亏 (Move >= 130, no major life-and-death swing, loss >= 2.5)
  if (moveNo >= cfg.endgame_min_move_no && objLoss >= cfg.endgame_min_loss) {
    return {
      type: '官子亏',
      dragon_id: null,
      bbox: bboxAroundCoords([playedCoord, bestMove].filter(Boolean)),
      plain: `官子阶段次序或选点亏损，此时 ${bestMove || '先手大官子'} 价值更大，损失 ${objLoss.toFixed(1)} 目。`
    };
  }

  // 6. 方向错 (Move < 80, AI top candidates cluster far away from played move)
  if (
    moveNo < cfg.wrong_dir_max_move_no &&
    objLoss >= cfg.wrong_dir_min_loss &&
    playedXY &&
    !playedXY.pass &&
    topCandidates.length >= 2
  ) {
    const topNear = topCandidates.slice(0, 3).filter((c) => c.move && c.move !== 'PASS');
    if (topNear.length >= 2) {
      const allFar = topNear.every((c) => {
        const cxy = coordToXY(c.move);
        return cxy && !cxy.pass && Math.abs(cxy.x - playedXY.x) + Math.abs(cxy.y - playedXY.y) >= cfg.wrong_dir_manhattan_min;
      });
      if (allFar) {
        return {
          type: '方向错',
          dragon_id: null,
          bbox: bboxAroundCoords([playedCoord, bestMove].filter(Boolean)),
          plain: `行棋方向偏差，全局急所与最大价值点在 ${bestMove} 一带，此处落子亏损 ${objLoss.toFixed(1)} 目。`
        };
      }
    }
  }

  // 7. 大场缓手 (Move < 120, loss >= 4.5)
  if (moveNo <= cfg.slow_move_max_move_no && objLoss >= cfg.slow_move_min_loss) {
    return {
      type: '大场缓手',
      dragon_id: null,
      bbox: bboxAroundCoords([playedCoord, bestMove].filter(Boolean)),
      plain: `局部步调过缓（效率偏低），错过了全局急所或大场 ${bestMove}，亏损 ${objLoss.toFixed(1)} 目。`
    };
  }

  return {
    type: moveNo > 120 ? '官子亏' : '大场缓手',
    dragon_id: null,
    bbox: bboxAroundCoords([playedCoord, bestMove].filter(Boolean)),
    plain: `此手效率不及推荐选点 ${bestMove}，亏损 ${objLoss.toFixed(1)} 目。`
  };
}

/**
 * 4-Dimensional ScoreLead Bill Decomposition (Architecture v1.1 §6.3)
 * Explains "Why am I behind?" in concrete terms:
 * firm_territory_diff + potential_thickness_diff + dead_and_captures_diff - komi
 */
function decomposeScoreLead(board, ownershipGrid, dragons, komi = 7.5, engineScoreLeadBlack = null) {
  const own = Array.isArray(ownershipGrid) && ownershipGrid.length === 361
    ? ownershipGrid
    : new Array(361).fill(0);

  let blackFirm = 0;
  let whiteFirm = 0;
  let potentialDiff = 0;

  for (let i = 0; i < 361; i++) {
    const v = own[i];
    if (board.grid[i] === null) {
      if (v > 0.80) blackFirm += v;
      else if (v < -0.80) whiteFirm += Math.abs(v);
      else if (Math.abs(v) > 0.15) potentialDiff += v;
    }
  }

  let deadStonesNetBlack = 0;
  for (const d of dragons) {
    if (d.status === 'dead') {
      // Under Chinese area scoring, a dead stone flips 2 points relative to living stone
      if (d.color === 'W') deadStonesNetBlack += d.stones_count * 1.6;
      else deadStonesNetBlack -= d.stones_count * 1.6;
    }
  }

  const capturesDiff = (board.captures.B - board.captures.W);
  const territoryDiff = blackFirm - whiteFirm;
  const rawSum = territoryDiff + potentialDiff + deadStonesNetBlack + capturesDiff - komi;
  const targetLead = Number.isFinite(engineScoreLeadBlack) ? engineScoreLeadBlack : rawSum;
  // Absorb minor residual into potential/thickness so the 4-line bill sums cleanly to scoreLead
  const adjustedPotential = potentialDiff + (targetLead - rawSum);

  return {
    score_lead_black: Number(targetLead.toFixed(1)),
    black_firm_territory: Number(blackFirm.toFixed(1)),
    white_firm_territory: Number(whiteFirm.toFixed(1)),
    territory_diff: Number(territoryDiff.toFixed(1)),
    potential_diff: Number(adjustedPotential.toFixed(1)),
    dead_and_captures_diff: Number((deadStonesNetBlack + capturesDiff).toFixed(1)),
    komi_black_penalty: Number((-komi).toFixed(1))
  };
}

function findOverlappingDragon(targetDragon, dragonsList) {
  const set = new Set(targetDragon.stones);
  let best = null;
  let bestOverlap = 0;
  for (const d of dragonsList) {
    if (d.color !== targetDragon.color) continue;
    let overlap = 0;
    for (const s of d.stones) {
      if (set.has(s)) overlap++;
    }
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = d;
    }
  }
  return best;
}

function isMoveNearDragon(xy, dragon, maxDist = 2) {
  const [minX, minY, maxX, maxY] = dragon.bbox;
  if (xy.x < minX - maxDist || xy.x > maxX + maxDist || xy.y < minY - maxDist || xy.y > maxY + maxDist) {
    return false;
  }
  for (const s of dragon.stones) {
    const sxy = coordToXY(s);
    if (sxy && Math.abs(sxy.x - xy.x) + Math.abs(sxy.y - xy.y) <= maxDist) return true;
  }
  return false;
}

function isCoordNearList(coord, targetList, maxDist = 1) {
  const xy = coordToXY(coord);
  if (!xy || xy.pass) return false;
  for (const t of targetList) {
    const txy = coordToXY(t);
    if (txy && Math.abs(txy.x - xy.x) + Math.abs(txy.y - xy.y) <= maxDist) return true;
  }
  return false;
}

function bboxAroundCoords(coords) {
  let minX = 6;
  let minY = 6;
  let maxX = 12;
  let maxY = 12;
  const xys = coords.map(coordToXY).filter((p) => p && !p.pass);
  if (xys.length > 0) {
    minX = Math.min(...xys.map((p) => p.x));
    minY = Math.min(...xys.map((p) => p.y));
    maxX = Math.max(...xys.map((p) => p.x));
    maxY = Math.max(...xys.map((p) => p.y));
  }
  return [
    Math.max(0, minX - 3),
    Math.max(0, minY - 3),
    Math.min(SIZE - 1, maxX + 3),
    Math.min(SIZE - 1, maxY + 3)
  ];
}

module.exports = {
  classifyMoveFeature,
  decomposeScoreLead
};
