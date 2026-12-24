// A child of purchase-settings.test.mjs. It loads the settings module, then notes and refuses every file and network call,
// parses each environment of TEST_CASES and prints what came of it.
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';

const touched = [];
const watch = (owner, label) => {
  for (const name of Object.keys(owner)) {
    if (typeof owner[name] === 'function' && !/^[A-Z_]/.test(name)) {
      owner[name] = (...args) => { touched.push(label + name + ':' + String(args[0] ?? '')); throw Error('fs_blocked'); };
    }
  }
};
const write = process.stdout.write.bind(process.stdout), cases = JSON.parse(process.env.TEST_CASES);
const {purchaseToolsConfig, standaloneSettings} = await import('../../src/purchase-settings.mjs');
watch(fs, 'fs.'); watch(fs.promises, 'fs.promises.'); syncBuiltinESMExports();
globalThis.fetch = () => { touched.push('fetch'); throw Error('fetch_blocked'); };
const results = cases.map(env => {
  try {
    const {walletMode, approvalOrigin, keystorePassphraseFile} = purchaseToolsConfig(standaloneSettings(env));
    return {threw: false, walletMode, approvalOrigin, keystorePassphraseFile};
  } catch (error) { return {threw: true, code: error.code, message: error.message}; }
});
write(JSON.stringify({touched, results, sqliteLoaded: process.moduleLoadList.some(entry => entry.includes('sqlite'))}));
