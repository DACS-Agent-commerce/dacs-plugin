import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs-client';
import { createAccountService } from '../src/accounts.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { purchasePause } from './helpers/purchase-pause.mjs';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';

async function purchaseCheck(t, w, kind, post) {
  const { db, guard } = purchasePause(t);
  const id = 'order', wallet = w.demos.getAddress(), accountId = 'owner';
  const at = new Date().toISOString(), deadline = Date.now() + 120_000, future = new Date(deadline).toISOString();
  const binding = { id, wallet, termsHash: 'terms', contentHash: 'listing' };
  const terms = { buyer: { wallet }, seller: { claim: 'seller' }, listing: { contentHash: binding.contentHash }, approvalExpiresAt: future };
  const pay = kind === 'pay';
  const protocol = pay ? {} : { stage: 'agreement-signing', signatures: { agreement: 'saved' },
    planned: { draft: { terms: { deadline } }, plan: { agreementHash: 'plan' } } };
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ protocol }), id);
  db.prepare("INSERT INTO wallets VALUES (?, ?, 'ed25519', ?, 'first')").run(wallet, accountId, at);
  db.prepare("INSERT INTO purchase_session_recovery VALUES (?, ?, ?, 'first', 'digest', 'delivery', 'start', 'active', 1, ?, ?)").run(id, accountId, wallet, at, at);
  if (pay) {
    const payload = canonicalize(w.request);
    db.prepare(`INSERT INTO write_coordinates (operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,amount_os,payload,payload_hash,saved_at)
      VALUES (?, 'dem-transfer', ?, ?, 0, 1, ?, '1', ?, ?, ?)`).run(id, w.binding.network, wallet, w.request.content.to, payload, createHash('sha256').update(payload).digest('hex'), at);
  }
  const purchases = { portalOperation: () => ({ id, accountId, terms, termsHash: binding.termsHash,
    status: pay ? 'payment_handoff' : 'agreement_pending', expiresAt: future, handoffExpiresAt: future,
    state: JSON.parse(db.prepare('SELECT state FROM operations WHERE id = ?').get(id).state) }) };
  const router = createPortalRouter({ config: {}, purchases, db, stopGuard: guard, accounts: createAccountService({ db }),
    startIntents: { mount() {}, admit() {}, get: () => ({ id: 'start', wallet, stage: 'sign' }) },
    createDelivery: { forOperation: () => ({ id: 'delivery', state: 'claimed', requestHash: 'request', retirement: null }) },
    logger: { error() {}, info() {}, debug() {} } });
  const server = createServer(express().use(router));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const body = pay ? { signature: { ...binding, step: 'payment', payload: w.request } }
    : { intent: 'start', signature: { ...binding, step: 'agreementCreate', agreementHash: 'plan', deliveryId: 'delivery', requestHash: 'request' } };
  const check = async () => {
    const response = await post(`http://127.0.0.1:${server.address().port}/portal/api/purchase/${id}/wallet-check`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'token', ...body }) });
    return response.json();
  };
  assert.deepEqual(await check(), { id, ready: true });
  return { id, check, save: {
    writes_suspended: () => guard.commitObservation({ operationId: id, route: 'view' }),
    seller_suspended: () => db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ protocol: { ...protocol, sellerSuspension: true } }), id),
    recovery_held: () => db.prepare("UPDATE wallets SET link_challenge_id = 'second' WHERE address = ?").run(wallet),
  } };
}

for (const kind of ['pay', 'create']) {
  for (const reason of ['writes_suspended', 'seller_suspended', 'recovery_held']) {
    test(`pinned ${kind} checks ${reason} saved during the identity read before signing`, async t => {
      const post = globalThis.fetch;
      const w = await transactionWallet(t, kind);
      t.after(w.restore);
      const { id, check, save } = await purchaseCheck(t, w, kind, post);
      w.session.setRelayAccess('a'.repeat(43));
      w.phase = phase => {
        if (phase === 'signature') w.onRead = () => { w.onRead = null; save[reason](); };
        return phase === 'give-back' ? { givenBack: true, ended: true } : { binding: w.observe(), leaseId: 'c0ffee00'.repeat(4) };
      };
      const answers = [];
      w.walletCheck = async () => {
        const answer = await check();
        answers.push(answer.error ?? answer.ready);
        return answer;
      };
      const result = await w.send(w.effectFor(id));
      assert.equal((await check()).error, reason);
      assert.deepEqual(answers, [reason]);
      assert.equal(result.error?.code, 'approval_consumed');
      assert.equal(w.events.includes('sign'), false);
      assert.deepEqual([w.inputs, w.posts], [[], []]);
    });
  }
}
