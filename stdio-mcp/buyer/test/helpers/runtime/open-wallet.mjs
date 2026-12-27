import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const [module, dir, reported] = process.argv.slice(2);
if (reported) {
  Object.defineProperty(process, 'version', {value: 'v' + reported});
  Object.defineProperty(process.versions, 'node', {value: reported});
}
const touched = [], called = [];
for (const method of ['openSync', 'readFileSync', 'writeFileSync', 'realpathSync', 'statSync', 'lstatSync', 'mkdirSync', 'readdirSync', 'existsSync']) {
  const original = fs[method];
  fs[method] = (path, ...args) => {
    if (String(path).startsWith(dir)) touched.push(String(path));
    return original(path, ...args);
  };
}
syncBuiltinESMExports();
const {createKeystoreWalletActions} = await import(module);
const counted = Object.fromEntries(['admitTestnet', 'bindTestnet', 'settlementEvidence', 'loadKeystore', 'openWallet']
  .map(name => [name, () => { called.push(name); return {isVerifiedEvidence() {}, currentHistorySeq() {}}; }]));
const config = {network: 'testnet', writesEnabled: true, stateDir: dir, keystorePath: dir + '/buyer.keystore', dailyCapOs: 1n};
const outcome = await createKeystoreWalletActions({...counted, stateDir: dir, config})
  .then(actions => ({mode: actions.mode}), ({code, message}) => ({code, message}));
console.log(JSON.stringify({...outcome, touched, called}));
