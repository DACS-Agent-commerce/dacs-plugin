import assert from 'node:assert/strict';
import test from 'node:test';
import {isLimitRefusal} from '../../src/daily-limit.mjs';
import {resolvePurchase} from '../../src/resolve-purchase.mjs';
import {createPurchaseFactory} from '../../src/runtime.mjs';

const purchaseId = 'pur_' + 'a'.repeat(16);
const config = Object.freeze({chainRpcUrl: 'https://node.invalid', network: 'testnet'});

async function opening(error) {
  const events = [], lines = [];
  const answer = await resolvePurchase({
    args: [purchaseId], clock: {now: Date.now}, loadSettings: () => config,
    terminal: {acquire: () => ({write: line => lines.push(line.trim()), close: () => events.push('close')}),
      discardTerminalInput: assert.fail, readTerminalLine: assert.fail},
    createColdStatus: () => async id => { events.push(id); return {purchaseId: id}; },
    openPorts: async () => { events.push('open'); throw error; },
  });
  assert.deepEqual(events, [purchaseId, 'open', 'close']);
  assert.match(lines[0], /Opening runs the same checks/);
  return [answer, lines.at(-1)];
}

test('the factory identifies a daily limit refusal before opening records for repair', async () => {
  // A records-only opening with a configured cap skips this check, but the command also handles a factory that reports it.
  const factory = createPurchaseFactory(config, {recordsOnly: true, disconnect: new AbortController(), stopWithClient: page => page,
    fetchImpl: assert.fail, stepFeeCeilings: assert.fail});
  try {
    const error = await factory.get().then(assert.fail, reason => reason);
    assert.equal(error.code, 'purchase_limit_invalid');
    assert.equal(isLimitRefusal(error), true);
    assert.equal(factory.built(), false);
    assert.deepEqual(await opening(error), ['stopped', 'The daily limit check stopped this command. No records were opened for repair. (purchase_limit_invalid)']);
  } finally { await factory.close(); }
});

test('a matching code alone keeps the opening result uncertain', async () => {
  const error = Object.assign(Error('detail'), {code: 'purchase_limit_invalid'});
  assert.equal(isLimitRefusal(error), false);
  assert.deepEqual(await opening(error), ['check-again', 'Opening stopped. Earlier work may have completed. Close the app and check the records again. (purchase_limit_invalid)']);
});

test('the command checks the missing factory settings before asking for confirmation', async () => {
  for (const field of ['approvalOrigin', 'trustedNode']) {
    const error = Object.assign(Error('detail'), {code: 'purchase_composition_invalid', details: {field}});
    assert.deepEqual(await opening(error), ['stopped', 'This version cannot open the wallet yet. Nothing was changed. (purchase_composition_invalid)']);
  }
});
