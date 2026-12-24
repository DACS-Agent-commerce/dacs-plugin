// The fee limits with another value in the client's export. It has a file, and so a process, of its own: the hook works only for modules that
// were not loaded before it.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import '../helpers/sdk-export-hook.mjs';
import {EIGHT_DEM, withSignedCreate} from '../helpers/saved-create.mjs';

const {PAID_WRITE_FEE_CEILING_OS: INSTALLED, setPaidWriteFeeCeiling} = await import('../fixtures/sdk-export-client.mjs');
const {networkFeeCeilingOs, stepFeeCeilings} = await import('../../src/fee-ceilings.mjs');

test('an installed fee limit that is malformed or not exactly the owner\'s limit refuses every step, and the right one works again', t => {
  t.after(() => setPaidWriteFeeCeiling(INSTALLED));
  const operation = withSignedCreate({id: 'one', terms: {buyer: {wallet: '0x' + 'b'.repeat(64)}}, state: {}}, EIGHT_DEM);
  const calls = {whole: () => networkFeeCeilingOs(), none: () => stepFeeCeilings({stages: []}), anchor: () => stepFeeCeilings({stages: ['anchor']}),
    payment: () => stepFeeCeilings({stages: ['payment'], priceOs: 7_000_000_000n, operation})};
  const both = limit => ({sessionCeilingOs: limit, passCeilingOs: limit}), answers = () => Object.values(calls).map(call => call());
  const right = ['18000000000', both('18000000000'), both('18000000000'), both('10000000000')];
  assert.equal(INSTALLED, '18000000000');
  assert.deepEqual(answers(), right);

  const malformed = [undefined, null, 18_000_000_000, 18_000_000_000n, true, {}, ['18000000000'], '', '0', ' 18000000000', '18000000000 ', '18000000000\n', '+18000000000', '-18000000000',
    '018000000000', '18000000000.0', '18000000000.5', '1.8e10', '18_000_000_000', '0x430E23400', '18000000000n'];
  // One OS less, one OS more and a much higher one.
  const another = ['17999999999', '18000000001', '50000000000'];
  for (const value of [...malformed, ...another]) {
    setPaidWriteFeeCeiling(value);
    for (const [name, call] of Object.entries(calls)) {
      assert.throws(call, {code: 'purchase_composition_invalid', message: 'purchase_composition_invalid', details: {field: 'feeCeilingOs'}}, `${name} with ${typeof value} ${String(value)}`);
    }
  }
  setPaidWriteFeeCeiling('18000000000');
  assert.deepEqual(answers(), right);
});
