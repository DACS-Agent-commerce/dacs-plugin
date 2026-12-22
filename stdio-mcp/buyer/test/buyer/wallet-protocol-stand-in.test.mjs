import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import * as standIn from './wallet-protocol-stand-in.mjs';
import {loadWallet} from './wallet-protocol-stand-in-hook.mjs';

const source = name => new URL(`../../src/${name}`, import.meta.url);

test('the wallet stand-in is gone once the real protocol file exists', () => {
  assert.equal(existsSync(source('protocol.mjs')), false,
    'src/protocol.mjs exists: delete wallet-protocol-stand-in.mjs and its hook, and run the wallet tests against the real file');
});

test('the wallet stand-in holds only the two constants that wallet.mjs imports', () => {
  const imports = [...readFileSync(source('wallet.mjs'), 'utf8').matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/protocol\.mjs'/g)];
  assert.equal(imports.length, 1);
  assert.deepEqual(imports[0][1].split(',').map(name => name.trim()).sort(), ['FEE_CEILING_DEM', 'MAX_PRICE_OS']);
  assert.deepEqual({...standIn}, {FEE_CEILING_DEM: '0.3', MAX_PRICE_OS: 3_000_000_000n});
});

test('no module but wallet.mjs gets the wallet stand-in', async () => {
  await loadWallet();
  await assert.rejects(import('../../src/protocol.mjs'), {code: 'ERR_MODULE_NOT_FOUND'});
  await assert.rejects(import('../../src/listing.mjs'), {code: 'ERR_MODULE_NOT_FOUND'});
});
