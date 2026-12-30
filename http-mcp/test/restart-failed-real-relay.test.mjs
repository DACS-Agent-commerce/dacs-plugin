import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD as profile } from '@kynesyslabs/dacs/wire';
import * as client from '@kynesyslabs/dacs-client';
import { createKeylessPurchaseSource, createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
const { createRestartCancel, createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { AGREEMENT_PROFILE } = await import('../src/sdk/purchase-hold.mjs');
const { payableParts } = await import('./helpers/answering-seller.mjs');
const { closeParts } = await import('./helpers/payment-close-world.mjs');
const { payable, sendCreate, sendPayment, signedWorld } = await import('./helpers/signed-relay-world.mjs');

const feeCeilingOs = client.PAID_WRITE_FEE_CEILING_OS;
const ok = response => Response.json({ result: 200, response, require_reply: false, extra: null });
const other = 'f'.repeat(64);

function configureNode(s, outcome = 'failed', onBroadcast) {
  const baseFetch = s.node.fetch;
  let paymentHash = null, afterSend = false;
  const info = {
    nodeVersion: { version: '1.0.0-rc.33' },
    chainId: 1,
    forks: {
      signatureDomain: { activated: false },
      osDenomination: { activated: true },
      referenceBlockRoom10: { activated: true },
      // Before the number fork: a failed payment leaves its number unused, as this node counts it.
      nonceIntegrity: { activated: false, activationHeight: null },
      nonceEnforcement: { activated: true, activationHeight: 0 },
    },
  };
  s.node.reads = [];
  s.node.fetch = async (url, init) => {
    if (init.body !== undefined) {
      const call = JSON.parse(init.body).params[0], { message, data } = call;
      s.node.reads.push(message ?? call.extra);
      if (message === 'getNetworkInfo') return ok(info);
      if (afterSend && paymentHash && data?.hash === paymentHash) {
        const tx = s.node.applied.get(paymentHash);
        if (message === 'getTransactionStatus') {
          if (outcome === 'failed') return ok({ state: 'failed', blockNumber: 1, checkedThroughBlock: 2, resultCommittedInBlock: 2 });
          if (outcome === 'succeeded') return ok({ state: 'included', blockNumber: 1, checkedThroughBlock: 2, resultCommittedInBlock: 2 });
          if (outcome === 'waiting') return ok({ state: 'pending' });
          if (outcome === 'gap') return ok({ state: 'failed', blockNumber: 1, checkedThroughBlock: 1, resultCommittedInBlock: null });
        }
        if (message === 'getTxByHash') {
          if (outcome === 'failed') return ok({ ...tx, status: 'failed', blockNumber: 1 });
          if (outcome === 'succeeded') return ok({ ...tx, status: 'confirmed', blockNumber: 1 });
          if (outcome === 'waiting') return Response.json({ result: 400, response: 'error' });
          if (outcome === 'gap') return ok({ ...tx, status: 'failed', blockNumber: 1 });
        }
      }
      if (call.extra === 'broadcastTx') {
        const tx = call.data.response.data.transaction;
        if (tx.content.type === 'native') {
          paymentHash = tx.hash;
          await onBroadcast?.();
          const res = await baseFetch(url, init);
          if (outcome === 'failed' || outcome === 'waiting' || outcome === 'gap') s.node.nonce = tx.content.nonce - 1;
          return res;
        }
      }
    }
    return baseFetch(url, init);
  };
  return { get paymentHash() { return paymentHash; }, setAfterSend() { afterSend = true; } };
}

async function setupRealPayment(t, { outcome = 'failed', mutateJournal } = {}) {
  const s = await signedWorld(t);
  const claimsKey = `devnet/transfer-claims/${JSON.stringify([profile.network, profile.chainIdentity, s.wallet.address])}`;
  let capturedClaim = null;
  const tracked = configureNode(s, outcome, async () => { capturedClaim = await s.w.journal.get(claimsKey); });
  await s.restart();
  const create = await sendCreate(s);
  const p = await payable(s, create);
  const terms = s.w.load().terms;
  terms.domain = { network: profile.network, chainIdentity: profile.chainIdentity, mode: 'public-chain-read', rail: 'demos-native:DEM' };
  terms.rail = terms.domain.rail;
  terms.listing = { listingId: 'listing', version: 1, contentHash: sha256Hex('listing') };
  Object.assign(terms.protocol, payableParts({}).terms, { profile: AGREEMENT_PROFILE, transportBinding: s.w.transportBinding });
  s.w.db.prepare('UPDATE operations SET terms=?, terms_hash=? WHERE id=?').run(JSON.stringify(terms), contentHash(terms), 'purchase');
  s.w.db.prepare('UPDATE approvals SET terms_hash=? WHERE operation_id=?').run(contentHash(terms), 'purchase');
  await sendPayment(s, p);
  tracked.setAfterSend();
  const hash = p.tx.hash;
  assert.equal(tracked.paymentHash, hash);

  const savedEntries = await s.w.journal.entries();

  const savedBefore = closeParts(s.w.db, { now: s.clock.now });
  savedBefore.rows.create({ operationId: 'purchase', accountId: 'acct-relay', wallet: s.wallet.address, accounts: savedBefore.accounts, currentBindingDigest: () => savedBefore.state.binding });
  savedBefore.rows.advance('purchase', 'recovering', 1);
  savedBefore.rows.advance('purchase', 'recovered', 2);

  await s.restart();
  const { db } = s.w;
  let journal = s.w.journal;
  const lane = nativeWalletLaneKey({ network: profile.network, chainIdentity: profile.chainIdentity }, s.wallet.address);
  const replace = async (oldKey, newKey, newValue) => {
    const dir = mkdtempSync(join(tmpdir(), 'real-relay-j-'));
    chmodSync(dir, 0o700);
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const copy = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
    t.after(() => copy.close());
    for (const [k, v] of await journal.entries()) {
      if (k === oldKey) continue;
      await copy.put(k, v);
    }
    if (newKey !== undefined) await copy.put(newKey, newValue);
    journal = copy;
  };
  if (mutateJournal) await mutateJournal({ journal, p, s, lane, claimsKey, capturedClaim, replace });

  const owner = createNodeTransportOwner({ endpoint: 'https://node.test/', transportAuthority: 'signed-relay-test', fetchImpl: s.node.fetch });
  t.after(() => owner.close());
  const local = owner.currentLocal();
  const binding = await bindTp1Profile({
    record: profile, local,
    readAuthority: async () => ({ local, chainIdentity: profile.chainIdentity, provenance: 'signed-relay-test', sessionId: null, participants: [] }),
  });
  const admission = { binding, currentLocal: owner.currentLocal };
  const openCreateSource = async target => (await createKeylessPurchaseSource({ admission, owner, journal: target, stopped: () => false, feeCeilingOs })).sourceCapability;
  const chain = {
    network: profile.network, pinnedIdentity: profile.chainIdentity,
    getAddressNonce: async () => s.node.nonce,
    networkIdentity: async () => ({ identity: profile.chainIdentity, mode: 'public-chain-read' }),
  };
  const saved = closeParts(db, { now: s.clock.now, state: savedBefore.state });
  const held = new Map([['purchase', 'recovery_readback_only']]);
  const options = { ...saved, journal, held, coordinates: client.createCoordinateStore({ db }), now: s.clock.now, stopped: () => false };
  const check = createRestartCheck({ ...options, parts: { chain, openCreateSource, pathHeld: () => true }, paused: () => false });
  t.after(() => check.close());
  const cancel = createRestartCancel({
    ...options, journalOf: () => journal, currentBindingDigest: () => saved.state.binding,
    closePayment: () => saved.closePayment, payerNonce: chain.getAddressNonce,
  });
  return {
    s, p, hash, db, journal, saved, held,
    lane: nativeWalletLaneKey({ network: profile.network, chainIdentity: profile.chainIdentity }, s.wallet.address),
    cancel: () => cancel({ accountId: 'acct-relay', operationId: 'purchase', wallet: s.wallet.address }),
    entries: savedEntries,
  };
}

test('a payment sent through the real relay and recorded as failed cancels after restart', async t => {
  const w = await setupRealPayment(t, { outcome: 'failed' });
  const result = await w.cancel();
  assert.equal(result.cancelled, true);
  assert.equal(w.saved.status('purchase'), 'cancelled');
  assert.equal(w.saved.rows.get('purchase').state, 'terminal');
  assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'payment_failure_checked').length, 1);
});

test('a leftover ended claim of this payment cancels once and frees nothing more on repeat', async t => {
  const w = await setupRealPayment(t, {
    outcome: 'failed',
    mutateJournal: async ({ journal, claimsKey, capturedClaim }) => {
      assert.equal(capturedClaim?.claims.length, 1);
      const ended = { ...capturedClaim.claims[0], expiresAt: new Date(Date.now() - 1000).toISOString() };
      await journal.put(claimsKey, { ...capturedClaim, claims: [ended] });
    },
  });
  const first = await w.cancel();
  assert.equal(first.cancelled, true);
  assert.equal(w.saved.status('purchase'), 'cancelled');
  const row = w.saved.rows.get('purchase');
  assert.equal(row.state, 'terminal');
  const withdrawnAt = w.db.prepare("SELECT withdrawn_at FROM operations WHERE id='purchase'").get().withdrawn_at;
  assert.ok(withdrawnAt);
  assert.equal(client.createCoordinateStore({ db: w.db }).unresolvedForSender(w.s.wallet.address, 'purchase', ['payment_handoff', 'payment_uncertain', 'broadcast_reported']).length, 0);
  assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'payment_failure_checked').length, 1);
  assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'cancelled').length, 1);
  w.held.set('purchase', 'recovery_readback_only');
  const second = await w.cancel();
  assert.equal(second.cancelled, true);
  assert.equal(w.saved.rows.get('purchase').revision, row.revision);
  assert.equal(w.db.prepare("SELECT withdrawn_at FROM operations WHERE id='purchase'").get().withdrawn_at, withdrawnAt);
  assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'payment_failure_checked').length, 1);
  assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'cancelled').length, 1);
});

test('a leftover claim that differs in one field or has not ended stays held', async t => {
  const cases = [
    ['another lease', claim => ({ ...claim, leaseId: '0'.repeat(32) })],
    ['another payee', claim => ({ ...claim, to: '0x' + other })],
    ['another amount', claim => ({ ...claim, amountOs: '1' })],
    ['another digest', claim => ({ ...claim, payloadDigest: other })],
    ['a claim that has not ended', claim => ({ ...claim, expiresAt: new Date(Date.now() + 60000).toISOString() })],
  ];
  for (const [name, change] of cases) {
    await t.test(name, async t => {
      const w = await setupRealPayment(t, {
        outcome: 'failed',
        mutateJournal: async ({ journal, claimsKey, capturedClaim }) => {
          const ended = { ...capturedClaim.claims[0], expiresAt: new Date(Date.now() - 1000).toISOString() };
          await journal.put(claimsKey, { ...capturedClaim, claims: [change(ended)] });
        },
      });
      await assert.rejects(w.cancel(), { code: 'recovery_held' });
      assert.equal(w.saved.status('purchase'), 'payment_handoff');
      assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'cancelled').length, 0);
    });
  }
});

test('a repeated confirmation pass p3 with the same bytes cancels after restart', async t => {
  const w = await setupRealPayment(t, {
    outcome: 'failed',
    mutateJournal: async ({ journal, lane }) => {
      const [key, value] = (await journal.entries()).find(([k, v]) => k.startsWith(`eb/${encodeURIComponent(lane)}/`) && v?.state === 'signed' && v.kind === 'native' && v.passId === 'p1');
      await journal.put(key.replace('/p1/signed', '/p3/signed'), { ...value, passId: 'p3' });
    },
  });
  const result = await w.cancel();
  assert.equal(result.cancelled, true);
  assert.equal(w.saved.status('purchase'), 'cancelled');
  assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'payment_failure_checked').length, 1);
});

test('a payment sent through the real relay stays held when it succeeded, waits, or has a gap', async t => {
  for (const outcome of ['succeeded', 'waiting', 'gap']) {
    await t.test(outcome, async t => {
      const w = await setupRealPayment(t, { outcome });
      await assert.rejects(w.cancel(), { code: 'recovery_held' });
      assert.equal(w.saved.status('purchase'), 'payment_handoff');
      assert.equal(w.saved.rows.get('purchase').state, 'recovered');
      assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'cancelled').length, 0);
    });
  }
});

test('real-relay cancellation still refuses other signed or unreadable dispatch rows', async t => {
  const findPass = async (journal, lane, passId = 'p1') => (await journal.entries())
    .find(([k, v]) => k.startsWith(`eb/${encodeURIComponent(lane)}/`) && v?.state === 'signed' && v.kind === 'native' && v.passId === passId);
  const cases = [
    ['another hash with the same number', async ({ journal, p, s, lane, replace }) => {
      const [key, real] = await findPass(journal, lane, 'p1');
      const tx = structuredClone(p.tx);
      tx.content.timestamp += 1;
      tx.hash = sha256Hex(JSON.stringify(tx.content));
      tx.signature.data = s.wallet.signHex(tx.hash).slice(2);
      const bytes = Buffer.from(JSON.stringify(tx));
      const art = sha256Hex(bytes);
      await replace(key, `eb/${encodeURIComponent(lane)}/${art}/p1/signed`, {
        ...real, artifactHash: art, bytes: bytes.toString('base64'),
      });
    }],
    ['another lane', async ({ journal, p, lane }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      const otherLane = lane.replace(p.tx.content.from, '0x' + other);
      await journal.put(key, { ...value, lane: otherLane });
    }],
    ['a pass with other bytes', async ({ journal, p, s, lane }) => {
      const [, real] = await findPass(journal, lane, 'p1');
      const tx = structuredClone(p.tx);
      tx.content.timestamp += 1;
      tx.hash = sha256Hex(JSON.stringify(tx.content));
      tx.signature.data = s.wallet.signHex(tx.hash).slice(2);
      const bytes = Buffer.from(JSON.stringify(tx));
      const art = sha256Hex(bytes);
      await journal.put(`eb/${encodeURIComponent(lane)}/${art}/p3/signed`, {
        ...real, artifactHash: art, bytes: bytes.toString('base64'), passId: 'p3',
      });
    }],
    ['a gap in signing passes', async ({ journal, lane }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      await journal.put(key.replace('/p1/signed', '/p4/signed'), { ...value, passId: 'p4' });
    }],
    ['a malformed pass number p0', async ({ journal, lane }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      await journal.put(key.replace('/p1/signed', '/p0/signed'), { ...value, passId: 'p0' });
    }],
    ['a malformed pass number p01', async ({ journal, lane }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      await journal.put(key.replace('/p1/signed', '/p01/signed'), { ...value, passId: 'p01' });
    }],
    ['a malformed pass number p1a', async ({ journal, lane }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      await journal.put(key.replace('/p1/signed', '/p1a/signed'), { ...value, passId: 'p1a' });
    }],
    ['a row that cannot be decoded', async ({ journal, lane }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      await journal.put(key, { ...value, bytes: 'not-valid-base64!!!' });
    }],
    ['a row with an extra field', async ({ journal, lane }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      await journal.put(key, { ...value, extra: true });
    }],
    ['a decoded transaction with an extra field', async ({ journal, p, lane, replace }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      const bytes = Buffer.from(JSON.stringify({ ...p.tx, extra: true }));
      const art = sha256Hex(bytes);
      await replace(key, `eb/${encodeURIComponent(lane)}/${art}/p1/signed`, {
        ...value, artifactHash: art, bytes: bytes.toString('base64'),
      });
    }],
    ['a wrong artifact hash with matching key', async ({ journal, lane, replace }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      await replace(key, `eb/${encodeURIComponent(lane)}/${other}/p1/signed`, {
        ...value, artifactHash: other,
      });
    }],
    ['non-canonical JSON formatting', async ({ journal, p, lane, replace }) => {
      const [key, value] = await findPass(journal, lane, 'p1');
      const bytes = Buffer.from(JSON.stringify(p.tx) + ' ');
      const art = sha256Hex(bytes);
      await replace(key, `eb/${encodeURIComponent(lane)}/${art}/p1/signed`, {
        ...value, artifactHash: art, bytes: bytes.toString('base64'),
      });
    }],
    ['a second pass with a different operation id', async ({ journal, lane }) => {
      const [key, value] = await findPass(journal, lane, 'p2');
      await journal.put(key, { ...value, operationId: 'other-op' });
    }],
    ['all own signing rows with a different operation id', async ({ journal, lane }) => {
      const [k1, v1] = await findPass(journal, lane, 'p1');
      const [k2, v2] = await findPass(journal, lane, 'p2');
      await journal.put(k1, { ...v1, operationId: 'other-op' });
      await journal.put(k2, { ...v2, operationId: 'other-op' });
    }],
  ];
  for (const [name, mutateJournal] of cases) {
    await t.test(name, async t => {
      const w = await setupRealPayment(t, { outcome: 'failed', mutateJournal });
      await assert.rejects(w.cancel(), { code: 'recovery_held' });
      assert.equal(w.saved.status('purchase'), 'payment_handoff');
      assert.equal(w.saved.ops.history('purchase').filter(e => e.type === 'cancelled').length, 0);
    });
  }
});
