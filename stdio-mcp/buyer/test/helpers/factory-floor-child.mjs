// A child of runtime.test.mjs: calls `get()` of a real purchase factory over the folder `dir`, under the reported Node version if one is given,
// and prints the answer, every touched path of that folder and the number of node requests.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const [dir, reported] = process.argv.slice(2);
const saved = [[process, 'version'], [process.versions, 'node']].map(([owner, name]) => [owner, name, Object.getOwnPropertyDescriptor(owner, name)]);
if (reported) {
  Object.defineProperty(process, 'version', { value: 'v' + reported, configurable: true });
  Object.defineProperty(process.versions, 'node', { value: reported, configurable: true });
}
const touched = [];
for (const method of ['openSync', 'readFileSync', 'writeFileSync', 'realpathSync', 'statSync', 'lstatSync', 'mkdirSync', 'readdirSync', 'existsSync']) {
  const original = fs[method];
  fs[method] = (path, ...args) => {
    if (String(path).startsWith(dir)) touched.push(method + ':' + String(path));
    return original(path, ...args);
  };
}
syncBuiltinESMExports();
const { createPurchaseFactory } = await import('../../src/runtime.mjs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { trustedNode } = await import('./enrollment-proof-fixture.mjs');
const config = Object.freeze({
  walletMode: 'keystore', stateDir: dir, keystorePath: dir + '/buyer.keystore', keystorePassphrase: 'TEST-floor-password', network: 'testnet',
  directoryOrigin: 'https://directory.invalid', chainRpcUrl: 'https://rpc.invalid/',
  expectedChainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, trustedNode,
  dailyCapOs: 100_000_000_000n, writesEnabled: true, recipientAllowlist: null, approvalOrigin: 'https://stdio.invalid',
});
let netCalls = 0;
const factory = createPurchaseFactory(config, {
  fetchImpl: async () => { netCalls++; throw Error('probe_reached_network'); },
  clock: { now: () => 1_700_000_000_000 }, disconnect: new AbortController(), stopWithClient: page => page,
  stepFeeCeilings: () => ({ sessionCeilingOs: '18000000000', passCeilingOs: '18000000000' }),
  exit: () => { throw Error('unexpected_exit'); },
});
const outcome = await factory.get().then(() => ({ ok: true }), ({ code, message }) => ({ code, message }));
await factory.close();
for (const [owner, name, descriptor] of saved) Object.defineProperty(owner, name, descriptor);
console.log(JSON.stringify({
  ...outcome, built: factory.built(), touched, netCalls,
  sqliteLoaded: process.moduleLoadList.some(entry => entry.includes('sqlite')),
}));
