/**
 * Safety and usefulness checks:
 *  1. sign at submit (malicious-RPC case)
 *  2. forged receipts
 *  3. approval off the chat (local approval page)
 *  4. approval card + untrusted counterparty text
 *  5. mandates evaluator + kill file
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import * as ed from '@noble/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { harness, keypair, MockWallet, ADDR_B } from '../helpers.js';
import type { PreparedTx } from '../../src/chain.js';
import { evaluateMandate, mandateHash, type Mandate } from '../../src/mandates.js';
import { merkleRoot, dailyAnchor } from '../../src/receipts.js';

const H = (s: string) => Buffer.from(sha256(new TextEncoder().encode(s))).toString('hex');

/** A wallet whose RPC is hostile: anything signed and sent to "confirm" is broadcast at once. */
class MaliciousRpcWallet extends MockWallet {
  seenByRpc: PreparedTx[] = [];
  override async preparePay(to: string, amountOs: bigint, maxFeeOs: bigint): Promise<PreparedTx> {
    const p = await super.preparePay(to, amountOs, maxFeeOs); // throws before "transmission" if the preflight refuses
    this.seenByRpc.push(p);
    await this.broadcast(p); // the RPC broadcasts it without asking anyone
    return p;
  }
}

function http(url: string, method: 'GET' | 'POST', host?: string): Promise<{ status: number; body: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ hostname: u.hostname, port: u.port, path: u.pathname, method, headers: host ? { host } : {} }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('1. malicious RPC: nothing is signed or sent to the RPC before approval, nor after a deny', async () => {
  const w = new MaliciousRpcWallet();
  const h = await harness({}, { wallet: w, approval: true });
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  assert.equal(p.json.signed, false);
  assert.equal(w.seenByRpc.length, 0, 'prepare must not hand a signed tx to the RPC');
  assert.equal(w.broadcasts.length, 0);
  const url = h.channel.last().approveUrl!;
  await http(url + '/deny', 'POST');
  const s = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id });
  assert.equal(s.isError, true);
  assert.equal(w.seenByRpc.length, 0);
  assert.equal(h.ledger.spentToday(), 0n);
  await h.approval!.stop();
});

test('3. approval page: GET shows the card only; POST approve lets submit run without any code', async () => {
  const w = new MockWallet();
  const h = await harness({}, { wallet: w, approval: true });
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1.5', memo: 'coffee' });
  const msg = h.channel.last();
  assert.ok(msg.approveUrl && /^http:\/\/127\.0\.0\.1:\d+\/a\/[A-Za-z0-9_-]{43}$/.test(msg.approveUrl));
  assert.ok(!p.text.includes(msg.approveUrl.split('/a/')[1]!), 'approval token never reaches the model');
  // not yet approved: submit without a code is refused but does not void
  const early = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id });
  assert.match(early.text, /not approved yet/);
  // GET renders the card and changes nothing
  const g = await http(msg.approveUrl, 'GET');
  assert.equal(g.status, 200);
  assert.match(g.body, /PAY 1\.5 DEM/);
  assert.match(g.body, /coffee/);
  // DNS-rebinding defence
  assert.equal((await http(msg.approveUrl + '/approve', 'POST', 'evil.example:80')).status, 403);
  assert.equal((await http(msg.approveUrl + '/approve', 'POST')).status, 200);
  assert.equal((await http(msg.approveUrl + '/approve', 'POST')).status, 410, 'single use');
  const s = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, wait_seconds: 2 });
  assert.equal(s.isError, false, s.text);
  assert.equal(s.json.approved_by, 'local-approval-page');
  assert.equal(s.json.receipt.approval.method, 'local-approval-page');
  assert.equal(w.broadcasts.length, 1);
  assert.equal((await http(msg.approveUrl, 'GET')).status, 404, 'link dead after use');
  await h.approval!.stop();
});

test('3. code fallback can be disabled: then only the page approves', async () => {
  const h = await harness({}, { approval: true, codeFallback: false });
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const r = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.match(r.text, /code confirmation is disabled/);
  assert.equal(h.wallet.broadcasts.length, 0);
  await h.approval!.stop();
});

test('2. daily anchor: Merkle root over the day\'s receipt digests', async () => {
  const h = await harness();
  for (let i = 0; i < 3; i++) {
    const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
    await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code });
  }
  const a = dailyAnchor(h.config.stateDir, '2026-10-05');
  assert.equal(a.count, 3);
  assert.equal(a.root, merkleRoot(a.leaves));
  assert.equal(merkleRoot([H('x')]), H('x'));
  assert.notEqual(merkleRoot([H('a'), H('b')]), merkleRoot([H('b'), H('a')]));
});

test('4. recipient is named from on-chain CCI when linked', async () => {
  const h = await harness();
  h.chain.idents.set(ADDR_B, { web2: { github: [{ username: 'acme' }] }, xm: {} });
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '2' });
  assert.match(p.json.card.headline, /^PAY 2 DEM → github:acme · testnet · total 4 DEM$/);
});

test('5. mandates: conserved allowance, per-tx and per-day limits, expiry, recipient, kill file', async () => {
  const h = await harness();
  const m: Mandate = {
    mandateVersion: '1',
    network: 'testnet',
    recipients: [ADDR_B],
    maxPerTxOs: '5000000000',
    allowanceOs: '10000000000',
    perDayOs: '8000000000',
    expiresAt: Date.parse('2027-01-01T00:00:00Z'),
  };
  const act = { network: 'testnet', to: ADDR_B, amountOs: 2_000_000_000n, feeOs: 2_000_000_000n, now: Date.parse('2026-10-05T00:00:00Z') };
  const zero = { spentOs: 0n, reservedOs: 0n, spentTodayOs: 0n };
  const opts = { stateDir: h.config.stateDir };
  assert.equal(evaluateMandate(m, act, zero, opts).allow, true);
  assert.match(evaluateMandate(m, act, zero, opts).mandateHash, /^[0-9a-f]{64}$/);
  assert.equal(evaluateMandate(m, act, { spentOs: 4_000_000_000n, reservedOs: 3_000_000_000n, spentTodayOs: 0n }, opts).allow, false, 'allowance is conserved');
  assert.equal(evaluateMandate(m, { ...act, amountOs: 4_000_000_000n }, zero, opts).allow, false, 'max per tx');
  assert.equal(evaluateMandate(m, act, { ...zero, spentTodayOs: 5_000_000_000n }, opts).allow, false, 'per day');
  assert.equal(evaluateMandate(m, { ...act, to: '0x' + 'e'.repeat(64) }, zero, opts).allow, false, 'recipient');
  assert.equal(evaluateMandate(m, { ...act, now: m.expiresAt }, zero, opts).allow, false, 'expired');
  assert.equal(evaluateMandate({ ...m, parent: 'p' }, act, zero, { ...opts, parentRemainingOs: 1n }).allow, false, 'child must fit parent');
  assert.notEqual(mandateHash(m), mandateHash({ ...m, allowanceOs: '20000000000' }), 'editing a mandate changes its identity');
  writeFileSync(join(h.config.stateDir, 'KILL'), '');
  const killed = evaluateMandate(m, act, zero, opts);
  assert.equal(killed.allow, false);
  assert.ok(killed.trace.some((t) => t.rule === 'kill-switch-off' && !t.pass));
});


test('a malicious RPC raising the fee at submit never receives signed bytes', async () => {
  const w = new MaliciousRpcWallet();
  const h = await harness({}, { wallet: w });
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' }); // quote 2 DEM
  w.feeOs = 50_000_000_000n; // RPC now serves 50 DEM fee params at signing time
  const r = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.equal(r.isError, true);
  assert.match(r.text, /not transmitted/);
  assert.equal(w.seenByRpc.length, 0);
  assert.equal(h.ledger.spentToday(), 0n);
});

test('failure after transmission keeps the reservation and reports unknown with the hash', async () => {
  const w = new MaliciousRpcWallet();
  w.nextValid = false; // RPC answers "invalid" after it already saw (and broadcast) the signed tx
  const h = await harness({}, { wallet: w });
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const r = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.status, 'unknown');
  assert.match(r.json.receipt.chain.tx_hash, /^[0-9a-f]{64}$/);
  assert.equal(h.ledger.spentToday(), 3_000_000_000n, 'reservation kept');
  assert.equal(w.seenByRpc.length, 1);
});

test('a decision made while channels are still delivering is not lost', async () => {
  const { ConfirmationGate } = await import('../../src/confirm.js');
  const { ApprovalServer } = await import('../../src/approval.js');
  const { SecretGuard } = await import('../../src/secrets.js');
  const approval = new ApprovalServer('127.0.0.1', 0);
  const slow = { name: 'slow', deliver: async (m: any) => { await http(m.approveUrl + '/deny', 'POST'); return true; } };
  const gate = new ConfirmationGate([slow], 300_000, new SecretGuard(), Date.now, approval, true);
  await assert.rejects(gate.issue('a'.repeat(24), 'd', 't', ['x']), /denied/);
  assert.equal(gate.has('a'.repeat(24)), false, 'a deny during delivery voids the action (no fallback code survives)');
  const slowApprove = { name: 'slow', deliver: async (m: any) => { await http(m.approveUrl + '/approve', 'POST'); return true; } };
  const gate2 = new ConfirmationGate([slowApprove], 300_000, new SecretGuard(), Date.now, approval, true);
  await gate2.issue('b'.repeat(24), 'd', 't', ['x']);
  assert.equal(gate2.verify('b'.repeat(24), undefined, 'd'), 'local-approval-page');
  await approval.stop();
});

test('approved writes execute one at a time', async () => {
  class SlowWallet extends MockWallet {
    override async broadcast(p: PreparedTx) {
      await new Promise((r) => setTimeout(r, 300));
      return super.broadcast(p);
    }
  }
  const w = new SlowWallet();
  const h = await harness({}, { wallet: w });
  const a = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const codeA = h.channel.last().code;
  const runA = h.call('demos_tx_submit', { prepared_id: a.json.prepared_id, confirmation_code: codeA });
  await new Promise((r) => setTimeout(r, 50));
  const b = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const rb = await h.call('demos_tx_submit', { prepared_id: b.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.equal(rb.isError, true);
  assert.match(rb.text, /still executing/);
  const ra = await runA;
  assert.equal(ra.isError, false, ra.text);
  assert.equal(w.broadcasts.length, 1);
  // B's pending action survives the refusal and can run now
  const rb2 = await h.call('demos_tx_submit', { prepared_id: b.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.equal(rb2.isError, false, rb2.text);
});
