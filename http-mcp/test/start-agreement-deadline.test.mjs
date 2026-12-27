import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, deriveFixedPriceAgreement, signedBytes } from '@kynesyslabs/dacs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { buildIntent } from '../public/portal-intent/intent.mjs';
import c0 from './fixtures/c0-agreement.json' with { type: 'json' };
import { now, party, purchase } from './helpers/tp1-create-content.mjs';

test('Start checks the five-second Agreement deadline again after claiming the signature and before asking the wallet', async () => {
  const input = structuredClone(c0.input);
  const { listing, pin } = input.verifiedListing;
  listing.terms.deadlineSecAfterCommit = 5;
  pin.contentHash = contentHash(listing);
  listing.signature.value = party(2).signBytes(signedBytes('dacs-listing:v1:', pin.contentHash)).toString('base64url');
  const intent = await buildIntent(purchase(sameWireProfile, { verifiedListing: input.verifiedListing }));
  const draft = deriveFixedPriceAgreement(input);
  const bundle = structuredClone(input.buyer.identityBundle);
  delete bundle.presentation;
  assert.equal(draft.terms.deadline, now + 5000);
  assert.ok(intent.expiresAt > draft.terms.deadline + 1);

  for (const offset of [-1, 0, 1]) {
    const calls = [];
    let time = now;
    const gate = createIntentGate({
      checkSignature: async () => true,
      approve: async () => true, now: () => time, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD,
      claimSignature: async (_intent, step) => {
        calls.push(step);
        time = draft.terms.deadline + offset;
      },
    });
    gate.attach({
      isLocked: () => false, getPublicAccount: () => ({ address: intent.wallet }),
      async request({ method, params, effect }) {
        calls.push(method);
        if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, identity: null, hash: null, records: [] } };
        assert.equal(method, 'sign');
        assert.equal(await gate.approve({ method, address: intent.wallet, message: params[0] }), true);
        return { success: true, data: { signature: 'fixture', submitted: await effect.submit('fixture') } };
      },
    });
    await gate.open(intent, { start: gate.beginStart(intent.wallet) });
    await gate.noteIdentity(bundle, { challengeNonce: bundle.sessionNonce });
    gate.noteChallengeGeneratedAt(input.generatedAt);
    await gate.checkVetRefs({ buyer: input.buyer.vetRecordRef, seller: input.seller.vetRecordRef }, draft);
    const signing = gate.signAgreement(draft, { submit: async () => calls.push('submit') });
    if (offset < 0) {
      await signing;
      assert.deepEqual(calls, ['readEffectHistory', 'agreement', 'sign', 'submit']);
    } else {
      await assert.rejects(signing, { name: 'IntentMismatch', field: 'expiry' });
      assert.deepEqual(calls, ['readEffectHistory', 'agreement']);
    }
  }
});
