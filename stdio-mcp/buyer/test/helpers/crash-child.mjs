// Buys once through the real server and ends itself with SIGKILL at one moment: node crash-child.mjs <moment> <file>. The moment is 'signature'
// (the order is signed), 'send' (the node took the order) or the state of a record of the order that has just been saved. The file gets what
// another world needs to open the same files.
import { writeFileSync } from 'node:fs';
import { mock } from 'node:test';
import { createFactoryWorld } from './factory-world.mjs';
import { atOrderRecord } from './journal-cuts.mjs';

const [moment, file] = process.argv.slice(2);
let world;
const leave = () => { writeFileSync(file, JSON.stringify(world.saved())); process.kill(process.pid, 'SIGKILL'); };
const CUTS = { signature: { onSigned: kind => { if (kind === 'transaction') leave(); } }, send: { onNode: event => { if (event === 'broadcastTx') leave(); } } };
world = await createFactoryWorld({ mock, after() {} }, { startAt: Date.now(), ...CUTS[moment] });
if (!CUTS[moment]) atOrderRecord(mock, moment, leave);
const call = await world.serverTools();
await call('dacs_buy', world.request);
