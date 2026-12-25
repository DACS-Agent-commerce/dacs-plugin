// A second process over the folder of a payment world. With `cut` it pays and ends at that step of the payment. Without one it tries every
// release of the purchase and writes one line of JSON: `{code}` when its world does not open, or the answers and what is reserved afterwards.
import { createPayWorld } from './pay-world.mjs';
import { tryEveryRelease } from './pay-release.mjs';

const { home, startAt, cut, purchaseId, priceOs, deadlineAt } = JSON.parse(process.argv[2]);
const print = value => process.stdout.write(JSON.stringify(value) + '\n');
/** End this process at once. Nothing after the call runs. */
const leave = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };
let world = null;
try {
  world = await createPayWorld({ after() {}, mock: { method(target, name, replacement) { target[name] = replacement; } } }, { home, startAt, allowAnchorHold: true });
  if (cut) {
    let isClaimed = false;
    world.on('guard.claimPreparedWrite', async (run, _owner, { kind }) => {
      const claimed = await run();
      if (kind === 'payment') { isClaimed = true; if (cut === 'claimed') await leave(); }
      return claimed;
    });
    world.node.onCall = ({ extra }) => isClaimed && extra === { signed: 'confirmTx', unanswered: 'broadcastTx' }[cut] ? leave() : undefined;
    world.on('service.reportWalletResult', run => cut === 'sent' ? leave() : run());
    await world.pay({ id: purchaseId, priceOs: BigInt(priceOs), deadlineAt });
    throw new Error(`the payment went past the step ${cut}`);
  }
  const answers = await tryEveryRelease(world, purchaseId), { held, active, entry } = await world.saved(purchaseId), { signatures, broadcasts } = world.effects();
  print({ code: null, answers: Object.fromEntries(Object.entries(answers).map(([name, { code, details }]) => [name, { code, blockingPurchaseId: details?.blockingPurchaseId ?? null }])),
    held, active, payment: entry?.payment ?? null, signatures, broadcasts });
} catch (error) { print({ code: error?.code ?? String(error?.message) }); }
await world?.close().catch(() => {});
process.exit(0);
