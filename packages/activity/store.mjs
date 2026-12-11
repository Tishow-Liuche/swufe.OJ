import { DatabaseSync } from 'node:sqlite';

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS pool (
      id TEXT PRIMARY KEY, problem TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS waves (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      phase TEXT NOT NULL, problems TEXT NOT NULL, started_at INTEGER, ended_at INTEGER,
      winner TEXT, frozen TEXT
    );
    CREATE TABLE IF NOT EXISTS submissions (
      wave_id TEXT NOT NULL REFERENCES waves(id), team TEXT NOT NULL, request_id TEXT NOT NULL,
      problem_id TEXT NOT NULL, user_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      oj_id TEXT UNIQUE, status TEXT NOT NULL, created_at INTEGER NOT NULL, judged_at INTEGER,
      checked_at INTEGER NOT NULL DEFAULT 0, cases TEXT NOT NULL DEFAULT '[]', reason TEXT,
      diagnostic TEXT, PRIMARY KEY (wave_id, team, request_id)
    );
    CREATE INDEX IF NOT EXISTS submission_poll ON submissions(judged_at, team, checked_at) WHERE oj_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS accounts (
      team TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, username TEXT NOT NULL,
      generation TEXT NOT NULL, refresh TEXT NOT NULL, attempt TEXT, expired INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, role TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      role TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS access_link_seed (
      id INTEGER PRIMARY KEY CHECK (id = 1), nonce TEXT NOT NULL
    );
    INSERT OR IGNORE INTO access_link_seed VALUES (1, lower(hex(randomblob(32))));
    UPDATE submissions SET status = 'UNKNOWN', reason = 'OJ 未确认这次提交，请检查后重新提交。'
      WHERE status = 'SENDING';
  `);
  return db;
}

export function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function currentWave(db) {
  const row = db.prepare('SELECT * FROM waves ORDER BY sequence DESC LIMIT 1').get();
  return row ? { ...row, problems: JSON.parse(row.problems), frozen: row.frozen ? JSON.parse(row.frozen) : null } : null;
}

export function getSubmissions(db, waveId) {
  return db.prepare('SELECT * FROM submissions WHERE wave_id = ? ORDER BY created_at DESC, rowid DESC').all(waveId).map((row) => ({
    team: row.team, problemId: row.problem_id, requestId: row.request_id, ojId: row.oj_id,
    status: row.status, createdAt: row.created_at, judgedAt: row.judged_at, cases: JSON.parse(row.cases),
    reason: row.reason, diagnostic: row.diagnostic, checkedAt: row.checked_at,
  }));
}
