const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const DEFAULT_DB_PATH = path.join(DATA_DIR, 'app.db');

/**
 * Quantize 361 float ownership array [-1.0, 1.0] to 361-byte Int8 Buffer [-100, 100]
 */
function packOwnership(arr) {
  if (!Array.isArray(arr) || arr.length !== 361) return null;
  const buf = Buffer.allocUnsafe(361);
  for (let i = 0; i < 361; i++) {
    const clamped = Math.max(-1, Math.min(1, Number(arr[i]) || 0));
    buf.writeInt8(Math.round(clamped * 100), i);
  }
  return buf;
}

function unpackOwnership(buf) {
  if (!buf || buf.length !== 361) return null;
  const u8 = Buffer.from(buf);
  const out = new Array(361);
  for (let i = 0; i < 361; i++) {
    out[i] = u8.readInt8(i) / 100;
  }
  return out;
}

function initDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      fox_rank TEXT DEFAULT '12k',
      human_profile TEXT DEFAULT 'rank_16k',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      source TEXT DEFAULT 'fox_sgf',
      sgf_path TEXT,
      raw_sgf TEXT,
      result TEXT,
      user_color TEXT,
      black_name TEXT,
      white_name TEXT,
      black_rank TEXT,
      white_rank TEXT,
      komi REAL DEFAULT 7.5,
      handicap INTEGER DEFAULT 0,
      has_time_data INTEGER DEFAULT 0,
      total_moves INTEGER DEFAULT 0,
      played_at TEXT,
      parsed_meta TEXT,
      review_report TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS positions (
      id TEXT PRIMARY KEY,
      game_id TEXT NOT NULL,
      move_no INTEGER NOT NULL,
      board_hash TEXT NOT NULL,
      sgf_moves TEXT NOT NULL,
      played_coord TEXT,
      to_play TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pos_game_move ON positions(game_id, move_no);
    CREATE INDEX IF NOT EXISTS idx_pos_hash ON positions(board_hash);

    CREATE TABLE IF NOT EXISTS analyses (
      id TEXT PRIMARY KEY,
      position_id TEXT NOT NULL,
      board_hash TEXT NOT NULL,
      profile TEXT NOT NULL,
      allow_moves_hash TEXT DEFAULT 'FULL',
      visits INTEGER NOT NULL,
      score_lead REAL NOT NULL,
      win_rate REAL NOT NULL,
      ownership BLOB,
      move_infos TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_analysis_lookup ON analyses(board_hash, profile, allow_moves_hash);

    CREATE TABLE IF NOT EXISTS dragons_cache (
      position_id TEXT NOT NULL,
      dragon_id TEXT NOT NULL,
      color TEXT NOT NULL,
      chains TEXT NOT NULL,
      stones TEXT NOT NULL,
      stones_count INTEGER NOT NULL,
      min_liberties INTEGER NOT NULL,
      ownership REAL NOT NULL,
      status TEXT NOT NULL,
      bbox TEXT NOT NULL,
      PRIMARY KEY(position_id, dragon_id)
    );

    CREATE TABLE IF NOT EXISTS sparring_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      user_color TEXT NOT NULL,
      opponent_profile TEXT NOT NULL,
      coach_mode TEXT DEFAULT 'realtime',
      komi REAL DEFAULT 7.5,
      moves TEXT NOT NULL,
      status TEXT DEFAULT 'playing',
      result TEXT,
      saved_game_id TEXT,
      stats TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sparring_turns (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      move_no INTEGER NOT NULL,
      actor TEXT NOT NULL,
      color TEXT NOT NULL,
      coord TEXT NOT NULL,
      obj_loss REAL DEFAULT 0.0,
      eval_tag TEXT,
      feature_type TEXT,
      commentary TEXT NOT NULL,
      evidence_id TEXT,
      best_move TEXT,
      best_variation TEXT DEFAULT '[]',
      opportunity_alert INTEGER DEFAULT 0,
      render_source TEXT DEFAULT 'deterministic_slot',
      score_lead_black REAL DEFAULT 0.0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sparring_turns_session ON sparring_turns(session_id, move_no);

    CREATE TABLE IF NOT EXISTS evidence (
      id TEXT PRIMARY KEY,
      qa_id TEXT,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qa_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      game_id TEXT,
      root_move INTEGER DEFAULT 0,
      state TEXT NOT NULL,
      verdict TEXT,
      accepted INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qa_turns (
      id TEXT PRIMARY KEY,
      qa_id TEXT NOT NULL,
      turn_no INTEGER NOT NULL,
      question TEXT NOT NULL,
      proposition TEXT NOT NULL,
      tool_calls TEXT NOT NULL,
      evidence_ids TEXT NOT NULL,
      verdict TEXT NOT NULL,
      template_text TEXT NOT NULL,
      rendered_text TEXT NOT NULL,
      variations TEXT DEFAULT '[]',
      latency_ms INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS questions_notebook (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      qa_id TEXT,
      raw_question TEXT NOT NULL,
      proposition TEXT NOT NULL,
      verdict TEXT NOT NULL,
      misconception_tag TEXT NOT NULL,
      recurred_count INTEGER DEFAULT 1,
      last_seen TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS joseki_nodes (
      id TEXT PRIMARY KEY,
      joseki_id TEXT NOT NULL,
      joseki_name TEXT NOT NULL,
      corner_type TEXT NOT NULL,
      parent_id TEXT,
      move TEXT,
      color TEXT,
      seq_moves TEXT NOT NULL,
      intent TEXT NOT NULL,
      eval_score_black REAL DEFAULT 0.0,
      human_prob TEXT DEFAULT '{}',
      tenuki_ok INTEGER DEFAULT 0,
      tenuki_note TEXT DEFAULT '',
      wrong_moves TEXT DEFAULT '[]',
      level TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_joseki_tree ON joseki_nodes(joseki_id, parent_id);

    CREATE TABLE IF NOT EXISTS calibration (
      user_id TEXT NOT NULL,
      profile TEXT NOT NULL,
      avg_log_likelihood REAL NOT NULL,
      samples INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(user_id, profile)
    );

    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      period TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  const now = new Date().toISOString();
  // Safe migration for existing databases missing render_source column
  try {
    db.exec("ALTER TABLE sparring_turns ADD COLUMN render_source TEXT DEFAULT 'deterministic_slot'");
  } catch {
    // Column already exists
  }
  const existingUser = db.prepare('SELECT id FROM users WHERE id = ?').get('user_default');
  if (!existingUser) {
    db.prepare(
      'INSERT INTO users (id, name, fox_rank, human_profile, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run('user_default', 'Player', '12k', 'rank_16k', now);
  }

  seedFixturesIfEmpty(db);
  return db;
}

function seedFixturesIfEmpty(db) {
  const fixturesDir = path.join(DATA_DIR, 'fixtures');
  const josekiCount = db.prepare('SELECT COUNT(*) as c FROM joseki_nodes').get().c;
  const josekiSeedPath = path.join(fixturesDir, 'seed_joseki.json');
  if (josekiCount === 0 && fs.existsSync(josekiSeedPath)) {
    const items = JSON.parse(fs.readFileSync(josekiSeedPath, 'utf8'));
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO joseki_nodes
      (id, joseki_id, joseki_name, corner_type, parent_id, move, color, seq_moves, intent,
       eval_score_black, human_prob, tenuki_ok, tenuki_note, wrong_moves, level)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const n of items) {
      stmt.run(
        n.id, n.joseki_id, n.joseki_name, n.corner_type, n.parent_id || null,
        n.move || null, n.color || null, JSON.stringify(n.seq_moves || []),
        n.intent, n.eval_score_black ?? 0, JSON.stringify(n.human_prob || {}),
        n.tenuki_ok ? 1 : 0, n.tenuki_note || '',
        JSON.stringify(n.wrong_moves || []), n.level || '12k-5k'
      );
    }
  }
}

module.exports = {
  initDatabase,
  seedFixturesIfEmpty,
  packOwnership,
  unpackOwnership,
  DEFAULT_DB_PATH,
  DATA_DIR
};
