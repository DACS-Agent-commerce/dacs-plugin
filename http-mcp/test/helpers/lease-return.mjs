import { emptyJournalOf } from './empty-journal.mjs';
import assert from 'node:assert/strict';
import * as client from '@kynesyslabs/dacs-client';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createSignedLaneReader, createSignedRelayAdmission } from '../../src/wallet/signed-relay-admission.mjs';
import { stoppedPayment } from './payment-close-world.mjs';

export const leaseId = 'ab'.repeat(16), leaseHash = sha256Hex(leaseId);
export const ended = { givenBack: true, ended: true };

export function returning({ db, relayAccess, accounts, delivery }, now, giveBackLease) {
  return createSignedRelayAdmission({ db, relayAccess, accounts, delivery, now,
    signedLane: createSignedLaneReader({ db, now }), registeredNativeTransport: { giveBackLease },
    currentBinding: () => ({ current: true, binding: {} }), stopped: () => false,
    journalOf: emptyJournalOf, clientNamespace: client, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
}

export async function payment(t) {
  const w = await stoppedPayment(t);
  w.bind();
  w.signature();
  w.lease(leaseId);
  const grant = () => w.parts().grant(w.id);
  const admission = call => returning(w.opened.world, w.clock.now, call);
  const giveBack = call => admission(call).giveBackLease({ access: w.access(), address: w.buyer.address, leaseHash });
  const held = async () => {
    assert.throws(() => w.parts().closePayment(input), { code: 'payment_close_refused' });
    await assert.rejects(w.second.submit(), { code: 'unresolved_payment' });
    assert.ok(grant().expires_at > 0);
  };
  const input = await w.input();
  return { w, grant, admission, giveBack, input, held };
}
