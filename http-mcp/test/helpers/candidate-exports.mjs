const [CLIENT_NAMES, NODE_WALLET_NAMES, JOURNAL_NAMES, CORE_NAMES] = JSON.parse(process.argv[2]);
const client = await import('@kynesyslabs/dacs-client');
const nodeWallet = await import('@kynesyslabs/dacs-client/node-wallet');
const journal = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const core = await import('@kynesyslabs/dacs');
const { createRequire } = await import('node:module');
const absent = (entry, names) => names.filter((name) => entry[name] === undefined);
const missing = [...absent(client, CLIENT_NAMES), ...absent(nodeWallet, NODE_WALLET_NAMES),
  ...absent(journal, JOURNAL_NAMES), ...absent(core, CORE_NAMES)];
let sqlite = 'absent';
try { createRequire(import.meta.url).resolve('better-sqlite3'); sqlite = 'resolves'; } catch { /* not installed */ }
console.log(JSON.stringify({ missing, sqlite }));
