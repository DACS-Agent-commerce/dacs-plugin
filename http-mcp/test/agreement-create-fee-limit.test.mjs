// The page's wallet keeps the fee limit that the server hands out with an Agreement CREATE. The page's gate, wallet session and
// journal are the shipped ones over the app's real routes; only the node is scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectDriver, EmbeddedWalletError } from './helpers/create-journal-driver.mjs';

const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { createAgreementCreateJournal } = await import('../public/portal/agreement-create-journal.mjs');
const { boundedJson } = await import('../public/portal/embedded-wallet/bounded-http.mjs');

// One DEM of gas and a network fee of 5 DEM. The start keeps room for the payment's fee too, so its own 18 DEM are not reached.
const NETWORK_FEE_DEM = 5, FEES_OS = 6_000_000_000n;

/** The page's wallet asked once for the CREATE of a purchase whose saved limit is `limitOs`: `{ d, id, answer, limit, puts, phases, signatures }`. */
async function sendAt(t, limitOs) {
  const d = await createDirectDriver(t, { networkFee: NETWORK_FEE_DEM });
  const { id, token, claimed, requestText, feeCeilingOs: limit } = await d.seedAndClaim({ feeCeilingOs: String(limitOs), approvedCeilingOs: PAID_WRITE_FEE_CEILING_OS });
  // The claim that fetched the request is signed already; only what the wallet signs for the CREATE itself counts below.
  const claimSignatures = d.innerSignCalls.length;
  const adapter = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability, boundedJson });
  const binding = d.session.bindCreateJournal(d.gate.fenceJournal(adapter, EmbeddedWalletError), id);
  let answer;
  try {
    adapter.useLane(binding.lane);
    d.session.setRelayAccess(claimed.relayAccess.capability);
    d.gate.expectAgreementCreate();
    answer = await d.gate.coverCreate(d.session).request({ method: 'sendTransaction', params: [JSON.parse(requestText)], effect: { operationId: id } }, { feeCeilingOs: limit });
  } finally {
    binding.unbind();
  }
  const phases = d.relayRequests.filter(({ body }) => body).map(({ body }) => JSON.parse(body)).map(({ method, phase, params }) => (method === 'execute' ? params[0].extra : phase)).filter(Boolean);
  return { d, id, answer, limit, puts: d.journalRequests.filter(({ op }) => op === 'put').length, phases, signatures: d.innerSignCalls.length - claimSignatures };
}

test('the browser wallet signs an Agreement CREATE once at its limit, and one OS above it signs and sends nothing', async (t) => {
  const equal = await sendAt(t, FEES_OS);
  assert.equal(equal.limit, String(FEES_OS), 'the wallet gets the limit that the server saved');
  assert.equal(equal.answer.success, true, JSON.stringify(equal.answer));
  assert.deepEqual([equal.d.signEvents.length, equal.d.node.confirms.length, equal.d.node.broadcasts.length, equal.d.node.applied.size], [1, 1, 1, 1]);

  const above = await sendAt(t, FEES_OS - 1n);
  assert.equal(above.limit, String(FEES_OS - 1n));
  assert.deepEqual([above.answer.success, above.answer.error?.code], [false, 'fee_limit_exceeded'], JSON.stringify(above.answer));
  assert.deepEqual([above.answer.data?.feesOs, above.answer.data?.feeLimitOs], [String(FEES_OS), String(FEES_OS - 1n)]);
  assert.deepEqual([above.d.signEvents.length, above.signatures,above.d.node.confirms.length, above.d.node.broadcasts.length, above.d.node.applied.size], [0, 0, 0, 0, 0]);
  assert.equal(above.puts, 0, 'no signed step is saved');
  for (const phase of ['signature', 'confirmTx', 'broadcast', 'broadcastTx']) assert.ok(!above.phases.includes(phase), phase);
  const { ops, coordinates } = above.d.h.app.services;
  assert.deepEqual([ops.get(above.d.accountId, above.id).status, coordinates.get(above.id) ?? null], ['agreement_pending', null], 'no payment is offered');
});
