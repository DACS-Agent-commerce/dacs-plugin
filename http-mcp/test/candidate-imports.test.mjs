import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory } from '../scripts/candidate-imports.mjs';

const root = '@kynesyslabs/dacs-client';
for (const name of ['createPurchaseService', 'createProtocolPurchases', 'PAID_WRITE_FEE_CEILING_OS']) {
  test(`the import inventory classifies the client namespace member ${name} once per candidate`, async () => {
    const key = root + '#' + name;
    for (const available of [true, false]) {
      const result = await inventory(entry => entry === root && available ? { [name]: true } : {});
      assert.deepEqual(result.present.filter(item => item === key), available ? [key] : []);
      assert.deepEqual(result.absent.filter(item => item === key), available ? [] : [key]);
    }
  });
}
