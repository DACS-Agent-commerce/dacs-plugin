import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Demos } from '@kynesyslabs/demosdk/websdk';
import { harness, readLedgerFile, ADDR_B, MNEMONIC, type Harness, type LedgerReservation } from '../helpers.js';
import { RPC_URL, httpReply, mockExecutionRpc, rpcBody, settle, stalled } from '../execution-rpc.js';
import { SpendLedger } from '../../src/spend.js';
import { SecretGuard } from '../../src/secrets.js';
import { DemosChain, type BroadcastResult } from '../../src/chain.js';

const DEM = 1_000_000_000n;
const NOW = '2026-10-05T12:00:00Z';

const parts = (priceOs: bigint, networkFeeOs: bigint, storageFeeOs = 0n) => ({ priceOs, networkFeeOs, storageFeeOs });
const ledgerAt = (dir: string, cap: bigint, at = NOW) => new SpendLedger(dir, cap, () => new Date(at));

test("a reservation equal to today's remaining cap is admitted and one OS more is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), 'spend-exec-'));
  const ledger = ledgerAt(dir, 100n);
  ledger.reserve(parts(30n, 10n), 'first');
  assert.equal(ledger.remainingToday(), 60n);
  assert.throws(() => ledger.reserve(parts(50n, 11n), 'too much'), /cap/);
  assert.equal(ledger.spentToday(), 40n, 'the refusal recorded nothing');
  ledger.reserve(parts(50n, 10n), 'exactly the rest');
  assert.equal(ledger.remainingToday(), 0n);
});

test('a release after a restart and after midnight frees only its own amount and leaves other days alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spend-exec-'));
  const first = ledgerAt(dir, 1_000n);
  const a = first.reserve(parts(300n, 50n), 'a');
  first.reserve(parts(200n, 40n), 'b');
  const nextDay = ledgerAt(dir, 1_000n, '2026-10-06T00:00:01Z');
  nextDay.reserve(parts(100n, 10n), 'c');
  const restarted = ledgerAt(dir, 1_000n, '2026-10-06T08:00:00Z');
  restarted.release(a);
  const f = readLedgerFile(dir);
  assert.equal(f.days['2026-10-05'], '240', "only the other reservation's parts remain on the first day");
  assert.equal(f.days['2026-10-06'], '110', 'the next day is untouched');
  assert.equal(f.reservations?.length, 2);
});

for (const [before, after] of [
  ['2026-10-31T23:59:59Z', '2026-11-01T00:00:01Z'],
  ['2026-12-31T23:59:59Z', '2027-01-01T00:00:01Z'],
  ['2028-02-29T23:59:59Z', '2028-03-01T00:00:01Z'],
]) {
  test(`a backward midnight clock step keeps settled spend charged across ${after}`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'spend-exec-'));
    let clock = before!;
    const ledger = new SpendLedger(dir, 100n, () => new Date(clock));
    const first = ledger.reserve(parts(80n, 0n), 'before midnight');
    ledger.release(first, parts(80n, 0n)); // settled debit, no open reservation to retain it
    clock = after!;
    const next = ledger.reserve(parts(10n, 0n), 'after midnight');
    ledger.release(next, parts(10n, 0n));
    assert.equal(ledger.spentToday(), 10n, 'the new day has its own total');
    clock = before!;
    const restarted = new SpendLedger(dir, 100n, () => new Date(clock));
    assert.equal(restarted.spentToday(), 80n, 'settled spend survives a restart and clock rollback');
    assert.equal(restarted.remainingToday(), 20n);
    assert.throws(() => restarted.reserve(parts(21n, 0n), 'over cap'), /cap/);
    restarted.reserve(parts(20n, 0n), 'remaining cap');
    assert.equal(restarted.remainingToday(), 0n);
    clock = after!;
    assert.equal(ledger.spentToday(), 10n, 'spending after rollback leaves the new day alone');
  });
}

const PAY_ONE_DEM = { to: ADDR_B, amount_dem: '1' }; // 1 DEM + 2 DEM quoted fee = 3 DEM reserved

async function submitPay(h: Harness) {
  const p = await h.call('demos_tx_prepare', PAY_ONE_DEM);
  return h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code });
}

/** What a fresh process reads from the state dir. */
function afterRestart(h: Harness) {
  const reloaded = ledgerAt(h.config.stateDir, h.config.dailyCapOs);
  return { debitOs: reloaded.spentToday(), reservations: readLedgerFile(h.config.stateDir).reservations ?? [] };
}

function countReleases(h: Harness): () => number {
  let n = 0;
  const release = h.ledger.release.bind(h.ledger);
  h.ledger.release = (...args) => {
    n++;
    release(...args);
  };
  return () => n;
}

/** The wallet reports `state` on broadcast; the returned list holds the open reservation rows seen at that moment. */
function broadcastsAs(h: Harness, state: BroadcastResult['state']): LedgerReservation[][] {
  const openAtBroadcast: LedgerReservation[][] = [];
  h.wallet.broadcast = async (p) => {
    openAtBroadcast.push(readLedgerFile(h.config.stateDir).reservations ?? []);
    return { txHash: p.hash, state, ...(state === 'included' ? { blockNumber: 1001 } : {}) };
  };
  return openAtBroadcast;
}

const RESERVED_ROW = { priceOs: String(1n * DEM), networkFeeOs: String(2n * DEM), storageFeeOs: '0' };
const partsOf = (r: LedgerReservation) => ({ priceOs: r.priceOs, networkFeeOs: r.networkFeeOs, storageFeeOs: r.storageFeeOs });

test('settlement by outcome: completed keeps the fee paid and releases the rest of the quote, once', async () => {
  const h = await harness();
  h.wallet.feeOs = 1n * DEM;
  const openAtBroadcast = broadcastsAs(h, 'included');
  const releases = countReleases(h);
  const r = await submitPay(h);
  assert.equal(r.json.status, 'included');
  assert.deepEqual(openAtBroadcast.map((rows) => rows.map(partsOf)), [[RESERVED_ROW]]);
  assert.equal(releases(), 1);
  assert.deepEqual(afterRestart(h), { debitOs: 2n * DEM, reservations: [] });
});

test('settlement by outcome: completed at the full quote keeps the whole debit and closes the reservation', async () => {
  const h = await harness();
  const r = await submitPay(h);
  assert.equal(r.json.status, 'included');
  assert.deepEqual(afterRestart(h), { debitOs: 3n * DEM, reservations: [] });
});

test('settlement by outcome: failed with a known fee below its quote keeps that fee and releases the unused quote', async () => {
  const h = await harness();
  h.wallet.feeOs = 1n * DEM;
  const openAtBroadcast = broadcastsAs(h, 'failed');
  const releases = countReleases(h);
  const r = await submitPay(h);
  assert.equal(r.json.status, 'failed');
  assert.equal(openAtBroadcast.length, 1);
  assert.equal(releases(), 1);
  assert.deepEqual(afterRestart(h), { debitOs: 2n * DEM, reservations: [] });
});

test('settlement by outcome: failed with an unknown outcome keeps the whole reservation open', async () => {
  const h = await harness();
  h.wallet.nextValid = false; // the node rejects the signed bytes at confirm: sent, outcome unknown
  const releases = countReleases(h);
  const r = await submitPay(h);
  assert.equal(r.json.status, 'unknown');
  assert.equal(releases(), 0);
  const restarted = afterRestart(h);
  assert.equal(restarted.debitOs, 3n * DEM);
  assert.deepEqual(restarted.reservations.map(partsOf), [RESERVED_ROW]);
});

test('settlement by outcome: pending keeps the whole reservation open even when the fee is known', async () => {
  const h = await harness();
  h.wallet.feeOs = 1n * DEM;
  broadcastsAs(h, 'pending');
  const releases = countReleases(h);
  const r = await submitPay(h);
  assert.equal(r.json.status, 'pending');
  assert.equal(releases(), 0);
  const restarted = afterRestart(h);
  assert.equal(restarted.debitOs, 3n * DEM);
  assert.equal(restarted.reservations.length, 1);
});

test('submit: a lost execution readback leaves the payment pending, the reservation open after a restart, and nothing sent again', async (t) => {
  await pendingAfterRestart(t, 'lost');
});

test('submit: a failed status without a block keeps the reservation open, ends its own wait and sends nothing again', async (t) => {
  const restarted = await pendingAfterRestart(t, 'failed without a block');
  assert.equal(restarted.wallet.broadcasts.length, 0);
});

for (const outcome of ['confirmed', 'failed', 'failed status'] as const) {
  test(`submit: a late ${outcome} reply keeps the reservation open after restart without another send`, async (t) => {
    const restarted = await pendingAfterRestart(t, outcome);
    assert.equal(restarted.wallet.broadcasts.length, 0);
  });
}

async function pendingAfterRestart(t: TestContext, outcome: 'lost' | 'confirmed' | 'failed' | 'failed status' | 'failed without a block') {
  // The SDK accepts the send. Each poll loses its execution reply or receives a terminal answer too late.
  const sdk = { send: 0, confirm: 0 };
  t.mock.method(Demos.prototype, 'connect', async () => true);
  t.mock.method(Demos.prototype, 'connectWallet', async function (this: any) {
    this.crypto = { getIdentity: async () => ({ privateKey: new Uint8Array(32).fill(5) }) };
    return true;
  });
  t.mock.method(Demos.prototype, 'getAddress', () => '0x' + '11'.repeat(32));
  t.mock.method(Demos.prototype, 'getNetworkInfo', async () => ({ forks: { osDenomination: { activated: true } } }));
  t.mock.method(Demos.prototype, 'confirm', async () => { sdk.confirm++; return {}; });
  t.mock.method(Demos.prototype, 'broadcast', async () => { sdk.send++; return { result: 200 }; });
  t.mock.method(Demos.prototype, 'nodeCall', async () => {
    if (outcome === 'failed without a block') return { state: 'failed' };
    if (outcome !== 'failed status') return { state: 'included', blockNumber: 7 };
    t.mock.timers.setTime(Date.now() + 10_001);
    return { state: 'failed' };
  });
  t.mock.method(Demos.prototype, 'getTxByHash', async () => { throw new Error('the broadcast execution read must not go through the SDK'); });
  let reply: string;
  const rpc = mockExecutionRpc(t, outcome === 'lost' ? stalled : async () => {
    t.mock.timers.setTime(Date.now() + 10_001);
    return httpReply(reply);
  });
  const realWallet = await new DemosChain(RPC_URL, new SecretGuard()).openWallet(MNEMONIC);

  // First server: a 1 DEM pay reserves 3 DEM of the 5 DEM cap.
  const h = await harness({ DEMOS_DAILY_CAP_DEM: '5' });
  h.wallet.broadcast = (p) => {
    const { amountOs, ...content } = p.content;
    const fee = { network_fee: String(p.feeOs), rpc_fee: '0', additional_fee: '0' };
    reply = rpcBody({ hash: p.hash, blockNumber: 7, status: outcome, content: { ...content, amount: String(amountOs), transaction_fee: fee } });
    return realWallet.broadcast(p);
  };
  const releases = countReleases(h);
  const prepared = await h.call('demos_tx_prepare', PAY_ONE_DEM);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse(NOW) });
  // the MCP client's own request timeout runs on the mocked clock too; the wait is 60 s plus its last poll
  const call = h.client.callTool({ name: 'demos_tx_submit', arguments: { prepared_id: prepared.json.prepared_id, confirmation_code: h.channel.last().code } }, undefined, { timeout: 600_000 });
  const { value: submitted, elapsedMs } = await settle(t, call);
  // The wait ends by its own limit, whatever the node keeps answering.
  if (outcome === 'failed without a block') assert.ok(elapsedMs <= 62_000, `ended at ${elapsedMs} ms, the limit is 60 s`);
  t.mock.timers.reset();
  const text = (submitted.content as Array<{ text: string }>).map((c) => c.text).join('\n');
  assert.equal(JSON.parse(text).status, 'pending');
  assert.match(text, outcome.startsWith('failed ') ? /inclusion not observed/ : /execution not established/);
  assert.match(text, /do not resubmit/);
  assert.equal(sdk.send, 1);
  assert.equal(sdk.confirm, 0);
  if (outcome.startsWith('failed ')) {
    assert.equal(rpc.calls, 0);
  } else {
    assert.ok(rpc.calls > 0, 'the execution was read over the RPC');
    assert.equal(rpc.maxInFlight, 1);
  }
  assert.equal(rpc.aborts.length, rpc.calls, 'every lost read was aborted at its poll window');
  assert.equal(releases(), 0);
  assert.deepEqual((readLedgerFile(h.config.stateDir).reservations ?? []).map(partsOf), [RESERVED_ROW]);

  // One clean restart: a new server over a copy of the first ledger file.
  const ledgerFile = (dir: string) => join(dir, 'spend-ledger.json');
  const h2 = await harness({ DEMOS_DAILY_CAP_DEM: '5' }, { beforeServer: (dir) => copyFileSync(ledgerFile(h.config.stateDir), ledgerFile(dir)) });
  const restarted = afterRestart(h2);
  assert.equal(restarted.debitOs, 3n * DEM);
  assert.deepEqual(restarted.reservations.map(partsOf), [RESERVED_ROW]);
  assert.equal(h2.ledger.spentToday(), 3n * DEM);

  // Retry through the real caller: the old prepared action is gone, and a new one does not fit the cap.
  const resubmit = await h2.call('demos_tx_submit', { prepared_id: prepared.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.ok(resubmit.isError);
  assert.match(resubmit.text, /unknown, expired, denied, cancelled or already-used/);
  const again = await h2.call('demos_tx_prepare', PAY_ONE_DEM);
  assert.ok(again.isError);
  assert.match(again.text, /cap/);
  assert.equal(sdk.send, 1, 'nothing was sent again');
  assert.equal(sdk.confirm, 0);
  assert.equal(h2.wallet.prepares, 0);
  assert.deepEqual((readLedgerFile(h2.config.stateDir).reservations ?? []).map(partsOf), [RESERVED_ROW]);
  return h2;
}
