// Child process worker for multi-process Pay tests (33w-21, 33w-24, 33w-30) on a shared keystore folder.
// Runs the shipped adapter and Pay driver via pay-world.mjs and reports JSON results on stdout.
import { existsSync, writeFileSync } from 'node:fs';
import { createPayWorld, LISTING_ID } from './pay-world.mjs';

const args = JSON.parse(process.argv[2]);
const { home, mode, purchaseId, priceOs, deadlineAt, listingId = LISTING_ID, newPurchase = false, readyFile, goFile, allowAnchorHold = true } = args;

const noopT = {
  after() {},
  mock: { method(obj, name, fn) { obj[name] = fn; } },
};

const waitFile = async path => {
  while (!existsSync(path)) await new Promise(r => setTimeout(r, 25));
};

let world = null;
try {
  world = await createPayWorld(noopT, {
    home,
    allowAnchorHold,
    answer: async page => {
      if (mode === 'hold-at-approval2' && page.kind === 'pay-approval') {
        if (readyFile) writeFileSync(readyFile, 'ready');
        if (goFile) await waitFile(goFile);
      }
      return 'approve';
    },
  });

  const progress = () => ({
    questions: world.pages.filter(page => page.kind === 'pay-approval').length,
    payments: world.pages.filter(page => page.kind === 'payment').length,
    signatures: world.rig.counts().signatures,
    broadcasts: world.node.broadcasts,
  });
  if (mode === 'kill-after-claim') {
    world.on('guard.claimPreparedWrite', async (run, owner, input) => {
      const out = await run();
      if (input.kind === 'payment') {
        if (readyFile) writeFileSync(readyFile, JSON.stringify({ revision: out.revision, ...progress() }));
        process.kill(process.pid, 'SIGKILL');
      }
      return out;
    });
  }

  if (mode === 'kill-after-send') {
    world.on('service.reportWalletResult', async () => {
      if (readyFile) writeFileSync(readyFile, JSON.stringify(progress()));
      process.kill(process.pid, 'SIGKILL');
    });
  }

  let result;
  if (mode === 'start') {
    const anchored = await world.startAnchored(listingId, { newPurchase });
    result = {
      id: anchored.id,
      priceOs: String(anchored.priceOs),
      deadlineAt: anchored.deadlineAt,
      code: anchored.startRes.code,
      status: anchored.operation?.status ?? null,
    };
  } else if (mode === 'buy') {
    const res = await world.buy(listingId, { newPurchase });
    result = {
      code: res.code,
      details: res.details ?? null,
      message: res.message ?? null,
      purchaseId: res.value?.purchaseId ?? null,
      status: res.value?.status ?? null,
      pages: world.pages.length,
      reservations: world.count('lane.reserveForPurchase'),
      broadcasts: world.node.broadcasts,
      signatures: world.rig.counts().signatures,
    };
  } else if (mode === 'pay' || mode === 'hold-at-approval2' || mode === 'kill-after-claim' || mode === 'kill-after-send') {
    const res = await world.pay({ id: purchaseId, priceOs: BigInt(priceOs), deadlineAt });
    result = {
      code: res.code,
      outcomeCode: res.value?.outcome?.code ?? null,
      status: res.value?.status ?? null,
      payPages: world.pages.filter(p => p.kind === 'pay-approval' || p.kind === 'payment').length,
      paymentPages: world.pages.filter(p => p.kind === 'payment').length,
      broadcasts: world.node.broadcasts,
      signatures: world.rig.counts().signatures,
      guardEvents: world.readers.history(purchaseId).filter(e => e.type === 'protocol_native_wallet_guard_issued').length,
    };
  } else if (mode === 'sdk-cancel') {
    const res = await world.service.cancel({ accountId: world.accountId, operationId: purchaseId });
    const saved = await world.saved(purchaseId);
    result = {
      cancelled: res.cancelled,
      status: res.operation.status,
      entryPayment: saved.entry?.payment ?? null,
      active: saved.active,
      held: saved.held,
    };
  }
  await world.close();
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(0);
} catch (error) {
  await world?.close().catch(() => {});
  process.stdout.write(JSON.stringify({
    code: error?.code ?? error?.name ?? 'error',
    message: error?.message ?? String(error),
    pages: world?.pages.length ?? 0,
    broadcasts: world?.node.broadcasts ?? 0,
    signatures: world?.rig.counts().signatures ?? 0,
  }) + '\n');
  process.exit(0);
}
