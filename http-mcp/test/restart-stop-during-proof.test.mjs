import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { walletLane } from '../src/portal/agreement-create-lane.mjs';
import { createRestartCheck, startRestartReadback } from '../src/sdk/restart-readback.mjs';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';
import { paidPurchase, until } from './helpers/paid-readback-world.mjs';
import { retainCreate } from './helpers/relay-world.mjs';

function restart(t, world, id, answers) {
  const { db, services } = world.h.app, base = services.switchOn.restartParts;
  const notes = [], deliveries = [], proofs = [];
  let stop = false;
  const parts = { ...base,
    noteChainProof: (operationId, proven) => notes.push([operationId, proven]),
    async openSource() {
      const source = await base.openSource();
      return { ...source, async observeBinding(options) {
        const answer = answers[proofs.length];
        proofs.push(answer);
        if (answer === 'stop') { stop = true; throw new Error('stopped'); }
        if (answer === 'stop with proof') { stop = true; return source.pins; }
        return answer === 'prove' ? source.observeBinding(options) : null;
      } };
    },
  };
  const check = createRestartCheck({ parts, db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: new Map([[id, 'recovery_binding_changed']]), deliver: async (target) => deliveries.push(target), now: Date.now,
    paused: () => false, stopped: () => { const seen = stop; stop = false; return seen; } });
  t.after(() => check.close());
  return { check, notes, deliveries, proofs };
}

test('a brief stop during network proof counts once and the next pass reads the payment automatically', async (t) => {
  const p = await paidPurchase(t), before = await p.state(), outcomes = [];
  const { check, notes, proofs, deliveries } = restart(t, p.w, p.operationId, ['stop', 'prove']);
  let closed = false, atStop;
  const end = startRestartReadback({ ...check, now: Date.now,
    async check(target, signal) {
      const outcome = await check.check(target, signal);
      if (!outcomes.length) atStop = [await p.state(), [...notes], check.isHeld(p.operationId)];
      return outcome;
    },
    logger: { info: (_, entry) => outcomes.push(entry.outcome), warn() {} },
    close: async () => { await check.close(); closed = true; } });
  t.after(end);
  await until(() => closed);
  assert.deepEqual(outcomes, ['readback_only', 'verified']);
  assert.deepEqual(atStop, [before, [], true]);
  assert.deepEqual([proofs, check.stopsMet(), notes], [['stop', 'prove'], 1, [[p.operationId, true]]]);
  assert.deepEqual([(await p.state()).verified, check.isHeld(p.operationId), deliveries, p.node.sent], [true, true, [{ operationId: p.operationId, accountId: p.accountId }], []]);
});

test('a paid recheck distinguishes a stop during proof from an unavailable or proven network', async (t) => {
  const p = await paidPurchase(t), id = p.operationId;
  const { check, notes, deliveries } = restart(t, p.w, id, ['prove', 'stop', 'offline', 'stop with proof', 'prove']);
  assert.equal(await check.check(check.due()[0], new AbortController().signal), 'verified');
  const op = p.services().ops.get(p.accountId, id), paid = await p.state();
  assert.equal(paid.verified, true);
  assert.deepEqual(await check.recheck(op), { outcome: 'readback_only', retryAfterMs: null });
  assert.deepEqual([check.stopsMet(), notes], [1, [[id, true]]]);
  assert.deepEqual(await check.recheck(op), { outcome: 'chain_unproven', retryAfterMs: null });
  assert.deepEqual(await check.recheck(op), { outcome: 'readback_only', retryAfterMs: null });
  assert.deepEqual([check.stopsMet(), notes], [2, [[id, true], [id, false]]]);
  assert.equal(await check.recheck(op), null);
  assert.deepEqual(notes, [[id, true], [id, false], [id, true]]);
  assert.deepEqual([await p.state(), check.isHeld(id), deliveries, p.node.sent], [paid, true, [{ operationId: id, accountId: p.accountId }], []]);
});

test('a stop during network proof on CREATE resume keeps the claimed request and its journal on hold', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer();
  const { prepared, journal } = await world.openSession(buyer);
  const { id, terms } = prepared, { network, chainIdentity } = terms.domain, { wallet } = buyer;
  const approved = { logicalAddress: 'dacs3:agreement:' + terms.protocol.jobId, contentHash: 'a'.repeat(64), envelopeHash: 'b'.repeat(64) };
  const request = { ...approved, kind: 'CREATE', artifactKind: 'Agreement', network, jobId: terms.protocol.jobId,
    owner: 'did:demos:agent:' + wallet.slice(2), transaction: { content: { chainIdentity, nonce: 1 } } };
  await retainCreate(world.h, id, { wallet, retained: JSON.parse(canonicalize(request)) }, { event: false, entry: false });
  const hash = 'c'.repeat(64), lane = walletLane({ network, chainIdentity, address: wallet });
  await journal.put('sr2/wallet/' + lane, { approved, nonce: 1, hash, signedTransaction: { hash },
    stage: 'broadcast-accepted', anchorReceipt: { transactionRef: { value: hash } }, observation: 'native-read-visible' });
  const before = await journal.entries();
  const { check, notes, deliveries } = restart(t, world, id, ['stop', 'prove']);
  const result = await check.recheck(prepared, { resume: true, bounds: { limit: 2, basePauseMs: 0, maxPauseMs: 0 } });
  assert.equal(result.outcome, 'readback_only');
  assert.deepEqual([check.stopsMet(), notes, await journal.entries()], [1, [], before]);
  assert.equal((await check.recheck(prepared)).outcome, 'verified');
  assert.deepEqual([notes, check.isHeld(id), await journal.entries(), deliveries], [[[id, true]], true, before, []]);
});
