// What a server that has just started says about an ended purchase whose order record is saved as never sent, before and after it opened its
// purchase part. The factory, the client and the server are the real ones. Only the node, the Directory and the seller are doubles.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { createFactoryWorld, observed } from '../helpers/factory-world.mjs';
import { unknownDispatchText, unsentText } from '../helpers/start-answers.mjs';

const { TP1_APPROVED_IDENTITY_RECORD: record } = await import('@kynesyslabs/dacs/wire');
const { KEPT } = await import('../../src/outcomes.mjs');

for (const [name, hasProof] of [
  ['a server that has just started says that an order record is not known yet until its purchase part has checked the wallet history', true],
  ['a server that has just started keeps saying that an order record is not known when it was closed without a saved proof', false],
]) test(name, async t => {
  // The second page asks about the order record. After it the client reads the height once more, before the wallet takes the request.
  let isShown = false;
  const w = await createFactoryWorld(t, { answer: ({ number }) => { isShown ||= number === 2; return 'approve'; },
    chain: name => isShown && name === 'getLastBlockNumber' ? new Response('', { status: 503 }) : null });
  const asking = call => async (name, input) => JSON.parse((await call(name, input)).content[0].text), first = asking(await w.serverTools()), { purchaseId } = await first('dacs_buy', w.request);
  const notSent = `${unsentText(purchaseId)} ${KEPT}`, unchecked = unknownDispatchText(purchaseId) + ' ' + KEPT;
  const status = async ask => { const { status: state, message } = await ask('dacs_purchase_status', { purchaseId }); return [state, message]; };
  assert.deepEqual(await status(first), ['cancelled', notSent]);
  const { readers, durableJournal: { journalId }, walletIdentity: { address } } = observed.calls.createRecoveryReaders.at(-1).args[0];
  const { nativeAddress } = readers.history(purchaseId).find(({ type }) => type === 'protocol_wallet_anchor_claimed').data;
  await w.closeServer();
  // The first server closed the approval of the order record after its last look at the wallet history, with its proof that the key was never called.
  const file = `${w.keystorePath}.purchases.json`, journal = JSON.parse(readFileSync(file, 'utf8')), slot = journal.useIntents[purchaseId]['1:anchor-create'];
  const { bindingHash, requestHash, originalRequestHash } = slot;
  assert.deepEqual([slot.writeState, slot.closed, slot.unsigned], ['unsent', true, { purchaseId, bindingHash, requestHash, originalRequestHash,
    storageAddress: nativeAddress, wallet: address, walletJournalId: journalId, network: record.network, chainIdentity: record.chainIdentity }]);
  // An older version closed it without that proof.
  if (!hasProof) {
    delete slot.unsigned;
    writeFileSync(file, JSON.stringify(journal));
  }
  const next = asking(await w.serverTools()), sent = w.effects();
  assert.deepEqual(await status(next), ['cancelled', unchecked]);
  assert.deepEqual(w.effects(), sent);
  // A repeat opens the purchase part, which reads every purchase back first.
  const checked = hasProof ? notSent : unchecked;
  assert.equal((await next('dacs_buy', { purchaseId })).message, checked);
  assert.deepEqual(await status(next), ['cancelled', checked]);
  assert.deepEqual(w.reserved().map(({ stage, released }) => [stage, released]).sort(), [['anchor', false], ['payment', false]]);
  assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);
});
