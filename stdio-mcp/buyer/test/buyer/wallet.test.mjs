import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadWallet} from './wallet-protocol-stand-in-hook.mjs';

const {requirePurchaseRuntime} = await loadWallet();

test('Node floor precedes any purchase state access',()=>{
  for(const v of ['20.19.0','22.12.9']) assert.throws(()=>requirePurchaseRuntime(v),/22_13/);
  requirePurchaseRuntime('22.13.0');
});
