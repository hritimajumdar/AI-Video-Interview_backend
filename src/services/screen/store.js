'use strict';

const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '../../../data');
mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(
  process.env.SCREEN_DB_PATH ||
    (process.env.NODE_TEST_CONTEXT ? ':memory:' : path.join(dir, 'screen.sqlite')),
);
db.exec(`
 CREATE TABLE IF NOT EXISTS captures (
   session TEXT, share TEXT, seq INTEGER, captured INTEGER, observation TEXT, summary TEXT,
   PRIMARY KEY (session, share, seq)
 );
 CREATE INDEX IF NOT EXISTS timeline ON captures(session,captured);
 CREATE TABLE IF NOT EXISTS questions (
   id TEXT PRIMARY KEY, session TEXT, share TEXT, created INTEGER, question TEXT,
   status TEXT DEFAULT 'ready', turn TEXT, UNIQUE(session,question), UNIQUE(session,turn)
 );
 UPDATE questions SET status='expired' WHERE status='ready';
`);

function recent(id) {
  db.prepare(
    "UPDATE questions SET status='expired' WHERE session=? AND status='ready' AND created<?",
  ).run(id, Date.now() - 90000);
  const events = db
    .prepare(
      'SELECT captured,seq,observation,summary FROM captures WHERE session=? ORDER BY captured DESC,rowid DESC LIMIT 8',
    )
    .all(id);
  const questions = db
    .prepare('SELECT id,question,status FROM questions WHERE session=? ORDER BY rowid DESC LIMIT 20')
    .all(id);
  const analyzed = db.prepare('SELECT COUNT(*) AS total FROM captures WHERE session=?').get(id).total;
  return { events, questions, analyzed };
}

function expire(id) {
  db.prepare("UPDATE questions SET status='expired' WHERE session=? AND status='ready'").run(id);
}

function save(id, share, seq, captured, result, questions) {
  db.prepare('INSERT INTO captures VALUES (?,?,?,?,?,?)').run(
    id,
    share,
    seq,
    captured,
    result.observation,
    result.summary,
  );
  if (result.question && !questions.some((q) => q.toLowerCase() === result.question.toLowerCase())) {
    const inserted = db.prepare(
      'INSERT OR IGNORE INTO questions(id,session,share,created,question) VALUES (?,?,?,?,?)',
    ).run(randomUUID(), id, share, captured, result.question);
    return inserted.changes > 0;
  }
  return false;
}

function confirmSpoken(id, spoken) {
  if (spoken) {
    db.prepare(
      "UPDATE questions SET status='asked' WHERE session=? AND id=? AND status='delivered'",
    ).run(id, spoken);
  }
}

function nextQuestion(id, share, turn) {
  const cutoff = Date.now() - 90000;
  const previous = db.prepare('SELECT * FROM questions WHERE session=? AND turn=?').get(id, turn);
  if (previous) {
    if (previous.status === 'delivered' && previous.share === share && previous.created >= cutoff)
      return previous;
    return null;
  }
  const selected = db
    .prepare(
      `
    UPDATE questions SET status='delivered', turn=?
    WHERE id = (
      SELECT id FROM questions
      WHERE session=? AND share=? AND status='ready' AND created>=?
      ORDER BY rowid DESC LIMIT 1
    ) RETURNING *
  `,
    )
    .get(turn, id, share, cutoff);
  // Older suggestions describe the same moment. Never replay the backlog.
  if (selected) expire(id);
  return selected;
}

module.exports = { recent, expire, save, confirmSpoken, nextQuestion };
