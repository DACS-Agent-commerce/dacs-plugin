// Child process for payment crash cuts: kills itself with SIGKILL at the requested native payment moment.
// Usage: node pay-crash-child.mjs <moment> <homeDir> <purchaseId> <priceOs> <deadlineAt> <startAt> <outFile>
import { writeFileSync } from 'node:fs';
import { mock } from 'node:test';
import { atWalletRecord, createPayBarrierWorld } from './pay-barrier-world.mjs';

const [moment, home, purchaseId, priceOs, deadlineAt, startAt, outFile] = process.argv.slice(2);
let world = null;

const leave = () => {
  writeFileSync(outFile, JSON.stringify({
    moment,
    signed: { messages: world.sigs.messages, transactions: world.sigs.transactions, given: world.sigs.given },
    node: { confirms: world.node.confirms, broadcasts: world.node.broadcasts },
    effects: world.effects(),
  }));
  process.kill(process.pid, 'SIGKILL');
};

const cuts = {
  signature: { onSigned: kind => { if (kind === 'transaction') leave(); } },
  send: { onNode: event => { if (event === 'broadcastTx') leave(); } },
};

world = await createPayBarrierWorld(
  { mock, after() {} },
  { home, startAt: Number(startAt), allowAnchorHold: true, ...cuts[moment] },
);
if (!cuts[moment]) atWalletRecord(mock, 'native', moment, leave);
await world.pay({ id: purchaseId, priceOs: BigInt(priceOs), deadlineAt: Number(deadlineAt) });
writeFileSync(outFile, JSON.stringify({ moment, reached: false, effects: world.effects() }));
await world.close();
