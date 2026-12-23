import { deliveryWorld, installedBridge, recordWalletCalls } from '../helpers/create-delivery-world.mjs';
import { TEST_FEE_LIMIT } from '../helpers/fee-limits.mjs';
import { bridgeReads, openHeldTransport } from '../helpers/relay-world.mjs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';

const { path, journalPath, wallet, input } = JSON.parse(process.argv[2]);
const world = deliveryWorld({ path, seed: false, wallet: { address: wallet } });
const calls = recordWalletCalls(world.delivery);
const held = await openHeldTransport({ readNode: bridgeReads });
const journal = openDurableWalletJournal({ path: journalPath, mode: 'create' });
const put = journal.put.bind(journal);
journal.put = async (key, record) => {
  const stored = await put(key, record);
  if (record.stage !== 'handoff-issued') return stored;
  // The client's handoff is on disk and the wallet request has not started. Block here until the parent kills this process.
  process.send({ requests: calls.length, journalId: journal.journalId, key });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
await installedBridge(world, held, 'purchase', journal).anchor(input, TEST_FEE_LIMIT.feeCeilingOs);
throw new Error('the handoff was not recorded');
