// A process that is killed after the wallet has signed a message of a purchase and before the signature was saved. The purchase runs through the real purchase
// factory, page, keystore signer and client, and the real server opens its files. Both purchase switches are open in this file.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
const { createFactoryWorld } = await import('../helpers/factory-world.mjs');
const { BOTH_HELD, countedOf, journalOf } = await import('../helpers/purchase-rows.mjs');

const CHILD = fileURLToPath(new URL('../helpers/signature-child.mjs', import.meta.url));

/** Run the purchase in a process of its own until it is killed after the signature of `kind`. The files stay in a folder of this test. */
async function killedAfter(t, kind) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'signature-cut-'))), file = join(home, 'saved.json'), env = { ...process.env, TMPDIR: home };
  delete env.NODE_TEST_CONTEXT;
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const [signal, log] = await new Promise(resolve => execFile(process.execPath, [CHILD, kind, file], { env, timeout: 180_000, signal: t.signal },
    (error, _stdout, stderr) => resolve([error?.signal ?? error, stderr])));
  assert.equal(signal, 'SIGKILL', log);
  return JSON.parse(readFileSync(file, 'utf8'));
}
/** The one saved purchase, read from the store itself. */
function savedPurchase(w) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try {
    const [{ id, status, state }, ...others] = db.prepare('SELECT id, status, state FROM operations').all();
    assert.deepEqual(others, []);
    return { id, status, protocol: JSON.parse(state).protocol };
  } finally { db.close(); }
}

/** For each message the messages that were signed by then, and what the client has saved about it: what comes before the signature, and not the signature. */
const CUTS = {
  delegation: { signed: 2, has: ({ sessionDelegation: { payload, signature }, buyerBundle }) => [Boolean(payload), Boolean(signature), Boolean(buyerBundle)], saved: [true, false, false] },
  'identity-presentation': { signed: 3, has: ({ sessionDelegation: { signature }, identity, buyerBundle, sessionCommandCapability }) => [Boolean(signature), Boolean(identity?.message), Boolean(buyerBundle), Boolean(sessionCommandCapability)], saved: [true, true, false, false] },
  'agreement-signature': { signed: 4, has: ({ buyerBundle, planned, signatures }) => [Boolean(buyerBundle), Boolean(planned?.agreementMessage), Boolean(signatures?.agreement)], saved: [true, true, false] },
};

test('a process killed between a signature and its save never signs again', async t => {
  for (const [kind, { signed, has, saved }] of Object.entries(CUTS)) await t.test(kind, async t => {
    const cut = await killedAfter(t, kind), w = await createFactoryWorld(t, { from: cut }), { id, status, protocol } = savedPurchase(w), { approvals, useIntents } = journalOf(w);
    assert.deepEqual([cut.signed.messages, cut.signed.transactions, cut.node.confirms, cut.node.broadcasts], [signed, 0, 0, 0]);
    assert.deepEqual([status, has(protocol), Boolean(protocol.walletAnchor)], ['agreement_pending', saved, false], 'the client has saved everything up to this signature');
    assert.deepEqual([Object.keys(approvals[id]), `1:${kind}` in useIntents[id], countedOf(w, id)], [['1'], true, BOTH_HELD]);

    const call = await w.serverTools(), nothing = when => assert.deepEqual([w.links, w.effects(), countedOf(w, id), journalOf(w).approvals[id]], [[], { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 }, BOTH_HELD, approvals[id]], when);
    // A killed process leaves its lock. The server refuses until a person has removed it, as BUYER.md says.
    assert.equal((await call('dacs_buy', { purchaseId: id })).structuredContent.code, 'journal_locked');
    nothing('while the lock is there');
    rmSync(`${w.keystorePath}.purchase-lock`);
    for (const when of ['the first call', 'the second call']) {
      const { structuredContent: view } = await call('dacs_buy', { purchaseId: id });
      assert.deepEqual([view.purchaseId, view.status, view.outcome?.class], [id, 'agreement_pending', 'unknown'], JSON.stringify(view));
      nothing(when);
    }
    assert.deepEqual([savedPurchase(w).status, has(savedPurchase(w).protocol)], ['agreement_pending', saved]);
  });
});
