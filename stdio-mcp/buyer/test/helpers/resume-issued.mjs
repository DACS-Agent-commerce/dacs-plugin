// Shared assertions for the two cuts of a continued payment.
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPayWorld, DAY, openFromTemplate, settle, START } from './pay-world.mjs';

const { createPurchaseJournal } = await import('../../src/journal.mjs');
const child = fileURLToPath(new URL('./resume-issued-child.mjs', import.meta.url));
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const actions = ['guard.beginStep', 'guard.claimPreparedWrite', 'adapter.walletFor', 'service.approve', 'service.prepareHandoff',
  'service.cancel', 'lane.rolloverIfDue', 'lane.bindReservedWrite', 'reconciliation.requireReconciled'];
const state = world => [world.effects(), world.names(...actions), world.ledger.keyedAll()];
const read = 'reconciliation.recheckPayments';

async function contend(t, world, id) {
  const other = fork(child, [world.home, 'hold', id], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const held = Promise.withResolvers(), done = Promise.withResolvers();
  let errors = '', answer;
  other.stderr.on('data', data => { errors += data; });
  other.on('message', value => { if (value === 'locked') held.resolve(); else answer = value; });
  other.once('error', error => held.reject(error));
  other.once('close', (code, signal) => {
    held.reject(new Error('reader ended ' + (signal ?? code) + ' ' + errors));
    done.resolve(code);
  });
  const stop = () => other.kill('SIGKILL'), timer = setTimeout(stop, 120_000);
  t.signal.addEventListener('abort', stop, { once: true });
  try {
    await held.promise;
    const kept = state(world);
    await assert.rejects(world.buyer.resume({ purchaseId: id }), { code: 'journal_locked' });
    assert.deepEqual([state(world), world.count(read)], [kept, 0]);
    other.send('release');
    assert.equal(await done.promise, 0, errors);
    assert.deepEqual([answer.outcome, answer.reads, answer.effects.pages, answer.effects.signatures, answer.effects.broadcasts], ['unknown', 1, 0, 0, 0]);
  } finally {
    clearTimeout(timer);
    t.signal.removeEventListener('abort', stop);
    if (other.exitCode === null && other.signalCode === null) stop();
    await done.promise;
  }
}

export async function checkIssued(t, when) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'issued-'))), sent = Number(when === 'send');
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cut = spawnSync(process.execPath, [child, dir, when], { encoding: 'utf8', timeout: 420_000, killSignal: 'SIGKILL' });
  assert.ifError(cut.error);
  assert.equal(cut.signal, 'SIGKILL', cut.stderr);
  const { id, revision, pages, proofs, signatures, broadcasts } = json(join(dir, 'payment.json'));
  assert.deepEqual([pages, proofs, signatures, broadcasts], [2, 1, sent, sent]);
  const doc = json(join(dir, 'wallet.purchases.json'));
  assert.deepEqual([doc.revision, doc.active, doc.entries[id].payment, doc.useIntents[id]['2:payment'].writeState], [revision, id, 'issued', 'issued']);
  const journal = createPurchaseJournal({ keystorePath: join(dir, 'wallet') });
  await assert.rejects(journal.open(), { code: 'journal_locked' });
  unlinkSync(join(dir, 'wallet.purchase-lock'));

  const { world: later } = await openFromTemplate(t, { dir, id, startAt: START + 120_000 });
  const kept = state(later);
  later.on('service.protocolRecheck', () => { throw new Error('no answer'); });
  const start = Date.parse(later.readers.operation(id).createdAt);
  for (const [index, days] of [1, 30].entries()) {
    later.advance(start + days * DAY - later.clock.now());
    assert.equal((await later.buyer.status(id)).purchaseId, id);
    const view = await later.buyer.resume({ purchaseId: id });
    assert.deepEqual([view.outcome.class, view.next, later.count(read), later.count('reconciliation.run')], ['unknown', 'none', index + 1, index + 1]);
    assert.deepEqual(state(later), kept);
  }
  await later.close();
  const world = await createPayWorld(t, { home: dir, startAt: START + 120_000 });
  if (!sent) await contend(t, world, id);
  const prior = world.effects();
  const result = await settle(world.buyer.resume({ purchaseId: id })), saved = await world.saved(id);
  assert.deepEqual([result.code, world.names(read, 'reconciliation.run', ...actions)], [null, [read, 'reconciliation.run']]);
  assert.deepEqual({ ...world.effects(), sellerRequests: 0 }, { ...prior, sellerRequests: 0 });
  assert.ok(world.effects().sellerRequests - prior.sellerRequests <= 1);
  assert.deepEqual([saved.entry.payment, saved.held], sent ? ['done', ['anchor']] : ['issued', ['anchor', 'payment']]);
  assert.equal(result.value.next, 'none');
}
