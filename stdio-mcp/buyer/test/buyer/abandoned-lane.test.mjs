// A process that is killed inside the wallet's own lock, right after its signed order was saved, and whose end nothing proves. The purchase runs through the
// real purchase factory, page, keystore signer and client, and the real server opens its files. Both purchase switches are open in this file.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
const { createFactoryWorld } = await import('../helpers/factory-world.mjs');
const { BOTH_HELD, countedOf, journalOf } = await import('../helpers/purchase-rows.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

const CHILD = fileURLToPath(new URL('../helpers/signature-child.mjs', import.meta.url));

/** Run the purchase in a process of its own until it is killed right after its signed order was saved. The files stay in a folder of this test. */
async function killedWorld(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'abandoned-lane-'))), file = join(home, 'saved.json'), env = { ...process.env, TMPDIR: home };
  delete env.NODE_TEST_CONTEXT;
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const [signal, log] = await new Promise(resolve => execFile(process.execPath, [CHILD, 'signed-order', file], { env, timeout: 180_000, signal: t.signal },
    (error, _stdout, stderr) => resolve([error?.signal ?? error, stderr])));
  assert.equal(signal, 'SIGKILL', log);
  return createFactoryWorld(t, { from: JSON.parse(readFileSync(file, 'utf8')) });
}

test("after a process died inside the wallet's lock, its purchase is readable with only the nonce lock left", async t => {
  const w = await killedWorld(t), [id] = Object.keys(journalOf(w).approvals), path = `${w.keystorePath}.wallet-journal.sqlite`, holders = join(w.keyDir, 'holders');
  // The lease of the dead process is what proves its end.
  const leases = readdirSync(holders);
  assert.ok(leases.length > 0);
  for (const name of leases) rmSync(join(holders, name));
  // A person has removed the lock of the purchase journal, as BUYER.md says.
  rmSync(`${w.keystorePath}.purchase-lock`);

  /** Reads the wallet's own journal beside the server. */
  async function look(work) {
    const journal = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs: 100 });
    try { return await work(journal); } finally { journal.close(); }
  }
  const evidence = () => look(async journal => ({ rows: journal.inspectLocks().map(({ key, instance, pid, fence, holder }) => ({ key, instance, pid, fence, holder })), entries: await journal.entries() }));
  /** `dacs_buy` with the purchase ID alone, to a server of its own. Nobody is asked, nothing is signed or sent, and both amounts stay reserved. */
  async function continued() {
    const call = await w.serverTools(), { structuredContent: answer } = await call('dacs_buy', { purchaseId: id });
    await call.close();
    assert.deepEqual([w.links, w.effects(), countedOf(w, id)], [[], { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 }, BOTH_HELD]);
    return answer;
  }
  const { rows, entries } = await evidence(), orders = () => entries.map(([, value]) => value).filter(({ kind, state }) => kind === 'create' && state).map(({ state }) => state);
  assert.deepEqual([orders(), [...new Set(rows.map(({ holder }) => holder))]], [['signed'], ['lease-unproven']]);
  assert.ok(rows.some(({ key }) => key.startsWith('devnet/native-wallet/')), 'one row is the lock around the wallet and its next transaction');
  const [, signed] = entries.find(([, row]) => row.kind === 'create' && row.state === 'signed');
  const { network, chainIdentity, from, nonce } = JSON.parse(Buffer.from(signed.bytes, 'base64')).content;
  assert.equal(rows.at(-1).key, JSON.stringify([network, chainIdentity, from, nonce]));
  function assertPending({ purchaseId, status, outcome }, when) {
    assert.deepEqual([purchaseId, status, outcome.class, outcome.code], [id, 'agreement_pending', 'unknown', 'purchase_reconciliation_incomplete'], when);
  }

  for (let left = rows.length; left > 0; left--) {
    const [row, ...others] = rows.slice(-left);
    const answer = await continued();
    if (left === 1) assertPending(answer, 'only the nonce lock remains');
    else assert.deepEqual(answer, { code: 'buyer_operation_refused' }, `with ${left} rows`);
    assert.deepEqual(await evidence(), { rows: [row, ...others], entries });
    await look(journal => {
      assert.throws(() => journal.releaseAbandonedLock({ ...row, fence: row.fence + 100 }), { code: 'journal-lock-mismatch' });
      assert.deepEqual(journal.releaseAbandonedLock(row), { released: true, recordsChanged: 0 });
    });
  }
  // Releasing an abandoned lock cannot prove the signature was withheld. Keep the order open and both amounts reserved.
  const historyOf = list => list.filter(([key]) => key.startsWith('eb/')), seen = [];
  for (const when of ['the first call', 'the second call']) {
    assertPending(await continued(), when);
    seen.push(await evidence());
    assert.deepEqual([seen[0].rows, historyOf(seen[0].entries)], [[], historyOf(entries)], 'every record of what was signed is as the process left it');
  }
  assert.deepEqual(seen[1], seen[0], 'a second call changes nothing');
});
