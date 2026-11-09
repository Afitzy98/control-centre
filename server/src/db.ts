import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(config.dataDir, 'control-centre.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    path        TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    profile     TEXT NOT NULL DEFAULT 'auto',
    model       TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    chat_id      TEXT,
    session_id   TEXT,
    resumed_from TEXT,
    prompt       TEXT NOT NULL,
    profile      TEXT NOT NULL,
    model        TEXT,
    status       TEXT NOT NULL,
    result       TEXT,
    error        TEXT,
    cost_usd     REAL,
    duration_ms  INTEGER,
    num_turns    INTEGER,
    created_at   INTEGER NOT NULL,
    finished_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS runs_project ON runs(project_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS runs_session ON runs(session_id);

  CREATE TABLE IF NOT EXISTS events (
    run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    type       TEXT NOT NULL,
    data       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
  );

  CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// A chat is a first run and its follow-ups; chat_id is the first run's id. Databases from
// before chats get the column here, with follow-ups joined to the run whose session they resumed.
const runColumns = db.prepare('PRAGMA table_info(runs)').all() as { name: string }[];
if (!runColumns.some((c) => c.name === 'chat_id')) {
  db.exec('ALTER TABLE runs ADD COLUMN chat_id TEXT');
  const rows = db.prepare('SELECT id, session_id, resumed_from FROM runs ORDER BY created_at').all() as {
    id: string;
    session_id: string | null;
    resumed_from: string | null;
  }[];
  const chatOfSession = new Map<string, string>();
  const setChat = db.prepare('UPDATE runs SET chat_id = ? WHERE id = ?');
  for (const row of rows) {
    const chatId = (row.resumed_from && chatOfSession.get(row.resumed_from)) || row.id;
    setChat.run(chatId, row.id);
    if (row.session_id) chatOfSession.set(row.session_id, chatId);
  }
}
db.exec('CREATE INDEX IF NOT EXISTS runs_chat ON runs(chat_id, created_at)');

// Later columns. projects.icon is a path to a logo: NULL until one is looked for, '' for none.
if (!runColumns.some((c) => c.name === 'effort')) db.exec('ALTER TABLE runs ADD COLUMN effort TEXT');
if (!runColumns.some((c) => c.name === 'fast')) db.exec('ALTER TABLE runs ADD COLUMN fast INTEGER NOT NULL DEFAULT 0');
if (!runColumns.some((c) => c.name === 'replied_at')) db.exec('ALTER TABLE runs ADD COLUMN replied_at INTEGER');
const projectColumns = db.prepare('PRAGMA table_info(projects)').all() as { name: string }[];
if (!projectColumns.some((c) => c.name === 'icon')) db.exec('ALTER TABLE projects ADD COLUMN icon TEXT');
// The Claude Code login its runs use (accounts.ts): '' for the Mac's own.
if (!projectColumns.some((c) => c.name === 'account')) db.exec(`ALTER TABLE projects ADD COLUMN account TEXT NOT NULL DEFAULT ''`);

// When you last opened each chat: a run that finishes after that is unread. A database from
// before this starts with everything read.
const hadSeen = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_seen'`).get();
db.exec('CREATE TABLE IF NOT EXISTS chat_seen (chat_id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL)');
if (!hadSeen) db.prepare('INSERT OR IGNORE INTO chat_seen SELECT DISTINCT chat_id, ? FROM runs').run(Date.now());

// A name you gave a chat; without one it's called by its first message.
db.exec('CREATE TABLE IF NOT EXISTS chat_titles (chat_id TEXT PRIMARY KEY, title TEXT NOT NULL)');

// Runs that were live when the service last stopped can't be picked up again.
db.prepare(
  `UPDATE runs SET status = 'interrupted', finished_at = ? WHERE status IN ('running', 'waiting')`,
).run(Date.now());
