import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RecordedEdit } from '../../ports/edit-journal.ts';
import type { Command, Response } from './journal-commands.ts';

const port = parentPort;
if (!port || typeof workerData !== 'string') throw Error('Missing journal directory');
const directory = join(workerData, '.edit-recovery');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(directory, 'edits.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS edits (
    user_id TEXT NOT NULL, chat_id TEXT NOT NULL, message_id INTEGER NOT NULL,
    pts INTEGER, token TEXT NOT NULL UNIQUE, ready INTEGER NOT NULL,
    UNIQUE (user_id, chat_id, message_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS edits_ready ON edits(user_id, ready);
  UPDATE edits SET ready = 1 WHERE ready = 0;
`);

// Upgrade existing journals without losing unacknowledged edits.
const columns = db.prepare('PRAGMA table_info(edits)').all();
if (!columns.some(column => column.name === 'parent_id')) db.exec('ALTER TABLE edits ADD COLUMN parent_id INTEGER');
if (!columns.some(column => column.name === 'root_id')) db.exec('ALTER TABLE edits ADD COLUMN root_id INTEGER');

// Replacing the token makes a late acknowledgement of an older write harmless.
const record = db.prepare(`INSERT INTO edits(user_id, chat_id, message_id, pts, token, ready, parent_id, root_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, chat_id, message_id) DO UPDATE SET
    parent_id = excluded.parent_id, root_id = excluded.root_id,
    pts = excluded.pts, token = excluded.token, ready = excluded.ready
  WHERE edits.pts IS NULL OR excluded.pts >= edits.pts`);
const retry = db.prepare('UPDATE edits SET ready = 1 WHERE token = ?');
const remove = db.prepare('DELETE FROM edits WHERE token = ?');
const pending = db.prepare(`SELECT token, chat_id, message_id, pts, parent_id, root_id FROM edits
  WHERE user_id = ? AND ready = 1 ORDER BY rowid LIMIT ?`);

function execute(command: Command): RecordedEdit[] {
  switch (command.op) {
    case 'record':
      record.run(command.userId, command.chatId, command.messageId, command.pts, command.token, Number(command.ready),
        command.parentId, command.rootId);
      break;
    case 'retry':
      retry.run(command.token);
      break;
    case 'acknowledge':
      for (const token of command.tokens) remove.run(token);
      break;
    case 'pending':
      return pending.all(command.userId, command.limit).map(row => ({
        token: String(row.token),
        item: { chatId: String(row.chat_id), messageId: Number(row.message_id), edited: true,
          ...(row.parent_id != null && { parentId: Number(row.parent_id) }),
          ...(row.root_id != null && { rootId: Number(row.root_id) }),
          ...(row.pts != null && { editPts: Number(row.pts) }) },
      }));
  }
  return [];
}

port.on('message', (commands: Command[]) => {
  let result: Response;
  try {
    db.exec('BEGIN');
    result = commands.map(execute);
    db.exec('COMMIT');
  } catch {
    if (db.isTransaction) db.exec('ROLLBACK');
    result = null;
  }
  const closing = commands.at(-1)?.op === 'close';
  if (closing) db.close();
  port.postMessage(result);
  if (closing) port.close();
});
