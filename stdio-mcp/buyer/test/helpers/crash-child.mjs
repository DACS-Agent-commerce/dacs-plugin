// Buys once through the real server and ends itself with SIGKILL at one moment: node crash-child.mjs <moment> <file>. The moment is 'signature'
// (the order is signed), 'send' (the node took the order) or the state of a record of the order that has just been saved. The file gets what
// another world needs to open the same files.
import { writeFileSync } from 'node:fs';
import { mock } from 'node:test';
import { createFactoryWorld } from './factory-world.mjs';
import { atOrderRecord } from './journal-cuts.mjs';

const [moment, file, elapsed] = process.argv.slice(2);
const realNow = performance.now.bind(performance);
let shift = 0;
if (elapsed) {
  mock.method(performance, 'now', () => realNow() + shift);
  atOrderRecord(mock, 'signed', () => { shift = Number(elapsed); });
}
let world;
const leave = () => { writeFileSync(file, JSON.stringify(world.saved())); process.kill(process.pid, 'SIGKILL'); };
const CUTS = { signature: { onSigned: kind => { if (kind === 'transaction') leave(); } }, send: { onNode: event => { if (event === 'broadcastTx') leave(); } } };
world = await createFactoryWorld({ mock, after() {} }, { startAt: Date.now(), ...CUTS[moment] });
if (!CUTS[moment]) atOrderRecord(mock, moment, leave);
const call = await world.serverTools();
const result = await call('dacs_buy', world.request);
const { status, outcome, code } = JSON.parse(result.content[0].text);
await world.closeServer();
await world.factory.close();
const records = (await world.records()).filter(row => row.kind === 'create').map(({ state, cause }) => [state, cause?.code].filter(Boolean).join(' '));
const completion = { moment, shift, status, code: outcome?.code ?? code, effects: world.effects(), records };
if (!elapsed) console.error('Purchase returned before the requested record', completion);
writeFileSync(file, JSON.stringify(completion));
