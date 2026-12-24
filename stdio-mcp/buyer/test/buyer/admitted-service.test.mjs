// The test service that later tests start real purchases on. Its journal, store, protocol and purchase service are the real ones, and
// each test runs in child processes on files of its own. Only the seller and the network are missing: reaching for them counts and fails.
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { DEVNET_NATIVE_COMMITMENT_MARKER } from '@kynesyslabs/dacs-client';
import { SELLER_ORIGIN, zeroCounts } from '../helpers/admitted-inputs.mjs';
import { requirePurchaseClient } from '../helpers/admitted-service.mjs';
import { createScenarioFixture, resultOf } from '../helpers/scenario-fixture.mjs';

const scenario = new URL('../helpers/admitted-scenario.mjs', import.meta.url).href, inspector = new URL('../helpers/inspect-scenario.mjs', import.meta.url).href;
/** A fixture that is gone at the end of its test, together with its children. */
async function open(t) {
  const fixture = await createScenarioFixture();
  t.after(() => fixture.dispose());
  return fixture;
}
const codeOf = async (fixture, job) => { const { type, code, fixtureCounts, storeProof } = await fixture.runInAdmittedChild({ scenario, job }); return { type, code, counts: fixtureCounts, storeProof }; };
const isRunning = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Nothing but the reads of a preparation.
const untouched = { nativeWrites: 0, nativeFetch: 0, boundary: 0, resolver: 0, promptResolver: 0 };
const pick = (counts, names) => Object.fromEntries(names.map(name => [name, counts[name]]));

test('the admitted test service lets one prepare create a purchase through the public wrapper', async t => {
  const fixture = await open(t), answer = await fixture.runInAdmittedChild({ scenario, job: { role: 'prepare' } });
  assert.equal(answer.type, 'result', answer.log);
  const { isReady, created, status, stage, isWholeListing, domain, terms: { jobId, isBound, ...terms }, expiresAt, history, counts } = answer.value;
  assert.deepEqual({ isReady, created, status, stage, isWholeListing, isBound }, { isReady: [true, true], created: true, status: 'agreement_pending', stage: 'identity', isWholeListing: true, isBound: true });
  assert.equal(domain.network, 'testnet');
  assert.match(domain.chainIdentity, /^(0x)?[0-9a-f]{64}$/);
  assert.equal(terms.sellerCommitment, DEVNET_NATIVE_COMMITMENT_MARKER);
  assert.equal(terms.sellerAgreementProjection, 'public-signed-create');
  assert.ok(terms.nativePayment && terms.nativePaymentEvidence);
  assert.equal(terms.sellerTransport, 'TEST-admitted');
  assert.equal(terms.sellerAgent, SELLER_ORIGIN);
  assert.ok(typeof jobId === 'string' && jobId.length > 20);
  assert.equal(new Date(expiresAt).toISOString(), expiresAt);
  assert.equal(history[0], 'created');
  assert.deepEqual(pick(counts, Object.keys(untouched)), untouched);
  assert.deepEqual(pick(counts, ['buyerAccess', 'verifier', 'identity', 'balance', 'fee', 'nonce']), { buyerAccess: 1, verifier: 1, identity: 1, balance: 1, fee: 1, nonce: 1 });
  assert.deepEqual(pick(answer.fixtureCounts, ['sourceClose', 'storeClose']), { sourceClose: 1, storeClose: 1 });

  const { storeProof } = answer;
  assert.deepEqual(storeProof, { keystoreRealPath: fixture.keystoreRealPath, path: fixture.keystoreRealPath + '.purchases.sqlite', identity: storeProof.identity, journalIdentity: storeProof.identity, ownerReleased: true });
  assert.deepEqual(await fixture.inspect(), { operations: 1, storeProof });

  // The commitment takes no reader of the seller's records, and asks it nothing before it says so.
  const other = await open(t), refused = await other.runInAdmittedChild({ scenario, job: { role: 'prepare', fixtureFaults: { commitment: 'anchored' } } });
  assert.equal(refused.type, 'refused');
  assert.match(refused.log, /TypeError: native commitment takes no seller artifact anchor/);
  assert.equal(refused.fixtureCounts.resolver, 0);
});

test('admitted preparation reaches the real balance, identity, nonce, listing and capability guards', async t => {
  const reads = { verifier: 0, identity: 0, balance: 0, fee: 0, nonce: 0 };
  // Each change alone, on files of its own, two at a time.
  const refusedBy = async ([fixtureFaults, code, expected]) => {
    const fixture = await createScenarioFixture();
    try {
      const { rows, isJournalUnchanged, counts, ...value } = await resultOf(fixture, scenario, { role: 'refused', fixtureFaults });
      const isCreated = code === 'created';
      assert.deepEqual(value, { code }, JSON.stringify(fixtureFaults));
      assert.deepEqual(rows, { operations: isCreated ? 1 : 0, operation_events: isCreated ? 1 : 0, approvals: 0 });
      assert.ok(isJournalUnchanged);
      assert.deepEqual(pick(counts, [...Object.keys(reads), ...Object.keys(untouched)]), { ...reads, ...expected, ...untouched }, JSON.stringify(fixtureFaults));
    } finally { await fixture.dispose(); }
  };
  const read = { verifier: 1, identity: 1 }, rows = [
    [{}, 'created', { ...read, balance: 1, fee: 1, nonce: 1 }], [{ balance: 'insufficient' }, 'buyer_balance_insufficient', { ...read, balance: 1, fee: 1 }],
    [{ nonce: 'malformed' }, 'anchor_nonce_unavailable', { ...read, balance: 1, fee: 1, nonce: 1 }], [{ identity: 'mismatch' }, 'network_identity_mismatch', read],
    [{ listing: 'wrong-rail' }, 'listing_not_dacs_protocol', read], [{ seller: 'absent' }, 'seller_agent_unavailable', read], [{ service: 'missing' }, 'dacs_protocol_unavailable', {}],
  ];
  const work = [...rows], lane = async () => { for (let row; (row = work.shift());) await refusedBy(row); };
  await Promise.all([lane(), lane()]);

  // The client's constructors refuse these before there is a service. The source and the store are closed all the same.
  for (const [fixtureFaults, message] of [[{ service: 'invalid' }, /TypeError: service must be/], [{ sellerEndpoint: 'supplied' }, /TypeError: sellerEndpoint is no longer accepted/], [{ source: 'unbranded' }, /TypeError/]]) {
    const fixture = await open(t), { type, log, fixtureCounts } = await fixture.runInAdmittedChild({ scenario, job: { role: 'opened', fixtureFaults } });
    assert.equal(type, 'refused');
    assert.match(log, message);
    assert.deepEqual(pick(fixtureCounts, ['resolver', 'sourceClose', 'storeClose', 'verifier']), { resolver: 0, sourceClose: 1, storeClose: 1, verifier: 0 });
    assert.equal((await fixture.inspect()).operations, 0);
  }

  // An older purchase is still found without the declaration, and nothing new can start.
  const shared = await open(t), first = await resultOf(shared, scenario, { role: 'refused' });
  const again = await resultOf(shared, scenario, { role: 'refused', fixtureFaults: { service: 'missing' } });
  const other = await resultOf(shared, scenario, { role: 'refused', key: 'TEST-another', fixtureFaults: { service: 'missing' } });
  assert.deepEqual([first.code, again.code, other.code], ['created', 'replayed', 'dacs_protocol_unavailable']);
  for (const { counts } of [again, other]) assert.deepEqual(pick(counts, Object.keys(reads)), reads);
  assert.equal((await shared.inspect()).operations, 1);
});

test('the admitted test service records real history through its own operations handle', async t => {
  const { created, steps, own } = await resultOf(await open(t), scenario, { role: 'history' });
  assert.equal(created[0].type, 'created');
  steps.forEach(({ before, after }, at) => {
    assert.deepEqual(after.slice(0, -1), before);
    const { seq, type, data } = after.at(-1);
    assert.deepEqual({ type, data }, { type: 'probe', data: { n: at + 1 } });
    assert.ok(seq > before.at(-1).seq);
  });
  assert.equal(own, created.length + 2);
});

test('every child reopens the same purchase database and journal identity', async t => {
  const fixture = await open(t), { keystoreRealPath, storeDir } = fixture;
  assert.equal(statSync(keystoreRealPath).mode & 0o777, 0o600);
  const answers = [];
  for (const [role, code] of [['refused', 'created'], ['refused', 'replayed']]) {
    const answer = await fixture.runInAdmittedChild({ scenario, job: { role } });
    assert.equal(answer.value?.code, code, answer.log);
    assert.ok(existsSync(storeDir) && !isRunning(answer.pid));
    answers.push(answer);
  }
  const inspected = await fixture.inspect();
  assert.equal(inspected.operations, 1);
  for (const { storeProof } of answers) assert.deepEqual(storeProof, inspected.storeProof);
  assert.equal(inspected.storeProof.path, keystoreRealPath + '.purchases.sqlite');

  for (const job of [{ keystoreRealPath: '/another' }, { databasePath: '/another' }, { storeDir: '/another' }, { expectedIdentity: '0'.repeat(32) }]) {
    await assert.rejects(fixture.runInAdmittedChild({ scenario, job: { role: 'opened', ...job } }), { code: 'fixture_store_mismatch' });
  }
  // A journal of another wallet does not open this store, and the scenario does not run.
  const foreign = await open(t);
  assert.equal(await resultOf(foreign, scenario, { role: 'opened' }), 'opened');
  await writeFile(foreign.databasePath, '');
  assert.equal((await codeOf(foreign, { role: 'exits' })).type, 'refused');
  await fixture.dispose();
  await fixture.dispose();
  assert.equal(existsSync(storeDir), false);
});

test('failed child setup and scenarios close the store and release the opening owner', async t => {
  const closes = ['sourceClose', 'storeClose'];
  for (const [job, code, expected] of [
    [{ storeSetupFault: 'after-open' }, 'fixture_store_setup_failed', { sourceClose: 0, storeClose: 1 }],
    [{ role: 'opened', fixtureFaults: { source: 'unbranded' } }, 'scenario_failed', { sourceClose: 1, storeClose: 1 }],
    [{ role: 'opened', fixtureFaults: { unknown: 'x' } }, 'ERR_ASSERTION', { sourceClose: 0, storeClose: 1 }],
    [{ role: 'throws' }, 'scenario_stopped', { sourceClose: 1, storeClose: 1 }],
    [{ role: 'opened', closeFault: 'source' }, 'fixture_source_close_failed', { sourceClose: 1, storeClose: 1 }],
  ]) {
    const fixture = await open(t), answer = await codeOf(fixture, job);
    assert.deepEqual([answer.type, answer.code], ['refused', code]);
    assert.deepEqual(pick(answer.counts, closes), expected, code);
    // The lock is free again and it is still the same store.
    const { operations, storeProof } = await fixture.inspect();
    assert.equal(operations, 0);
    if (answer.storeProof) assert.deepEqual(storeProof, answer.storeProof);
  }
  const unknown = await open(t), refused = await codeOf(unknown, { role: 'opened', storeSetupFault: 'another' });
  assert.deepEqual([refused.code, refused.storeProof, existsSync(unknown.databasePath)], ['fixture_store_setup_failed', undefined, false]);
  const gone = await open(t), left = await gone.runInAdmittedChild({ scenario, job: { role: 'exits' } });
  assert.deepEqual([left.type, left.exitCode ?? left.code], ['exited', 7]);
  await gone.dispose();
  assert.deepEqual([existsSync(gone.storeDir), isRunning(left.pid)], [false, false]);
});

test('the admitted child helper refuses a result that is not plain data, a Node outside the purchase range and a client without the testnet admission value', async t => {
  const fixture = await open(t);
  for (const role of ['notData', 'symbol', 'circular', 'missing']) assert.equal((await codeOf(fixture, { role })).code, 'scenario_result_not_data', role);
  for (const version of ['22.22.2', '22.23.3', '24.15.0']) requirePurchaseClient({ version });
  for (const version of ['20.19.0', '22.22.1', '23.5.0', '24.14.9', '25.0.0']) assert.throws(() => requirePurchaseClient({ version }), { code: 'runtime_unsupported' }, version);
  for (const admission of ['held', '', null]) assert.throws(() => requirePurchaseClient({ version: '22.23.3', admission }), { code: 'purchase_admission_held' });
  assert.ok(Object.values(zeroCounts()).every(count => count === 0));
  assert.equal((await fixture.runInAdmittedChild({ scenario: inspector })).value.operations, 0);
});

test("the declared service matches how the Listing's seller behaves", async t => {
  // Two purchases are open at once here, one more than the client allows by default.
  const purchaseLimits = { maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 2, maxStartsPerHour: 5 };
  const [real, changed] = await Promise.all([{}, { followsPurchase: true }].map(async input => resultOf(await open(t), scenario, { role: 'delivery', input, purchaseLimits })));
  assert.equal(real.shown, real.declared);
  // The client takes the declaration as it is, so only the comparison can see a seller whose text follows the purchase.
  assert.notEqual(changed.shown, changed.declared);
});
