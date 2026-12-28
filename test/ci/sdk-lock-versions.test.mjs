import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const folders = ['http-mcp', 'http-mcp/wallet-build', 'stdio-mcp', 'stdio-mcp/buyer'];

// Each column corresponds to one lock above. A null means the path is absent.
const all = version => folders.map(() => version);
const router = ['8.23.0', '8.22.0', '8.22.0', '8.22.0'];
const nested = ['8.13.0', null, '8.13.0', '8.13.0'];
const versions = {
  'node_modules/protobufjs': all('7.6.6'),
  'node_modules/@confio/ics23/node_modules/protobufjs': all('6.11.6'),
  'node_modules/ws': all('7.5.13'),
  'node_modules/@ethersproject/providers/node_modules/ws': all('8.18.0'),
  'node_modules/@pancakeswap/sdk/node_modules/ws': all('8.18.3'),
  'node_modules/@pancakeswap/smart-router/node_modules/ws': nested,
  'node_modules/@pancakeswap/swap-sdk-evm/node_modules/ws': all('8.18.3'),
  'node_modules/@pancakeswap/tokens/node_modules/ws': nested,
  'node_modules/@pancakeswap/v2-sdk/node_modules/ws': all('8.18.3'),
  'node_modules/@pancakeswap/v3-sdk/node_modules/ws': nested,
  'node_modules/@viaprotocol/router-sdk/node_modules/ws': router,
  'node_modules/@xrplf/isomorphic/node_modules/ws': router,
  'node_modules/engine.io-client/node_modules/ws': all('8.21.3'),
  'node_modules/eth-lib/node_modules/ws': all('3.3.3'),
  'node_modules/ethers/node_modules/ws': all('8.21.0'),
  'node_modules/rpc-websockets/node_modules/ws': router,
  'node_modules/rubic-sdk/node_modules/viem/node_modules/ws': nested,
  'node_modules/rubic-sdk/node_modules/ws': router,
  'node_modules/viem/node_modules/ws': ['8.21.0', '8.13.0', null, null],
  'node_modules/web3-providers-ws/node_modules/ws': router,
};

test('the four plugin locks retain the reviewed ws and protobufjs versions at every path', () => {
  for (const [index, folder] of folders.entries()) {
    const { packages } = JSON.parse(readFileSync(new URL(`../../${folder}/package-lock.json`, import.meta.url), 'utf8'));
    const actual = Object.fromEntries(Object.entries(packages)
      .filter(([path]) => /(?:^|\/)node_modules\/(ws|protobufjs)$/.test(path))
      .map(([path, entry]) => [path, entry.version]));
    const expected = Object.fromEntries(Object.entries(versions)
      .filter(([, values]) => values[index] !== null)
      .map(([path, values]) => [path, values[index]]));
    assert.deepEqual(actual, expected, folder);
  }
});
