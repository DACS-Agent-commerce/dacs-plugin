import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const {assertPurchaseRpcEndpoint, assertApprovedRpcEndpoint} = await import(process.env.RPC_BINDING), {assertDailyLimit} = await import(process.env.DAILY_LIMIT);
const touched = [], watch = (owner, label) => { for (const name of Object.keys(owner)) if (typeof owner[name] === 'function' && !/^[A-Z_]/.test(name)) owner[name] = () => { touched.push(label + name); }; };
const write = process.stdout.write.bind(process.stdout);
watch(fs, 'fs.'); watch(fs.promises, 'fs.promises.'); syncBuiltinESMExports();
Date.now = () => { touched.push('Date.now'); };
process.env = new Proxy({}, {get(_, name) { touched.push('env ' + String(name)); }, has() { touched.push('env'); return false; }});
globalThis.fetch = () => { touched.push('fetch'); };
for (const url of ['https://node.example.com', 'http://node.example.com', 'wss://node.example.com', '']) {
  try { assertPurchaseRpcEndpoint(url, {network: 'testnet'}); } catch {}
  try { assertApprovedRpcEndpoint(url, {network: 'testnet'}); } catch {}
}
for (const bad of [{stateDir: 'relative', keystorePath: '/none', dailyCapOs: 1n}, {stateDir: '/none', keystorePath: '', dailyCapOs: 1n}, {stateDir: '/none', keystorePath: '/none', dailyCapOs: undefined}]) {
  try { assertDailyLimit(bad, () => new Date(0)); } catch {}
}
write(JSON.stringify(touched));
