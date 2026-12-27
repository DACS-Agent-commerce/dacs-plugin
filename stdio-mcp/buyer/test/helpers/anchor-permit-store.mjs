import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// A terminal status alone supplies no history event proving that the reservations can be released.
export function saveStatus(db, id, status) {
  const update = db.prepare("UPDATE operations SET status = ? WHERE id = ? AND status = 'agreement_pending'");
  assert.equal(update.run(status, id).changes, 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, id, status] = process.argv.slice(2);
  const db = new DatabaseSync(file);
  try { saveStatus(db, id, status); } finally { db.close(); }
}
