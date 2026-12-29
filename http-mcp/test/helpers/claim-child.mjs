// A separate page worker. The parent chooses when both workers see the same deadline.
import { once } from 'node:events';
import { openDatabase } from '../../src/store/database.mjs';
import { createOperationStore } from '../../src/operations.mjs';
import { withPaymentReport } from '../../src/sdk/restart-readback.mjs';

const [path, id] = process.argv.slice(2), db = openDatabase(path);
process.send('ready');
const [at] = await once(process, 'message'), now = () => at;
const ops = createOperationStore({ db, handoffSecret: '-'.repeat(32), now });
await withPaymentReport(db, now, ops.get('buyer', id), async () => {
  process.send('report');
  await once(process, 'message');
});
db.close();
process.send('done');
process.disconnect();
