// A world on the files of a purchase whose process was killed around the save of its recorded order. order-saved-child.mjs is that process.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createFactoryWorld } from './factory-world.mjs';

const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const CHILD =fileURLToPath(new URL('./order-saved-child.mjs', import.meta.url)), MINUTE = 60_000;

/** Run a purchase in a process of its own until it is killed at `moment`. `from` is the `saved()` of a world whose files it goes on with. */
export async function killedAt(t, moment, from = null) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'order-saved-'))), file = join(home, 'saved.json'), before = join(home, 'before.json'), env = { ...process.env, TMPDIR: home };
  delete env.NODE_TEST_CONTEXT;
  t.after(() => rmSync(home, { recursive: true, force: true }));
  if (from) writeFileSync(before, JSON.stringify(from));
  const [signal, log] = await new Promise(resolve => execFile(process.execPath, [CHILD, moment, file, ...from ? [before] : []], { env, timeout: 60_000, signal: t.signal },
    (error, _stdout, stderr) => resolve([error?.signal ?? error, stderr])));
  assert.equal(signal, 'SIGKILL', log);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** A clock that the world and the approval guard both follow. The returned function moves it on. */
export function movableClock(t) {
  const realNow = performance.now.bind(performance);
  let shift = 0;
  t.mock.method(performance, 'now', () => realNow() + shift);
  return minutes => { shift += minutes * MINUTE; };
}

/** The saved purchases of the client, in the order of their start. */
export function purchasesOf(w) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try { return db.prepare('SELECT id, status, state, terms, terms_hash FROM operations ORDER BY rowid').all().map(row => ({ ...row, state: JSON.parse(row.state), terms: JSON.parse(row.terms) })); } finally { db.close(); }
}
/** The entry that a Start saves for a recorded order, made from the client's saved purchase. */
export function entryOf({ id, terms: { price, seller }, terms_hash: termsHash }) {
  return { state: 'started', agreementAnchor: 'done', payment: 'approved', termsHash, amountOs: price.amountOs, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, payee: seller.payee, reservation: id };
}
/** The same record in the purchase store, or null. */
export function rowOf(w, id) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try { return JSON.parse(db.prepare('SELECT record FROM stdio_saved_purchases WHERE purchase_id = ?').get(id)?.record ?? 'null'); } finally { db.close(); }
}
export const journalOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
/** The kinds of the transactions that the node has, in order: an order record is a storage program and a payment is a transfer. */
export const sentOf = w => w.saved().blocks.map(({ signed: { content } }) => content.data[0] === 'storageProgram' ? 'order' : content.data[0]);
export const answerOf = result => JSON.parse(result.content[0].text);
/** A person takes the lock file of a killed process away. */
export const takeLockAway = w => rmSync(`${w.keystorePath}.purchase-lock`);

/** A world on the files of a purchase that was killed at `moment`, a minute later, with its lock file taken away. */
export async function openKilled(t, moment) {
  const saved = await killedAt(t, moment), pass = movableClock(t), w = await createFactoryWorld(t, { from: saved });
  takeLockAway(w);
  const [{ id }, ...others] = purchasesOf(w);
  assert.deepEqual([others, saved.signed.transactions, sentOf(w)], [[], 1, ['order']], 'one signed and sent order');
  return { w, id, pass, saved };
}
/** What a world that signed, sent and asked nothing counts. The node keeps the counts of the killed process. */
export const nothingMore = ({ node: { confirms, broadcasts } }) => ({ messages: 0, transactions: 0, confirms, broadcasts, requests: 0 });
