import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createPayWorld, LISTING_ID } from '../helpers/pay-world.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { purchaseLabels } = await import('../../src/page.mjs');

async function tools(t, world) {
  const { getListing } = world.options;
  const server = createBuyerServer({ buyer: world.buyer, getListing, directoryClient: { search: assert.fail }, projectListing: assert.fail });
  const [host, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'buyer-test', version: '1' }, { capabilities: { elicitation: { form: {} } } });
  let prompts = 0;
  client.setRequestHandler(ElicitRequestSchema, () => { prompts++; return { action: 'decline' }; });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(host);
  await client.connect(peer);
  return async more => {
    const reply = await client.callTool({ name: 'dacs_buy', arguments: world.requestOf(LISTING_ID, more) }, undefined, { timeout: 500_000 });
    assert.equal(prompts, 0);
    return reply.structuredContent;
  };
}

function watchLeases(events, failAt) {
  let number = 0;
  return ({ terminal }) => ({ terminal: {
    acquire() {
      const current = ++number;
      events.push(['open', current]);
      if (failAt === current) throw new Error('terminal unavailable');
      const lease = terminal.acquire();
      return {
        write(link) { lease.write(link); events.push(['write', current]); },
        close() { lease.close(); events.push(['close', current]); },
      };
    },
  } });
}

test('A purchase through the server waits for each terminal write and local decision before its wallet call', async t => {
  const events = [], snapshots = [];
  const world = await createPayWorld(t, {
    ports: watchLeases(events),
    answer(page, w) {
      events.push(['answer', page.kind]);
      snapshots.push([page.kind, w.count('adapter.walletFor'), w.count('wallet.request'), w.count('guard.claimPreparedWrite'),
        w.count('wallet.authorizePaidWrite'), w.count('service.nativePaymentLane'), w.node.broadcasts]);
      return 'approve';
    },
  });
  const buy = await tools(t, world);
  let ready = false, bare;
  world.on('guard.expect', async (run, owner, input) => {
    const value = await run();
    if (input.kind === 'approval-proof') ready = true;
    return value;
  });
  world.on('wallet.request', async (run, request) => {
    if (request.method !== 'sign' || !world.count('guard.recordApproval2')) return run();
    events.push(['proof', ready]);
    const signed = await run();
    bare = signed.data.signature;
    return signed;
  });
  world.on('service.nativePaymentLane', run => { events.push(['lane']); return run(); });
  const first = await buy();
  assert.equal(first.status, 'settled_verified');
  assert.deepEqual(snapshots, [
    ['start', 0, 0, 0, 0, 0, 0], ['anchor', 1, 4, 0, 0, 0, 0],
    ['pay-approval', 1, 4, 1, 0, 0, 1], ['payment', 2, 5, 1, 0, 0, 1],
  ]);
  const lease = (id, kind) => [['open', id], ['write', id], ['answer', kind], ['close', id]];
  assert.deepEqual(events, [...lease(1, 'start'), ...lease(2, 'anchor'), ...lease(3, 'pay-approval'), ['proof', true], ...lease(4, 'payment'), ['lane']]);
  const question = world.pages[2], op = world.readers.operation(first.purchaseId);
  const rows = new Map(question.card.rows);
  assert.equal(rows.get('Listing'), LISTING_ID + ' v1');
  assert.equal(rows.get('Network'), purchaseLabels(op).network);
  assert.equal(rows.get('Signing deadline'), `Sign before ${new Date(question.expiresAt).toISOString()}. Later approvals cannot be used.`);
  const proof = world.argsOf('guard.expect').find(([, input]) => input.kind === 'approval-proof')[1];
  assert.equal(proof.walletRequest.address, world.address);
  assert.deepEqual(world.argsOf('wallet.request')[4][0], { method: 'sign', params: [proof.walletRequest.message] });
  assert.match(bare, /^[0-9a-f]{128}$/i);
  assert.equal(world.argsOf('service.approve')[0][0].signature, '0x' + bare);
  const trace = ['protocol.assertSellerReceiptReservation', 'lane.checkBudget', 'lane.rolloverIfDue', 'service.issueApprovalChallenge', 'guard.recordApproval2'];
  assert.deepEqual(world.names(...trace), [trace[0], trace[1], trace[2], trace[1], trace[3], trace[4]]);
  assert.equal(world.count('service.nativePaymentLane'), 1);
  assert.equal(world.node.broadcasts, 2);
});

for (const at of [1, 3, 4]) {
  test(`An unavailable terminal for decision ${at} leaves later wallet work unopened`, async t => {
    const events = [];
    const world = await createPayWorld(t, { ports: watchLeases(events, at) });
    const buy = await tools(t, world);
    const result = await buy();
    if (at === 1) assert.equal(result.code, 'approval_terminal_unavailable');
    assert.deepEqual(events.at(-1), ['open', at]);
    assert.equal(events.filter(([action]) => action === 'close').length, at - 1);
    assert.equal(world.pages.length, at - 1);
    assert.equal(world.count('adapter.walletFor'), at === 1 ? 0 : at - 2);
    assert.equal(world.count('service.approve'), at === 4 ? 1 : 0);
    assert.equal(world.count('wallet.authorizePaidWrite'), 0);
    assert.equal(world.count('service.nativePaymentLane'), 0);
    assert.equal(world.node.broadcasts, at === 1 ? 0 : 1);
  });
}

test('The registered buy tool repeats a declined order after restart and starts another only on request', async t => {
  const first = await createPayWorld(t, { answer: () => 'deny' });
  const denied = await (await tools(t, first))();
  assert.equal(denied.outcome.code, 'approval_declined');
  assert.equal(first.node.broadcasts, 0);
  await first.close();
  const world = await createPayWorld(t, { home: first.home });
  const buy = await tools(t, world);
  const repeat = async () => {
    const before = world.effects(), total = world.ledger.spentToday();
    for (const args of [{}, { new_purchase: false }]) assert.equal((await buy(args)).purchaseId, denied.purchaseId);
    assert.deepEqual(world.effects(), before);
    assert.equal(world.ledger.spentToday(), total);
  };
  await repeat();
  const fresh = await buy({ new_purchase: true });
  assert.notEqual(fresh.purchaseId, denied.purchaseId);
  assert.equal(fresh.status, 'settled_verified');
  assert.equal(world.count('lane.reserveForPurchase'), 1);
  assert.equal(world.node.broadcasts, 2);
  await repeat();
});
