import * as clientNamespace from '@kynesyslabs/dacs-client';
import { RELAY_PHASES } from '../../src/wallet/relay-access.mjs';
import { createSignedLaneReader, createSignedRelayAdmission } from '../../src/wallet/signed-relay-admission.mjs';
import { emptyJournalOf } from './empty-journal.mjs';

/**
 * Builds the signed-relay admission over a test world's store and returns both the admission
 * (for createAgreementCreateRouter) and a mintRelay helper that mints a relay capability and
 * inserts the CREATE grant inside the active claim transaction.
 */
export function testCreateAdmission({ db, relayAccess, accounts, delivery, signedLane, gates, now }) {
  const admission = createSignedRelayAdmission({
    db, relayAccess, accounts, delivery,
    signedLane: signedLane ?? createSignedLaneReader({ db, now }),
    registeredNativeTransport: {},
    journalOf: emptyJournalOf,
    currentBinding: () => ({ current: true, binding: {} }),
    stopped: () => gates?.stopped?.() ?? false,
    recoveryHeld: id => gates?.recoveryHeld?.(id) ?? false,
    clientNamespace,
    feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS,
    now,
  });
  const mintRelay = (operationId, expiresAt) => {
    const relay = relayAccess.mint({ operationId, phases: RELAY_PHASES, expiresAt });
    admission.grantCreate({ operationId, relay, issuer: 'claim' });
    return relay;
  };
  return { admission, mintRelay };
}
