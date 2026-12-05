// DB layer priority:
//   1. DATABASE_URL (PostgreSQL) — production option
//   2. TURSO_URL + TURSO_AUTH_TOKEN (Turso/libsql, SQLite cloud) — Vercel option
//   3. Local SQLite file (data.sqlite) — dev fallback
const usePg = !!process.env.DATABASE_URL;
const useTurso = !usePg && !!process.env.TURSO_URL;

let pool = null, sqlite = null, turso = null;

if (usePg) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('neon.tech') ? { rejectUnauthorized: false } : undefined,
  });
} else if (useTurso) {
  const { createClient } = require('@libsql/client');
  turso = createClient({
    url: process.env.TURSO_URL,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });
} else {
  const Database = require('better-sqlite3');
  sqlite = new Database(require('path').join(__dirname, 'data.sqlite'));
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
}

// Convert pg-style $1,$2,... placeholders to sqlite ? and reorder params
function toSqlite(text, params) {
  const newParams = [];
  const sql = text.replace(/\$(\d+)/g, (_, n) => {
    newParams.push(params[Number(n) - 1]);
    return '?';
  });
  return { sql, newParams };
}

// Raw query without init gate — used by init() itself
async function rawQuery(text, params = []) {
  if (usePg) {
    const { rows } = await pool.query(text, params);
    return rows;
  }
  const { sql, newParams } = toSqlite(text, params);
  if (useTurso) {
    const rs = await turso.execute({ sql, args: newParams });
    return rs.rows;
  }
  const stmt = sqlite.prepare(sql);
  if (stmt.reader) return stmt.all(...newParams);
  stmt.run(...newParams);
  return [];
}

let readyPromise = null;
async function query(text, params = []) {
  if (!readyPromise) readyPromise = init();
  await readyPromise;
  return rawQuery(text, params);
}

const PG_SCHEMA = `
  CREATE TABLE IF NOT EXISTS teachers (
    id SERIAL PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    pass_hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS students (
    id SERIAL PRIMARY KEY,
    uni_number TEXT UNIQUE NOT NULL,
    full_name TEXT NOT NULL,
    class_num INTEGER
  );
  CREATE TABLE IF NOT EXISTS attendance (
    id SERIAL PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    date DATE NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('present','absent')),
    note TEXT DEFAULT '',
    UNIQUE(student_id, date)
  );
  CREATE TABLE IF NOT EXISTS assessments (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('quiz','final')),
    max_grade NUMERIC(6,2) NOT NULL DEFAULT 100,
    date DATE
  );
  CREATE TABLE IF NOT EXISTS evaluations (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    max_grade NUMERIC(6,2) NOT NULL DEFAULT 10,
    threshold NUMERIC(6,2) NOT NULL DEFAULT 6,
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS eval_grades (
    id SERIAL PRIMARY KEY,
    evaluation_id INTEGER NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    grade NUMERIC(6,2),
    comment TEXT DEFAULT '',
    UNIQUE(evaluation_id, student_id)
  );
  CREATE TABLE IF NOT EXISTS student_evals (
    id SERIAL PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    grade NUMERIC(6,2),
    comment TEXT DEFAULT '',
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS student_notes (
    id SERIAL PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS student_requests (
    id SERIAL PRIMARY KEY,
    full_name TEXT NOT NULL,
    uni_number TEXT NOT NULL,
    class_num INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    token TEXT,
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS grades (
    id SERIAL PRIMARY KEY,
    assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    grade NUMERIC(6,2),
    comment TEXT DEFAULT '',
    submitted INTEGER NOT NULL DEFAULT 1,
    UNIQUE(assessment_id, student_id)
  );
  CREATE TABLE IF NOT EXISTS comments (
    id SERIAL PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    ref_id INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
  );
`;

const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS teachers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    pass_hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uni_number TEXT UNIQUE NOT NULL,
    full_name TEXT NOT NULL,
    class_num INTEGER
  );
  CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('present','absent')),
    note TEXT DEFAULT '',
    UNIQUE(student_id, date)
  );
  CREATE TABLE IF NOT EXISTS assessments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('quiz','final')),
    max_grade REAL NOT NULL DEFAULT 100,
    date TEXT
  );
  CREATE TABLE IF NOT EXISTS evaluations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    max_grade REAL NOT NULL DEFAULT 10,
    threshold REAL NOT NULL DEFAULT 6,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS eval_grades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    evaluation_id INTEGER NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    grade REAL,
    comment TEXT DEFAULT '',
    UNIQUE(evaluation_id, student_id)
  );
  CREATE TABLE IF NOT EXISTS student_evals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    grade REAL,
    comment TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS student_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS student_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    uni_number TEXT NOT NULL,
    class_num INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    token TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS grades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    grade REAL,
    comment TEXT DEFAULT '',
    submitted INTEGER NOT NULL DEFAULT 1,
    UNIQUE(assessment_id, student_id)
  );
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    ref_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
`;

async function runSqliteSchema() {
  const statements = SQLITE_SCHEMA.split(';').map(s => s.trim()).filter(Boolean);
  if (useTurso) {
    for (const s of statements) await turso.execute(s);
    return;
  }
  sqlite.exec(SQLITE_SCHEMA);
}

async function tableColumns(table) {
  if (usePg) return [];
  const { sql, newParams } = toSqlite('PRAGMA table_info(' + table + ')', []);
  if (useTurso) {
    const rs = await turso.execute({ sql, args: newParams });
    return rs.rows.map(c => c.name);
  }
  return sqlite.prepare(sql).all(...newParams).map(c => c.name);
}

async function init() {
  if (usePg) {
    await pool.query(PG_SCHEMA);
    await pool.query('ALTER TABLE evaluations ADD COLUMN IF NOT EXISTS max_grade NUMERIC(6,2) NOT NULL DEFAULT 10');
    await pool.query(`ALTER TABLE student_notes ADD COLUMN IF NOT EXISTS teacher_reply TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE student_notes ADD COLUMN IF NOT EXISTS is_read INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS class_num INTEGER`);
    await pool.query(`ALTER TABLE grades ADD COLUMN IF NOT EXISTS submitted INTEGER NOT NULL DEFAULT 1`);
    await pool.query(`ALTER TABLE student_requests ADD COLUMN IF NOT EXISTS token TEXT`);
  } else {
    await runSqliteSchema();
    const ecols = await tableColumns('evaluations');
    if (!ecols.includes('max_grade')) {
      await rawQuery('ALTER TABLE evaluations ADD COLUMN max_grade REAL NOT NULL DEFAULT 10');
    }
    const ncols = await tableColumns('student_notes');
    if (!ncols.includes('teacher_reply')) {
      await rawQuery("ALTER TABLE student_notes ADD COLUMN teacher_reply TEXT DEFAULT ''");
    }
    if (!ncols.includes('is_read')) {
      await rawQuery('ALTER TABLE student_notes ADD COLUMN is_read INTEGER DEFAULT 0');
    }
    const scols = await tableColumns('students');
    if (!scols.includes('class_num')) {
      await rawQuery('ALTER TABLE students ADD COLUMN class_num INTEGER');
    }
    const gcols = await tableColumns('grades');
    if (!gcols.includes('submitted')) {
      await rawQuery('ALTER TABLE grades ADD COLUMN submitted INTEGER NOT NULL DEFAULT 1');
    }
    const rcols = await tableColumns('student_requests');
    if (!rcols.includes('token')) {
      await rawQuery('ALTER TABLE student_requests ADD COLUMN token TEXT');
    }
  }

  // Seed teacher account from env (default admin/admin123 — change it!)
  const username = process.env.TEACHER_USERNAME || 'admin';
  const password = process.env.TEACHER_PASSWORD || 'admin123';
  const rows = await rawQuery('SELECT COUNT(*) AS c FROM teachers');
  if (Number(rows[0].c) === 0) {
    const hash = require('./auth').hashPassword(password);
    await rawQuery('INSERT INTO teachers (username, pass_hash) VALUES ($1, $2)', [username, hash]);
    console.log(`Teacher account created: ${username}`);
  }

  // Seed eval settings
  for (const [k, v] of [['eval_threshold', '6'], ['eval_max', '10']]) {
    await rawQuery(
      'INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING', [k, v]);
  }
}

module.exports = { query, rawQuery, init, usePg, useTurso };
