const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const { initDatabase, DATA_DIR } = require('./db/schema');
const { KataGoEngine, FOX_RANKS, mapFoxRankToHumanProfile, getPlusProfile } = require('./engine/katago');
const { loadLlmConfig, saveLlmConfig, testLlmConnectivity } = require('./engine/llm');
const { calibrateUserProfile } = require('./engine/calibration');
const { importAndReviewSgf, getGamePositionDetail, generateReviewMoveLlmCommentary, listGames } = require('./modules/review');
const {
  PROFILE_LABELS,
  startSparringSession,
  playSparringMove,
  getSparringHint,
  undoSparringTurn,
  finishSparringSession,
  saveSparringToReview,
  getSparringSessionState,
  getSparringBoardAtMove,
  subscribeCoachUpdates
} = require('./modules/sparring');
const {
  listJoseki,
  getJosekiTree,
  verifyJosekiRecall,
  demonstrateJosekiPunish,
  analyzeStudyPosition
} = require('./modules/joseki');
const { generateWeeklyReport } = require('./modules/report');
const { askQuestionTurn } = require('./modules/qa/session');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function createAppServer(options = {}) {
  const db = options.db || initDatabase(options.dbPath);
  const engine = options.engine || new KataGoEngine(db, options.engineOptions || {});
  const publicDir = path.join(__dirname, 'public');

  let runtimeLlmConfig = options.llmConfig || loadLlmConfig();

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(body);
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > 5 * 1024 * 1024) {
          reject(new Error('Request payload too large (>5MB)'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) return resolve({});
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(JSON.parse(text));
        } catch {
          reject(new Error('Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  function resolveCustomSetupFromSparring(sparringId, atMoveNo = null) {
    if (!sparringId) return null;
    const s = db.prepare('SELECT * FROM sparring_sessions WHERE id = ?').get(sparringId);
    if (!s) return null;
    const allMoves = JSON.parse(s.moves || '[]');
    const useMoves =
      typeof atMoveNo === 'number' && Number.isFinite(atMoveNo) && atMoveNo >= 0
        ? allMoves.slice(0, Math.min(allMoves.length, atMoveNo))
        : allMoves;
    const playedCoord =
      typeof atMoveNo === 'number' && Number.isFinite(atMoveNo) && atMoveNo >= 0 && atMoveNo < allMoves.length
        ? allMoves[atMoveNo].m
        : null;
    return {
      moves: useMoves,
      komi: s.komi || 7.5,
      userColor: s.user_color,
      playedCoord
    };
  }

  function isAllowedOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // Allow direct same-machine CLI / server-side requests without Origin header
    try {
      const u = new URL(origin);
      const isLocalHost = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
      if (!isLocalHost || u.protocol !== 'http:') return false;
      const addr = server.address();
      if (addr && typeof addr === 'object' && addr.port) {
        return Number(u.port || 80) === addr.port;
      }
      return true;
    } catch {
      return false;
    }
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = req.method.toUpperCase();

    // Localhost-only Origin whitelist guard against cross-site browser CSRF
    if (pathname.startsWith('/api/') && !isAllowedOrigin(req)) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden: cross-origin API request blocked' });
    }

    try {
      // ==================== SYSTEM STATUS & CONFIG ====================
      if (pathname === '/api/status' && method === 'GET') {
        let user = db.prepare('SELECT * FROM users WHERE id = ?').get('user_default');
        // Self-heal legacy rows where fox_rank was changed before automatic human_profile mapping existed
        if (user && user.fox_rank && user.fox_rank !== '12k' && user.human_profile === 'rank_16k') {
          const calCnt = db.prepare('SELECT COUNT(*) as c FROM calibration WHERE user_id = ?').get('user_default').c;
          if (calCnt === 0) {
            const mapped = mapFoxRankToHumanProfile(user.fox_rank);
            if (mapped !== user.human_profile) {
              db.prepare('UPDATE users SET human_profile = ? WHERE id = ?').run(mapped, 'user_default');
              user = { ...user, human_profile: mapped };
            }
          }
        }
        const gamesCnt = db.prepare('SELECT COUNT(*) as c FROM games').get().c;
        const sparringCnt = db.prepare('SELECT COUNT(*) as c FROM sparring_sessions').get().c;
        const josekiCnt = db.prepare('SELECT COUNT(DISTINCT joseki_id) as c FROM joseki_nodes').get().c;

        return sendJson(res, 200, {
          ok: true,
          user: {
            ...user,
            plus2_profile: getPlusProfile(user.human_profile, 2),
            plus4_profile: getPlusProfile(user.human_profile, 4)
          },
          profiles_catalog: PROFILE_LABELS,
          engine: engine.getStatus(),
          llm: {
            configured: Boolean(runtimeLlmConfig.apiKey),
            base_url: runtimeLlmConfig.baseUrl,
            fast_model: runtimeLlmConfig.fastModel,
            render_model: runtimeLlmConfig.renderModel,
            sparring_llm_mode: runtimeLlmConfig.sparringLlmMode || 'key_moves'
          },
          counts: {
            games: gamesCnt,
            sparring_sessions: sparringCnt,
            joseki: josekiCnt
          }
        });
      }

      if (pathname === '/api/config' && method === 'POST') {
        const body = await readJsonBody(req);
        if (body.name !== undefined || body.fox_rank !== undefined) {
          const cur = db.prepare('SELECT * FROM users WHERE id = ?').get('user_default');
          const nextName = body.name !== undefined && String(body.name).trim()
            ? String(body.name).trim()
            : cur.name;
          let nextRank = cur.fox_rank;
          let nextProfile = cur.human_profile;

          if (body.fox_rank !== undefined) {
            const candidateRank = String(body.fox_rank).trim().toLowerCase();
            if (!FOX_RANKS.includes(candidateRank)) {
              return sendJson(res, 400, {
                ok: false,
                error: `无效的野狐段位 "${body.fox_rank}"，请在 18k 到 9d 之间选择`
              });
            }
            nextRank = candidateRank;
            // Always synchronize humanSL baseline profile with the saved Fox rank
            nextProfile = mapFoxRankToHumanProfile(nextRank);
          }

          db.prepare('UPDATE users SET name = ?, fox_rank = ?, human_profile = ? WHERE id = ?').run(
            nextName,
            nextRank,
            nextProfile,
            'user_default'
          );
        }
        if (body.llm) {
          runtimeLlmConfig = saveLlmConfig(body.llm);
        }
        const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get('user_default');
        return sendJson(res, 200, {
          ok: true,
          llm_configured: Boolean(runtimeLlmConfig.apiKey),
          user: {
            ...updatedUser,
            plus2_profile: getPlusProfile(updatedUser.human_profile, 2),
            plus4_profile: getPlusProfile(updatedUser.human_profile, 4)
          }
        });
      }

      if (pathname === '/api/config/test-llm' && method === 'POST') {
        const body = await readJsonBody(req);
        const testCfg = {
          ...runtimeLlmConfig,
          ...(body.llm || {}),
          apiKey: (body.llm && body.llm.apiKey) ? String(body.llm.apiKey).trim() : runtimeLlmConfig.apiKey
        };
        const result = await testLlmConnectivity(testCfg);
        return sendJson(res, 200, { ok: true, result });
      }

      // ==================== LIVE KATAGO SPARRING & REAL-TIME COACH ====================
      if (pathname === '/api/sparring/start' && method === 'POST') {
        const body = await readJsonBody(req);
        const state = await startSparringSession(db, engine, {
          userId: 'user_default',
          userColor: body.user_color || 'B',
          opponentProfile: body.opponent_profile || 'human_plus2',
          coachMode: body.coach_mode || 'realtime',
          trainingMode: body.training_mode || 'full',
          komi: body.komi ?? 7.5
        });
        return sendJson(res, 200, { ok: true, session: state });
      }

      const sparBoardMatch = /^\/api\/sparring\/([^/]+)\/board$/.exec(pathname);
      if (sparBoardMatch && method === 'GET') {
        const moveNo = parseInt(parsedUrl.searchParams.get('move') || '0', 10);
        const snap = getSparringBoardAtMove(db, decodeURIComponent(sparBoardMatch[1]), moveNo);
        return sendJson(res, 200, { ok: true, board: snap });
      }

      const sparGetMatch = /^\/api\/sparring\/([^/]+)$/.exec(pathname);
      if (sparGetMatch && method === 'GET') {
        const state = await getSparringSessionState(db, engine, decodeURIComponent(sparGetMatch[1]));
        return sendJson(res, 200, { ok: true, session: state });
      }

      const sparCoachStreamMatch = /^\/api\/sparring\/([^/]+)\/coach-stream$/.exec(pathname);
      if (sparCoachStreamMatch && method === 'GET') {
        const sessionId = decodeURIComponent(sparCoachStreamMatch[1]);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(': connected\n\n');
        const unsub = subscribeCoachUpdates(sessionId, (payload) => {
          if (!res.writableEnded) {
            res.write(`event: coach_update\ndata: ${JSON.stringify(payload)}\n\n`);
          }
        });
        const hb = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n');
        }, 20000);
        req.on('close', () => {
          clearInterval(hb);
          unsub();
        });
        return;
      }

      const sparMoveMatch = /^\/api\/sparring\/([^/]+)\/move$/.exec(pathname);
      if (sparMoveMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const state = await playSparringMove(db, engine, {
          sessionId: decodeURIComponent(sparMoveMatch[1]),
          coord: body.coord,
          coachEnabled: body.coach_enabled !== false,
          asyncCoach: body.async_coach === true,
          llmConfig: runtimeLlmConfig.apiKey ? runtimeLlmConfig : null
        });
        return sendJson(res, 200, { ok: true, session: state });
      }

      const sparStreamMatch = /^\/api\/sparring\/([^/]+)\/move\/stream$/.exec(pathname);
      if (sparStreamMatch && method === 'POST') {
        const sessionId = decodeURIComponent(sparStreamMatch[1]);
        const body = await readJsonBody(req);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        const sendEvent = (event, data) => {
          if (!res.writableEnded) {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          }
        };

        try {
          const state = await playSparringMove(db, engine, {
            sessionId,
            coord: body.coord,
            coachEnabled: body.coach_enabled !== false,
            asyncCoach: body.async_coach !== false,
            llmConfig: runtimeLlmConfig.apiKey ? runtimeLlmConfig : null,
            onProgress: (prog) => sendEvent('stage', prog)
          });
          sendEvent('result', { ok: true, session: state });
        } catch (err) {
          sendEvent('error_msg', { ok: false, error: err.message, code: err.code || 'MOVE_ERROR' });
        }
        res.end();
        return;
      }

      const sparHintMatch = /^\/api\/sparring\/([^/]+)\/hint$/.exec(pathname);
      if (sparHintMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const hint = await getSparringHint(db, engine, {
          sessionId: decodeURIComponent(sparHintMatch[1]),
          level: body.level || 1
        });
        return sendJson(res, 200, { ok: true, hint });
      }

      const sparUndoMatch = /^\/api\/sparring\/([^/]+)\/undo$/.exec(pathname);
      if (sparUndoMatch && method === 'POST') {
        const state = await undoSparringTurn(db, engine, decodeURIComponent(sparUndoMatch[1]));
        return sendJson(res, 200, { ok: true, session: state });
      }

      const sparFinishMatch = /^\/api\/sparring\/([^/]+)\/finish$/.exec(pathname);
      if (sparFinishMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const state = await finishSparringSession(db, engine, {
          sessionId: decodeURIComponent(sparFinishMatch[1]),
          action: body.action || 'score'
        });
        return sendJson(res, 200, { ok: true, session: state });
      }

      const sparSaveMatch = /^\/api\/sparring\/([^/]+)\/save-review$/.exec(pathname);
      if (sparSaveMatch && method === 'POST') {
        const report = await saveSparringToReview(db, engine, decodeURIComponent(sparSaveMatch[1]));
        return sendJson(res, 200, { ok: true, report });
      }

      // ==================== FOX SGF GAMES & REVIEW ====================
      if (pathname === '/api/games' && method === 'GET') {
        const limit = parseInt(parsedUrl.searchParams.get('limit') || '20', 10);
        return sendJson(res, 200, { ok: true, games: listGames(db, 'user_default', limit) });
      }

      if (pathname === '/api/review/import' && method === 'POST') {
        const body = await readJsonBody(req);
        let rawInput = body.sgf || '';
        if (body.sgf_base64) {
          rawInput = Buffer.from(body.sgf_base64, 'base64');
        }
        if (!rawInput || (Buffer.isBuffer(rawInput) && rawInput.length === 0)) {
          return sendJson(res, 400, { ok: false, error: '请提供有效的 SGF 棋谱内容' });
        }
        const report = await importAndReviewSgf(db, engine, {
          rawSgf: rawInput,
          userId: 'user_default',
          userColorOverride: body.user_color || null,
          maxPoints: body.max_points || 5,
          depth: body.depth || 'fast'
        });
        return sendJson(res, 200, { ok: true, report });
      }

      if (pathname === '/api/review/demo' && method === 'POST') {
        const demoPath = path.join(DATA_DIR, 'fixtures', 'fox_sample_12k.sgf');
        const rawBuf = fs.readFileSync(demoPath);
        const report = await importAndReviewSgf(db, engine, {
          rawSgf: rawBuf,
          userId: 'user_default',
          maxPoints: 5,
          depth: 'fast'
        });
        return sendJson(res, 200, { ok: true, report });
      }

      const gameDetailMatch = /^\/api\/games\/([^/]+)$/.exec(pathname);
      if (gameDetailMatch && method === 'GET') {
        const gameId = decodeURIComponent(gameDetailMatch[1]);
        const row = db.prepare('SELECT review_report FROM games WHERE id = ?').get(gameId);
        if (!row) return sendJson(res, 404, { ok: false, error: '对局不存在' });
        return sendJson(res, 200, { ok: true, report: JSON.parse(row.review_report) });
      }

      const gamePosMatch = /^\/api\/games\/([^/]+)\/position$/.exec(pathname);
      if (gamePosMatch && method === 'GET') {
        const gameId = decodeURIComponent(gamePosMatch[1]);
        const moveNo = parseInt(parsedUrl.searchParams.get('move') || '0', 10);
        const detail = await getGamePositionDetail(db, engine, gameId, moveNo);
        return sendJson(res, 200, { ok: true, position: detail });
      }

      const gameMoveCommentMatch = /^\/api\/games\/([^/]+)\/move-commentary$/.exec(pathname);
      if (gameMoveCommentMatch && method === 'POST') {
        const gameId = decodeURIComponent(gameMoveCommentMatch[1]);
        const body = await readJsonBody(req);
        const moveNo = parseInt(body.move_no ?? '0', 10);
        const commentary = await generateReviewMoveLlmCommentary(
          db,
          engine,
          gameId,
          moveNo,
          runtimeLlmConfig.apiKey ? runtimeLlmConfig : null
        );
        return sendJson(res, 200, { ok: true, move_commentary: commentary });
      }

      // ==================== SOCRATIC Q&A (REST + SSE, supports both Review & Live Sparring) ====================
      if (pathname === '/api/qa/ask' && method === 'POST') {
        const body = await readJsonBody(req);
        const customSetup =
          body.custom_setup ||
          resolveCustomSetupFromSparring(body.sparring_id, body.sparring_move_no);
        const result = await askQuestionTurn(db, engine, {
          userId: 'user_default',
          qaId: body.qa_id || null,
          gameId: body.game_id || null,
          moveNo: body.move_no ?? 0,
          customSetup,
          question: body.question,
          anchors: body.anchors || [],
          targetNodeId: body.target_node_id || null,
          llmConfig: runtimeLlmConfig.apiKey ? runtimeLlmConfig : null
        });
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (pathname === '/api/qa/stream' && method === 'POST') {
        const body = await readJsonBody(req);
        const customSetup =
          body.custom_setup ||
          resolveCustomSetupFromSparring(body.sparring_id, body.sparring_move_no);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });

        const sendEvent = (event, data) => {
          if (!res.writableEnded) {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          }
        };

        sendEvent('stage', { stage: 'proposing', label: '归约命题与核查空间锚点...' });

        let waitingDeep = false;
        const result = await askQuestionTurn(db, engine, {
          userId: 'user_default',
          qaId: body.qa_id || null,
          gameId: body.game_id || null,
          moveNo: body.move_no ?? 0,
          customSetup,
          question: body.question,
          anchors: body.anchors || [],
          targetNodeId: body.target_node_id || null,
          llmConfig: runtimeLlmConfig.apiKey ? runtimeLlmConfig : null,
          onDeepRecheck: (deepInfo) => {
            sendEvent('deep_recheck', deepInfo);
            if (!res.writableEnded) res.end();
          }
        });

        if (result.needs_anchor) {
          sendEvent('result', result);
          res.end();
          return;
        }

        if (result.ok && result.answer) {
          waitingDeep = result.proposition && result.proposition.claim_type !== 'out_of_scope';
          sendEvent('stage', { stage: 'rendering', verdict: result.verdict });
          const chunks = result.answer.match(/.{1,12}/g) || [result.answer];
          for (const ch of chunks) {
            sendEvent('token', { text: ch });
          }
        }
        sendEvent('result', result);

        if (!waitingDeep) {
          res.end();
        } else {
          setTimeout(() => {
            if (!res.writableEnded) res.end();
          }, 2500);
        }
        return;
      }

      // ==================== JOSEKI LAB & FREE OPENING STUDY ====================
      if (pathname === '/api/joseki/study-analyze' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await analyzeStudyPosition(db, engine, {
          moves: Array.isArray(body.moves) ? body.moves : [],
          komi: body.komi ?? 7.5,
          useLlm: body.use_llm === true,
          llmConfig: runtimeLlmConfig.apiKey ? runtimeLlmConfig : null
        });
        return sendJson(res, 200, { ok: true, study: result });
      }

      if (pathname === '/api/joseki' && method === 'GET') {
        const query = parsedUrl.searchParams.get('query') || '';
        const level = parsedUrl.searchParams.get('level') || '';
        return sendJson(res, 200, { ok: true, items: listJoseki(db, { query, level }) });
      }

      const josekiTreeMatch = /^\/api\/joseki\/([^/]+)\/tree$/.exec(pathname);
      if (josekiTreeMatch && method === 'GET') {
        const tree = getJosekiTree(db, decodeURIComponent(josekiTreeMatch[1]));
        if (!tree) return sendJson(res, 404, { ok: false, error: '定式不存在' });
        return sendJson(res, 200, { ok: true, tree });
      }

      const josekiRecallMatch = /^\/api\/joseki\/([^/]+)\/recall$/.exec(pathname);
      if (josekiRecallMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const resRecall = verifyJosekiRecall(
          db,
          decodeURIComponent(josekiRecallMatch[1]),
          body.moves || []
        );
        return sendJson(res, 200, { ok: true, result: resRecall });
      }

      const josekiPunishMatch = /^\/api\/joseki\/([^/]+)\/punish$/.exec(pathname);
      if (josekiPunishMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const resPunish = await demonstrateJosekiPunish(db, engine, {
          josekiId: decodeURIComponent(josekiPunishMatch[1]),
          nodeId: body.node_id,
          wrongMove: body.move
        });
        return sendJson(res, 200, { ok: true, result: resPunish });
      }

      // ==================== CALIBRATION & WEEKLY REPORT ====================
      if (pathname === '/api/calibration/run' && method === 'POST') {
        const cal = await calibrateUserProfile(db, engine, 'user_default', 10);
        return sendJson(res, 200, { ok: true, calibration: cal });
      }

      if (pathname === '/api/report/weekly' && method === 'GET') {
        const rep = generateWeeklyReport(db, 'user_default');
        return sendJson(res, 200, { ok: true, report: rep });
      }

      // ==================== STATIC ASSETS ====================
      const filePath = pathname === '/' ? path.join(publicDir, 'index.html') : path.join(publicDir, pathname);
      const resolvedPath = path.resolve(filePath);
      if (!resolvedPath.startsWith(path.resolve(publicDir))) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      }

      if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
        const ext = path.extname(resolvedPath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(resolvedPath).pipe(res);
        return;
      }

      return sendJson(res, 404, { ok: false, error: `Not Found: ${pathname}` });
    } catch (err) {
      const status = err.code === 'HANDICAP_UNSUPPORTED' || err.code === 'ILLEGAL_MOVE' ? 400 : 500;
      return sendJson(res, status, {
        ok: false,
        code: err.code || 'INTERNAL_ERROR',
        error: err.message || '服务器内部错误'
      });
    }
  });

  return { server, db, engine };
}

if (require.main === module) {
  const { exec } = require('node:child_process');
  const port = parseInt(process.env.PORT || '8787', 10);
  const host = process.env.HOST || '127.0.0.1';
  const url = `http://${host}:${port}`;
  const { server, engine } = createAppServer();

  function openBrowser() {
    if (process.env.AUTO_OPEN_BROWSER !== '1') return;
    if (process.platform === 'win32') {
      exec(`start "" "${url}"`);
    } else if (process.platform === 'darwin') {
      exec(`open "${url}"`);
    } else {
      exec(`xdg-open "${url}"`);
    }
  }

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.log(`[Go Tutor Agent] 端口 ${port} 已被占用（服务可能已在另一个窗口运行）。`);
      console.log(`[Go Tutor Agent] 请直接访问: ${url} （或关闭旧窗口后重试）`);
      openBrowser();
      engine.shutdown();
      return;
    }
    console.error('[Go Tutor Agent] 服务启动失败:', err);
    engine.shutdown();
    process.exit(1);
  });

  server.listen(port, host, () => {
    const st = engine.getStatus();
    console.log(`[Go Tutor Agent v1.2] Listening on ${url}`);
    console.log(`[Engine Mode] ${st.mode} (humanSL: ${st.has_human_model})`);
    openBrowser();
  });

  process.on('SIGINT', () => {
    engine.shutdown();
    process.exit(0);
  });
}

module.exports = { createAppServer };
