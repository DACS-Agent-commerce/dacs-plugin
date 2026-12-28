import { createPayWorld, LISTING_ID, openFromTemplate } from './pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');

const order = (n, payment = 'paid') => ({
  operationId: 'pur_' + String(n).padStart(16, '0'), listingId: LISTING_ID, version: n, payment,
  paidAt: new Date(Date.UTC(2026, 0, n)).toISOString(), txHash: 'a'.repeat(64),
});
const first = order(1), second = order(2, 'unknown'), third = order(3, 'mismatch');
const ids = orders => orders.map(row => row.operationId);
const changed = openPaidOrders => new OperationError('open_paid_order', 'open_paid_order', { openPaidOrders });
const unseen = () => new OperationError('open_paid_order_unknown', 'private store detail');
const questions = world => world.pages.filter(page => page.html?.includes('Open orders'));
const messages = world => world.argsOf('wallet.request').filter(([r]) => r.method === 'sign').map(([r]) => r.params[0]);

/** The client owns the list and the saved acknowledgement for each purchase. */
async function setup(t, open, answer, options = {}) {
  const client = { open, saved: new Map(), calls: [], ...options.client };
  const serviceMethods = {
    async acknowledgePaidOrders(args) {
      const { operationId, operationIds } = args;
      client.calls.push(args);
      if (client.open === null) throw unseen();
      if (JSON.stringify(operationIds) !== JSON.stringify(ids(client.open))) throw changed(client.open);
      client.saved.set(operationId, [...operationIds]);
    },
  };
  const settings = { serviceMethods, answer: page => answer?.(page, client) ?? 'approve' };
  const { world, anchored } = options.template ? await openFromTemplate(t, options.template, settings)
    : { world: await createPayWorld(t, { home: options.home, startAt: options.startAt, ...settings }) };
  world.on('service.prepare', async run => {
    if (client.open === null) throw unseen();
    return { ...await run(), openPaidOrders: client.open };
  });
  for (const step of ['agreementPlan', 'agreementSubmit', 'issueApprovalChallenge', 'approve', 'prepareHandoff']) {
    world.on('service.' + step, async (run, { operationId }) => {
      if (client.open === null) throw unseen();
      if (ids(client.open).some(id => !client.saved.get(operationId)?.includes(id))) throw changed(client.open);
      return run();
    });
  }
  return { world, client, anchored, tools: createPurchaseTools(world.buyer) };
}

export { first, second, third, order, ids, messages, questions, setup };
