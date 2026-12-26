// Buys once through the real purchase factory and ends itself with SIGKILL at one signature: node signature-child.mjs <moment> <file>. The moment is a
// message, by the name that the approval of the purchase gives it ('delegation', 'identity-presentation' or 'agreement-signature'): the process ends right
// after the wallet signed it and before that signature reaches the purchase. Or it is 'signed-order': the process ends inside the wallet's own lock, right
// after the signed order was saved. The file gets what another world needs to open the same files.
import { writeFileSync } from 'node:fs';
import { mock } from 'node:test';
import { createFactoryWorld } from './factory-world.mjs';
import { atOrderRecord } from './journal-cuts.mjs';
import { journalOf, movableClock } from './purchase-rows.mjs';

const [moment, file] = process.argv.slice(2);
movableClock({ mock });
let world = null;
const leave = () => { writeFileSync(file, JSON.stringify(world.saved())); process.kill(process.pid, 'SIGKILL'); };
world = await createFactoryWorld({ mock, after() {} }, { startAt: Date.now(), onSigned(signed) {
  // The approval has a record of a message from right before its signature on, so the first signature that finds the record is the one of this message.
  if (signed === 'message' && Object.values(journalOf(world).useIntents ?? {}).some(slots => `1:${moment}` in slots)) leave();
} });
if (moment === 'signed-order') atOrderRecord(mock, 'signed', leave);
await (await world.factory.get()).adapter.buy(world.request);
process.exit(1);
