// Every way in which a purchase gets its reserved amounts back without a payment, over one open payment world, and a copy of its folder.
import { chmodSync, cpSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LISTING_ID, settle } from './pay-world.mjs';

/**
 * Try each release of purchase `id` once, one after the other: the cleanup of a Start, the lane's release of an unsent Start, the release of a
 * claimed order record, the readback of both stages, a repeat of the purchase, a new one of the same Listing and one of another Listing. The
 * last three also end what is overdue. It resolves `{code, value, details}` of each.
 */
export async function tryEveryRelease(world, id) {
  const { approval1 } = await world.saved(id), locked = work => settle(world.journal.withLock(work)), scope = { purchaseId: id, operationId: id };
  return {
    cleanup: await settle(world.payDriverPorts.resumeStartStage({ ...scope, stage: 'cleanup' })),
    unsentStart: await locked(owner => world.lane.releaseUnsentStart(owner, { ...scope, bindingClosedRevision: approval1?.closedRevision ?? 0 })),
    claimedOrder: await locked(owner => world.reconciliation.release(owner, id)),
    readback: await locked(owner => world.reconciliation.run(owner, { purchaseId: id })),
    repeat: await world.buy(LISTING_ID),
    another: await world.buy(LISTING_ID, { newPurchase: true }),
    elsewhere: await world.buy('second-report'),
  };
}

/** A private copy of a saved folder without the locks of its closed world. */
export function copyHome(t, from) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pay-release-')));
  cpSync(from, home, { recursive: true, filter: file => !/(?:^|\/)holders(?:\/|$)|(\.lock|lease|\.wal|\.shm)$/i.test(file) });
  const close = folder => {
    chmodSync(folder, 0o700);
    for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) close(join(folder, entry.name));
  };
  close(home);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
