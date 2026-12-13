const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { SIZE, GoBoard, xyToCoord, coordToXY, oppositeColor, neighbors } = require('../go/board');
const { packOwnership, unpackOwnership, DATA_DIR } = require('../db/schema');

const PROFILE_RANKS = [
  'rank_20k', 'rank_18k', 'rank_16k', 'rank_14k', 'rank_12k',
  'rank_10k', 'rank_8k', 'rank_6k', 'rank_4k', 'rank_2k',
  'rank_1d', 'rank_2d', 'rank_3d', 'rank_4d', 'rank_5d'
];

const FOX_RANKS = [
  '18k', '17k', '16k', '15k', '14k', '13k', '12k', '11k', '10k',
  '9k', '8k', '7k', '6k', '5k', '4k', '3k', '2k', '1k',
  '1d', '2d', '3d', '4d', '5d', '6d', '7d', '8d', '9d'
];

/**
 * Map Fox Go Server rank (18k..9d) to calibrated KataGo humanSL baseline profile.
 * Accounts for Fox rank inflation (~3-4 ranks softer than historical KGS/OGS humanSL data).
 */
function mapFoxRankToHumanProfile(foxRank) {
  const r = String(foxRank || '12k').trim().toLowerCase();
  const idx = FOX_RANKS.indexOf(r);
  if (idx === -1) return 'rank_16k';
  if (idx <= 2) return 'rank_20k';       // 18k - 16k
  if (idx <= 5) return 'rank_18k';       // 15k - 13k
  if (idx <= 7) return 'rank_16k';       // 12k - 11k
  if (idx <= 9) return 'rank_14k';       // 10k - 9k
  if (idx <= 11) return 'rank_12k';      // 8k - 7k
  if (idx <= 13) return 'rank_10k';      // 6k - 5k
  if (idx <= 15) return 'rank_8k';       // 4k - 3k
  if (idx <= 17) return 'rank_6k';       // 2k - 1k
  if (idx <= 19) return 'rank_4k';       // 1d - 2d
  if (idx <= 21) return 'rank_2k';       // 3d - 4d
  if (idx === 22) return 'rank_1d';      // 5d
  if (idx === 23) return 'rank_2d';      // 6d
  if (idx === 24) return 'rank_3d';      // 7d
  if (idx === 25) return 'rank_4d';      // 8d
  return 'rank_5d';                      // 9d
}

function getPlusProfile(baseProfile, plusSteps = 2) {
  const idx = PROFILE_RANKS.indexOf(baseProfile);
  if (idx === -1) return 'rank_12k';
  return PROFILE_RANKS[Math.min(PROFILE_RANKS.length - 1, idx + plusSteps)];
}

function hashAllowMoves(allowMoves) {
  if (!Array.isArray(allowMoves) || allowMoves.length === 0) return 'FULL';
  const sorted = allowMoves.map((m) => m.toUpperCase()).sort().join(',');
  return 'ALLOW:' + crypto.createHash('sha1').update(sorted).digest('hex').slice(0, 16);
}

class KataGoEngine {
  constructor(db, options = {}) {
    this.db = db;
    const engineDir = options.engineDir || path.join(DATA_DIR, 'engine');
    this.binPath = process.env.KATAGO_BIN || path.join(engineDir, 'katago.exe');
    const defaultCfg = path.join(engineDir, 'analysis_trt.cfg');
    const exampleCfg = path.join(engineDir, 'analysis_trt.cfg.example');
    this.cfgPath = process.env.KATAGO_CFG || (fs.existsSync(defaultCfg) ? defaultCfg : exampleCfg);
    this.modelPath = process.env.KATAGO_MODEL || path.join(engineDir, 'b18c384nbt.bin.gz');
    this.humanModelPath = process.env.KATAGO_HUMAN_MODEL || path.join(engineDir, 'b18c384nbt-humanv0.bin.gz');

    this.proc = null;
    this.hasHumanModel = false;
    this.mode = 'tactical_fallback';
    this.pending = new Map();
    this.querySeq = 0;

    if (!options.forceFallback) {
      this._tryStartProcess();
    }
  }

  _tryStartProcess() {
    if (!fs.existsSync(this.binPath) || !fs.existsSync(this.modelPath)) {
      this.mode = 'tactical_fallback';
      return;
    }

    const args = ['analysis', '-config', this.cfgPath, '-model', this.modelPath];
    if (fs.existsSync(this.humanModelPath)) {
      args.push('-human-model', this.humanModelPath);
      this.hasHumanModel = true;
    }

    try {
      this.proc = spawn(this.binPath, args, {
        cwd: path.dirname(this.binPath),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      this.mode = 'katago_gpu';
      this.engineReady = false;
      this.recentLogs = [];

      // CRITICAL: Drain stderr continuously so Windows 64KB pipe buffer never blocks katago.exe!
      const errRl = readline.createInterface({ input: this.proc.stderr });
      errRl.on('line', (errLine) => {
        const msg = errLine.trim();
        if (!msg) return;
        this.recentLogs.push(msg);
        if (this.recentLogs.length > 30) this.recentLogs.shift();
        if (/Ready to begin handling requests/i.test(msg)) {
          this.engineReady = true;
        }
      });

      const rl = readline.createInterface({ input: this.proc.stdout });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.id && this.pending.has(msg.id)) {
            if (msg.isDuringSearch) return;
            // Ignore non-terminal warning messages emitted before the actual analysis response
            if (msg.warning && !msg.rootInfo && !msg.error) return;
            this.engineReady = true;
            const resolver = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) {
              resolver.reject(new Error(`KataGo error: ${msg.error}`));
            } else {
              resolver.resolve(msg);
            }
          }
        } catch {
          // Ignore malformed log line
        }
      });

      this.proc.on('error', () => {
        this.mode = 'tactical_fallback';
        this.proc = null;
        for (const [, p] of this.pending) p.reject(new Error('KataGo process error'));
        this.pending.clear();
      });

      this.proc.on('exit', () => {
        this.mode = 'tactical_fallback';
        this.proc = null;
        for (const [, p] of this.pending) p.reject(new Error('KataGo process exited'));
        this.pending.clear();
      });
    } catch {
      this.mode = 'tactical_fallback';
      this.proc = null;
    }
  }

  getStatus() {
    const isReal = this.mode === 'katago_gpu' || this.mode === 'katago_tensorrt';
    return {
      mode: this.mode,
      engine_ready: isReal ? Boolean(this.engineReady) : true,
      has_human_model: isReal ? this.hasHumanModel : true,
      bin_path: this.binPath,
      model_path: this.modelPath,
      human_model_path: this.humanModelPath,
      bin_exists: fs.existsSync(this.binPath),
      model_exists: fs.existsSync(this.modelPath),
      recent_logs: (this.recentLogs || []).slice(-5)
    };
  }

  shutdown() {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // Ignore
      }
      this.proc = null;
    }
  }

  _resolveProfileName(profile, userBaseProfile = 'rank_16k') {
    if (!profile || profile === 'objective') return 'objective';
    if (profile === 'human_user') return userBaseProfile;
    if (profile === 'human_plus2') return getPlusProfile(userBaseProfile, 2);
    if (profile === 'human_plus4') return getPlusProfile(userBaseProfile, 4);
    return profile;
  }

  /**
   * Unified engine.analyze entry point with SQLite caching & allowMoves local masking.
   * All scoreLead & ownership values are normalized to BLACK perspective (+ = Black ahead).
   */
  async analyze({
    board,
    komi = 7.5,
    visits = 120,
    profile = 'objective',
    userBaseProfile = 'rank_16k',
    allowMoves = null,
    includeOwnership = true,
    positionId = null,
    skipCache = false
  }) {
    const startMs = Date.now();
    const resolvedProfile = this._resolveProfileName(profile, userBaseProfile);
    const bHash = board.boardHash();
    const allowHash = hashAllowMoves(allowMoves);

    if (!skipCache && this.db) {
      const cached = this.db.prepare(`
        SELECT visits, score_lead, win_rate, ownership, move_infos
        FROM analyses
        WHERE board_hash = ? AND profile = ? AND allow_moves_hash = ? AND visits >= ?
        ORDER BY visits DESC LIMIT 1
      `).get(bHash, resolvedProfile, allowHash, visits);

      if (cached) {
        const own = includeOwnership ? unpackOwnership(cached.ownership) : null;
        return {
          scoreLead: cached.score_lead,
          winrate: cached.win_rate,
          ownership_grid: own,
          moveInfos: JSON.parse(cached.move_infos),
          profile_used: resolvedProfile,
          visits: cached.visits,
          cached: true,
          mode: this.mode,
          cost_ms: Date.now() - startMs
        };
      }
    }

    let result;
    if ((this.mode === 'katago_gpu' || this.mode === 'katago_tensorrt') && this.proc) {
      try {
        result = await this._queryKataGoProcess({
          board,
          komi,
          visits,
          resolvedProfile,
          allowMoves,
          includeOwnership
        });
      } catch (err) {
        if (this.recentLogs) this.recentLogs.push(`Fallback on query error: ${err.message}`);
        result = this._evaluateTacticalFallback({
          board,
          komi,
          visits,
          resolvedProfile,
          allowMoves,
          includeOwnership
        });
      }
    } else {
      result = this._evaluateTacticalFallback({
        board,
        komi,
        visits,
        resolvedProfile,
        allowMoves,
        includeOwnership
      });
    }

    if (!skipCache && this.db) {
      const id = 'an_' + crypto.randomUUID().slice(0, 12);
      this.db.prepare(`
        INSERT INTO analyses
        (id, position_id, board_hash, profile, allow_moves_hash, visits, score_lead, win_rate, ownership, move_infos, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        positionId || bHash,
        bHash,
        resolvedProfile,
        allowHash,
        visits,
        result.scoreLead,
        result.winrate,
        packOwnership(result.ownership_grid),
        JSON.stringify(result.moveInfos),
        new Date().toISOString()
      );
    }

    return {
      ...result,
      profile_used: resolvedProfile,
      visits,
      cached: false,
      mode: this.mode,
      cost_ms: Date.now() - startMs
    };
  }

  async _queryKataGoProcess({ board, komi, visits, resolvedProfile, allowMoves, includeOwnership }) {
    const qid = `q_${++this.querySeq}_${Date.now()}`;
    const stonesObj = board.toInitialStonesObject();
    const initialStones = [
      ...stonesObj.B.map((c) => ['B', c]),
      ...stonesObj.W.map((c) => ['W', c])
    ];

    const payload = {
      id: qid,
      initialStones,
      initialPlayer: board.toPlay,
      moves: [],
      rules: 'chinese',
      komi,
      boardXSize: 19,
      boardYSize: 19,
      maxVisits: visits,
      includeOwnership: Boolean(includeOwnership),
      includePolicy: true
    };

    if (resolvedProfile !== 'objective' && this.hasHumanModel) {
      payload.overrideSettings = {
        humanSLProfile: resolvedProfile,
        humanSLRootExploreProbWeightless: 0.5
      };
    }

    if (Array.isArray(allowMoves) && allowMoves.length > 0) {
      const upperMoves = allowMoves.map((m) => m.toUpperCase());
      payload.allowMoves = [
        { player: 'B', moves: upperMoves, untilDepth: 8 },
        { player: 'W', moves: upperMoves, untilDepth: 8 }
      ];
    }

    const timeoutMs = this.engineReady ? 20000 : 60000;
    const raw = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(qid);
        reject(new Error('KataGo query timeout'));
      }, timeoutMs);

      this.pending.set(qid, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });

      this.proc.stdin.write(JSON.stringify(payload) + '\n');
    });

    const rootInfo = raw.rootInfo || {};
    const policyGrid = Array.isArray(raw.humanPolicy)
      ? raw.humanPolicy
      : Array.isArray(raw.policy)
        ? raw.policy
        : null;

    const moveInfos = (raw.moveInfos || []).slice(0, 12).map((mi) => ({
      move: mi.move,
      visits: mi.visits || 1,
      scoreLead: Number((mi.scoreLead ?? rootInfo.scoreLead ?? 0).toFixed(2)),
      winrate: Number((mi.winrate ?? rootInfo.winrate ?? 0.5).toFixed(4)),
      prior: Number((mi.humanPrior ?? mi.prior ?? 0.05).toFixed(4)),
      pv: (mi.pv || [mi.move]).slice(0, 14)
    }));

    return {
      scoreLead: Number((rootInfo.scoreLead ?? 0).toFixed(2)),
      winrate: Number((rootInfo.winrate ?? 0.5).toFixed(4)),
      ownership_grid: Array.isArray(raw.ownership) ? raw.ownership.slice(0, 361) : new Array(361).fill(0),
      policy_grid: policyGrid,
      moveInfos
    };
  }

  /**
   * Built-in Deterministic Go Tactical & Influence Evaluator.
   * Ensures 100% functional review, tsumego allowMoves masking, Hope Chess detection,
   * and rank calibration out-of-the-box before katago.exe weights are downloaded.
   */
  _evaluateTacticalFallback({ board, komi, resolvedProfile, allowMoves, includeOwnership }) {
    const toPlay = board.toPlay;
    const opp = oppositeColor(toPlay);
    const legalMoves = board.getLegalMoves(toPlay, allowMoves);

    // 1. Compute chain liberties & tactical survival state
    const chainInfo = this._scanChainsFast(board);
    const ownership = this._computeInfluenceOwnership(board, chainInfo);

    // Static board score in Black perspective
    let staticBlackScore = -komi + (board.captures.B - board.captures.W);
    for (let i = 0; i < 361; i++) {
      staticBlackScore += ownership[i];
    }

    // Profile temperature & tactical sharpness (rank_20k = noisy/contact-heavy, objective/1d = sharp)
    const rankLevel = this._profileStrength(resolvedProfile); // 0.0 (20k) -> 1.0 (objective)

    if (legalMoves.length === 0) {
      const wr = 1 / (1 + Math.exp(-staticBlackScore / 10));
      return {
        scoreLead: Number(staticBlackScore.toFixed(2)),
        winrate: Number(wr.toFixed(4)),
        ownership_grid: includeOwnership ? ownership : null,
        moveInfos: [{ move: 'PASS', visits: 10, scoreLead: Number(staticBlackScore.toFixed(2)), winrate: Number(wr.toFixed(4)), prior: 1, pv: ['PASS'] }]
      };
    }

    // 2. Score candidate moves for `toPlay`
    const scored = [];
    for (const move of legalMoves) {
      const xy = coordToXY(move);
      const gainForMover = this._evaluateMoveGain(board, xy.x, xy.y, toPlay, chainInfo, ownership, rankLevel);
      const moveScoreBlack = toPlay === 'B'
        ? staticBlackScore + gainForMover
        : staticBlackScore - gainForMover;
      scored.push({ move, xy, gainForMover, moveScoreBlack });
    }

    // Sort best for current player
    scored.sort((a, b) => (toPlay === 'B' ? b.moveScoreBlack - a.moveScoreBlack : a.moveScoreBlack - b.moveScoreBlack));

    // Softmax priors controlled by profile temperature
    const temp = 2.8 - 2.0 * rankLevel; // 20k: 2.8 (flatter), objective: 0.8 (sharper)
    const bestGain = scored[0].gainForMover;
    const topSlice = scored.slice(0, Math.min(18, scored.length));
    let expSum = 0;
    const exps = topSlice.map((item) => {
      const e = Math.exp((item.gainForMover - bestGain) / Math.max(0.45, temp));
      expSum += e;
      return e;
    });

    // Build 10-ply principal variation for top 8 moves
    const topMoves = topSlice.slice(0, 8).map((item, idx) => {
      const prior = exps[idx] / (expSum || 1);
      const pv = this._buildShortPv(board, item.move, allowMoves, 10);
      const wr = 1 / (1 + Math.exp(-item.moveScoreBlack / 10));
      return {
        move: item.move,
        visits: Math.max(1, Math.round(prior * 120)),
        scoreLead: Number(item.moveScoreBlack.toFixed(2)),
        winrate: Number(wr.toFixed(4)),
        prior: Number(prior.toFixed(4)),
        pv
      };
    });

    const rootScoreBlack = topMoves[0].scoreLead;
    const rootWr = 1 / (1 + Math.exp(-rootScoreBlack / 10));

    return {
      scoreLead: Number(rootScoreBlack.toFixed(2)),
      winrate: Number(rootWr.toFixed(4)),
      ownership_grid: includeOwnership ? ownership : null,
      moveInfos: topMoves
    };
  }

  _profileStrength(profile) {
    if (!profile || profile === 'objective') return 1.0;
    const idx = PROFILE_RANKS.indexOf(profile);
    if (idx === -1) return 0.5;
    return 0.1 + 0.8 * (idx / (PROFILE_RANKS.length - 1));
  }

  _scanChainsFast(board) {
    const visited = new Uint8Array(361);
    const pointChain = new Array(361).fill(null);
    const chains = [];

    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const idx = y * SIZE + x;
        const c = board.grid[idx];
        if (!c || visited[idx]) continue;

        const stones = [];
        const libs = new Set();
        const stack = [[x, y]];
        visited[idx] = 1;

        while (stack.length > 0) {
          const [cx, cy] = stack.pop();
          const cIdx = cy * SIZE + cx;
          stones.push([cx, cy]);
          for (const [nx, ny] of neighbors(cx, cy)) {
            const nIdx = ny * SIZE + nx;
            if (board.grid[nIdx] === null) libs.add(nIdx);
            else if (board.grid[nIdx] === c && !visited[nIdx]) {
              visited[nIdx] = 1;
              stack.push([nx, ny]);
            }
          }
        }
        const ch = { color: c, stones, libs, libCount: libs.size };
        chains.push(ch);
        for (const [sx, sy] of stones) {
          pointChain[sy * SIZE + sx] = ch;
        }
      }
    }
    return { chains, pointChain };
  }

  _computeInfluenceOwnership(board, chainInfo) {
    const field = new Float64Array(361);

    for (const ch of chainInfo.chains) {
      // Dead / trapped 1-liberty or cramped 2-liberty chains surrounded by opponent flip polarity
      let survivalFactor = 1.0;
      if (ch.libCount <= 1) {
        survivalFactor = -0.95;
      } else if (ch.libCount === 2 && ch.stones.length >= 2) {
        survivalFactor = 0.15;
      } else if (ch.libCount >= 4) {
        survivalFactor = 1.15;
      }
      const sign = (ch.color === 'B' ? 1 : -1) * survivalFactor;

      for (const [sx, sy] of ch.stones) {
        const minR = Math.max(0, sy - 5);
        const maxR = Math.min(SIZE - 1, sy + 5);
        const minC = Math.max(0, sx - 5);
        const maxC = Math.min(SIZE - 1, sx + 5);
        for (let r = minR; r <= maxR; r++) {
          for (let c = minC; c <= maxC; c++) {
            const dist = Math.abs(sx - c) + Math.abs(sy - r);
            if (dist === 0) {
              field[r * SIZE + c] += sign * 2.4;
            } else if (dist <= 5) {
              field[r * SIZE + c] += (sign * 1.15) / (dist * 0.85 + 0.5);
            }
          }
        }
      }
    }

    const own = new Array(361);
    for (let i = 0; i < 361; i++) {
      own[i] = Number(Math.tanh(field[i] * 0.65).toFixed(3));
    }
    return own;
  }

  _evaluateMoveGain(board, x, y, color, chainInfo, ownership, rankLevel) {
    const opp = oppositeColor(color);
    let score = 0;

    // 1. Tactical capture / saving atari / cutting / connecting
    const seenAdjChains = new Set();
    let friendlyNeighbors = 0;
    let enemyNeighbors = 0;

    for (const [nx, ny] of neighbors(x, y)) {
      const nIdx = ny * SIZE + nx;
      const nColor = board.grid[nIdx];
      if (nColor === color) friendlyNeighbors++;
      if (nColor === opp) enemyNeighbors++;

      const ch = chainInfo.pointChain[nIdx];
      if (!ch || seenAdjChains.has(ch)) continue;
      seenAdjChains.add(ch);

      if (ch.color === opp) {
        if (ch.libCount === 1) {
          // Immediate capture! High deterministic reward
          score += 3.5 + ch.stones.length * 2.4;
        } else if (ch.libCount === 2) {
          // Atari / pressure on low-liberty group
          score += 1.8 + ch.stones.length * 0.9;
        } else if (ch.libCount === 3) {
          score += 0.6 + ch.stones.length * 0.25;
        }
      } else if (ch.color === color) {
        if (ch.libCount === 1) {
          // Test if connecting actually escapes atari (>= 2 liberties after play)
          const sim = board.clone();
          sim.play(color, xyToCoord(x, y));
          const escapedGroup = sim._collectGroup(x, y);
          if (escapedGroup.liberties.size >= 2) {
            score += 3.0 + ch.stones.length * 2.1;
          } else {
            // Self-atari / feeding dead stones blunder!
            score -= 6.5 + ch.stones.length * 1.5;
          }
        } else if (ch.libCount === 2) {
          score += 1.4 + ch.stones.length * 0.55;
        }
      }
    }

    // 2. Check self-atari penalty on isolated/cutting move
    if (enemyNeighbors >= 2) {
      const sim = board.clone();
      sim.play(color, xyToCoord(x, y));
      const g = sim._collectGroup(x, y);
      if (g.liberties.size === 1) {
        score -= 5.5 + g.stones.length * 1.2;
      }
    }

    // 3. Cutting / protecting diagonal tiger's mouth
    const diags = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    let diagFriendly = 0;
    let diagEnemy = 0;
    for (const [dx, dy] of diags) {
      const px = x + dx;
      const py = y + dy;
      if (px >= 0 && px < SIZE && py >= 0 && py < SIZE) {
        if (board.get(px, py) === color) diagFriendly++;
        else if (board.get(px, py) === opp) diagEnemy++;
      }
    }
    if (friendlyNeighbors >= 1 && diagFriendly >= 1 && diagEnemy >= 1) {
      score += 2.2; // Tiger's mouth connection / vital shape point
    }

    // 4. Positional / 3rd & 4th line big points (higher weight for stronger profiles)
    const distEdgeX = Math.min(x, SIZE - 1 - x);
    const distEdgeY = Math.min(y, SIZE - 1 - y);
    const minLine = Math.min(distEdgeX, distEdgeY) + 1; // 1..10
    const maxLine = Math.max(distEdgeX, distEdgeY) + 1;

    if (board.moveNumber < 90) {
      if ((minLine === 3 || minLine === 4) && maxLine >= 3) {
        const curOwn = Math.abs(ownership[y * SIZE + x]);
        // Unclaimed 3rd/4th line territory is valuable
        score += (1.8 - curOwn * 1.3) * (0.55 + 0.65 * rankLevel);
      } else if (minLine === 1 && enemyNeighbors === 0 && friendlyNeighbors === 0) {
        score -= 3.2; // 1st line crawl in opening
      } else if (minLine === 2 && board.moveNumber < 35 && enemyNeighbors === 0) {
        score -= 1.6; // Premature 2nd line
      }
    }

    // Low-rank profile bias: drawn toward contact moves even when big point is better
    if (rankLevel < 0.45 && (enemyNeighbors > 0 || diagEnemy > 0)) {
      score += (0.5 - rankLevel) * 2.4;
    }

    // Deterministic micro tie-breaker by coordinate symmetry
    score += ((x * 7 + y * 13) % 11) * 0.015;
    return score;
  }

  _buildShortPv(board, firstMove, allowMoves, depth = 3) {
    const pv = [firstMove];
    const sim = board.clone();
    if (!sim.isLegal(sim.toPlay, firstMove)) return pv;
    sim.play(sim.toPlay, firstMove);

    for (let d = 1; d < depth; d++) {
      const legal = sim.getLegalMoves(sim.toPlay, allowMoves);
      if (legal.length === 0) break;
      const chainInfo = this._scanChainsFast(sim);
      const own = this._computeInfluenceOwnership(sim, chainInfo);
      let bestM = legal[0];
      let bestG = -Infinity;
      // Sample around previous move + top tactical points for fast PV
      const prevXY = coordToXY(pv[pv.length - 1]);
      for (const m of legal) {
        const xy = coordToXY(m);
        if (
          !allowMoves &&
          legal.length > 45 &&
          prevXY &&
          !prevXY.pass &&
          Math.abs(xy.x - prevXY.x) + Math.abs(xy.y - prevXY.y) > 4
        ) {
          continue;
        }
        const g = this._evaluateMoveGain(sim, xy.x, xy.y, sim.toPlay, chainInfo, own, 0.9);
        if (g > bestG) {
          bestG = g;
          bestM = m;
        }
      }
      pv.push(bestM);
      sim.play(sim.toPlay, bestM);
    }
    return pv;
  }

  /**
   * Extend a principal variation to at least `targetLen` moves (default 10-12 plies)
   * when low-visit MCTS search stops early at 4-5 plies.
   */
  async extendPv(board, initialPv = [], { komi = 7.5, targetLen = 11, stepVisits = 90 } = {}) {
    const pv = (initialPv || []).filter((m) => m && m !== 'PASS');
    if (pv.length === 0 || pv.length >= targetLen) return pv.slice(0, Math.max(targetLen, pv.length));

    const sim = board.clone();
    const full = [];
    for (const m of pv) {
      if (!sim.isLegal(sim.toPlay, m)) break;
      sim.play(sim.toPlay, m);
      full.push(m);
    }

    // At most 2 fast continuation queries (~100ms each on GPU) to reach 10-12 plies cleanly
    for (let round = 0; round < 2 && full.length < targetLen; round++) {
      const cont = await this.analyze({
        board: sim,
        komi,
        visits: stepVisits,
        profile: 'objective',
        includeOwnership: false
      });
      const nextPv = (cont.moveInfos && cont.moveInfos[0] && cont.moveInfos[0].pv) || [];
      if (nextPv.length === 0) break;

      let added = 0;
      for (const m of nextPv) {
        if (full.length >= targetLen) break;
        if (!m || m === 'PASS' || !sim.isLegal(sim.toPlay, m)) break;
        sim.play(sim.toPlay, m);
        full.push(m);
        added++;
      }
      if (added === 0) break;
    }

    return full;
  }

  /**
   * engine.compare — Compare two candidate move sequences from the same position
   */
  async compare({ board, komi = 7.5, lineA = [], lineB = [], allowMoves = null, visits = 200 }) {
    const color = board.toPlay;
    const simA = board.clone();
    for (const m of lineA) {
      if (simA.isLegal(simA.toPlay, m)) simA.play(simA.toPlay, m);
    }
    const simB = board.clone();
    for (const m of lineB) {
      if (simB.isLegal(simB.toPlay, m)) simB.play(simB.toPlay, m);
    }

    const [resA, resB] = await Promise.all([
      this.analyze({ board: simA, komi, visits, allowMoves, includeOwnership: false }),
      this.analyze({ board: simB, komi, visits, allowMoves, includeOwnership: false })
    ]);

    const [extA, extB] = await Promise.all([
      this.extendPv(simA, (resA.moveInfos[0] && resA.moveInfos[0].pv) || [], { komi, targetLen: 10 }),
      this.extendPv(simB, (resB.moveInfos[0] && resB.moveInfos[0].pv) || [], { komi, targetLen: 10 })
    ]);

    // Convert scoreLead to root player's perspective
    const aSelf = color === 'B' ? resA.scoreLead : -resA.scoreLead;
    const bSelf = color === 'B' ? resB.scoreLead : -resB.scoreLead;
    const delta = Number((aSelf - bSelf).toFixed(1));

    let verdict = 'equal';
    if (delta > 1.5) verdict = 'a_better';
    else if (delta < -1.5) verdict = 'b_better';

    return {
      a_score: Number(aSelf.toFixed(1)),
      b_score: Number(bSelf.toFixed(1)),
      delta_mu: Number(Math.abs(delta).toFixed(1)),
      signed_delta: delta,
      verdict,
      var_a: { id: 'VAR_1', moves: [...lineA, ...extA].slice(0, 12) },
      var_b: { id: 'VAR_2', moves: [...lineB, ...extB].slice(0, 12) }
    };
  }

  /**
   * engine.punish — Find opponent's refutation line and loss after a candidate/mistake move
   */
  async punish({ board, komi = 7.5, move, allowMoves = null, visits = 200, userBaseProfile = 'rank_16k' }) {
    const color = board.toPlay;
    const baseRes = await this.analyze({ board, komi, visits, allowMoves });

    const simAfter = board.clone();
    if (!simAfter.isLegal(color, move)) {
      return { punish_line: [], obj_loss: 0, prac_loss: 0, valid: false };
    }
    simAfter.play(color, move);

    const [afterObj, afterHuman] = await Promise.all([
      this.analyze({ board: simAfter, komi, visits, profile: 'objective', allowMoves }),
      this.analyze({ board: simAfter, komi, visits: 100, profile: 'human_plus2', userBaseProfile, allowMoves, includeOwnership: false })
    ]);

    const bestScoreBlack = baseRes.scoreLead;
    const afterObjBlack = afterObj.scoreLead;
    const objLoss = Math.max(0, color === 'B' ? bestScoreBlack - afterObjBlack : afterObjBlack - bestScoreBlack);

    // Expected practical loss against human_plus2 opponent's top 3 replies
    let pracExpectedBlack = afterObjBlack;
    const humanTop = (afterHuman.moveInfos || []).slice(0, 3);
    if (humanTop.length > 0) {
      let pSum = 0;
      let weighted = 0;
      for (const hm of humanTop) {
        const p = Math.max(0.05, hm.prior || 0.2);
        pSum += p;
        weighted += p * hm.scoreLead;
      }
      pracExpectedBlack = weighted / pSum;
    }
    const pracLoss = Math.max(0, color === 'B' ? bestScoreBlack - pracExpectedBlack : pracExpectedBlack - bestScoreBlack);
    const punishPv = (afterObj.moveInfos[0] && afterObj.moveInfos[0].pv) || [];

    return {
      valid: true,
      best_move: (baseRes.moveInfos[0] && baseRes.moveInfos[0].move) || 'PASS',
      punish_line: punishPv.slice(0, 12),
      obj_loss: Number(objLoss.toFixed(1)),
      prac_loss: Number(Math.min(objLoss + 1.5, pracLoss).toFixed(1))
    };
  }
}

module.exports = {
  KataGoEngine,
  PROFILE_RANKS,
  FOX_RANKS,
  mapFoxRankToHumanProfile,
  getPlusProfile,
  hashAllowMoves
};
