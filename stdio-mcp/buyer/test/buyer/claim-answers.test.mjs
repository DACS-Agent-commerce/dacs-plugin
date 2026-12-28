import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { newHome } from '../helpers/unsent-anchor.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

const { recordWalletJournalIdentity } = await import('../../src/journal.mjs');
const { createBuyerServer, createBuyerServerFromEnv } = await import('../../src/server.mjs');
const older = {
  code: 'purchase_files_older',
  message: 'These purchase files are older than the last ones used here or cannot be verified. The payment outcome is unknown. The wallet and amounts stay held. Put back the latest copy of the purchase files and their matching state.',
};
const failed = {
  code: 'purchase_claim_mark_failed',
  message: 'The purchase claim could not be saved and checked. This write was not signed or sent.',
};

async function open(t) {
  const home = newHome(t), stateDir = join(home, 'state');
  const world = await createPayWorld(t, { home, ports: () => ({ stateDir }) });
  await world.journal.withLock(owner => recordWalletJournalIdentity(world.journal, owner, world.durableJournal.journalId));
  return { world, stateDir };
}

const tools = (t, buyer) => connectTools(t, createBuyerServer({ buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail }));

function expectRefusal(result, refusal) {
  expectResult(result, refusal, true);
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(refusal) }]);
}

test('cold status and a saved repeat under a daily limit check the wallet mark on every read', async t => {
  const { world, stateDir } = await open(t);
  let before;
  world.on('guard.claimPreparedWrite', run => {
    before = readFileSync(world.journalFile);
    return run();
  });
  const start = await world.startAnchored();
  assert.equal(start.startRes.code, null);
  const asked = { purchaseId: start.id };
  await world.close();
  const current = readFileSync(world.journalFile);
  assert.ok(before && !before.equals(current));

  const server = await createBuyerServerFromEnv({
    DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_NETWORK: 'testnet',
    DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: world.keystorePath, DEMOS_DAILY_CAP_DEM: 'invalid',
    DEMOS_RPC_URL: 'https://rpc.example.invalid/', DACS_DIRECTORY_ORIGIN: 'https://directory.example.invalid',
  }, { runtimeDeps: { fetchImpl: assert.fail } });
  const call = await connectTools(t, server);
  const status = await call('dacs_purchase_status', asked);
  assert.equal(status.structuredContent.purchaseId, start.id);
  const { verified, ...saved } = status.structuredContent;
  assert.equal(verified, false);
  expectResult(await call('dacs_buy', asked), saved);
  const fresh = { ...world.requestOf(), new_purchase: true };
  const limit = await call('dacs_buy', fresh);
  assert.equal(limit.isError, true);
  assert.equal(limit.structuredContent.code, 'purchase_limit_invalid');

  writeFileSync(world.journalFile, before);
  for (const [name, args] of [['dacs_purchase_status', asked], ['dacs_buy', asked], ['dacs_buy', world.requestOf()]]) {
    await t.test(name + (args.purchaseId ? ' by ID' : ' by listing'), async () => {
      expectRefusal(await call(name, args), older);
    });
  }
  assert.deepEqual(await call('dacs_buy', fresh), limit);
  assert.deepEqual(readFileSync(world.journalFile), before);
  writeFileSync(world.journalFile, current);
  assert.deepEqual(await call('dacs_purchase_status', asked), status);
  expectResult(await call('dacs_buy', asked), saved);
});

test('the purchase tool describes an unsaved claim and keeps both reservations', async t => {
  const { world, stateDir } = await open(t), aside = join(world.home, 'aside');
  const call = await tools(t, world.buyer);
  let atClaim;
  world.on('guard.claimPreparedWrite', async run => {
    const saved = await run();
    atClaim = world.effects();
    renameSync(stateDir, aside);
    return saved;
  });
  const result = await call('dacs_buy', world.requestOf());
  assert.ok(atClaim);
  renameSync(aside, stateDir);
  const after = world.effects();
  for (const key of ['signatures', 'sends', 'confirms', 'broadcasts']) assert.equal(after[key], atClaim[key], key);
  assert.deepEqual((await world.saved(world.newest().id)).held, ['anchor', 'payment']);
  expectRefusal(result, failed);
});

for (const refusal of [older, failed]) test('only local refusals give the fixed text for ' + refusal.code, async t => {
  const asked = { purchaseId: 'pur_' + 'a'.repeat(16) };
  const call = await tools(t, {
    buy: assert.fail,
    resume() { throw Object.assign(Error(refusal.message), refusal, { answerClass: 'refused' }); },
    status() { throw Object.assign(Error(refusal.message), refusal, { details: { status: 409 } }); },
  });
  for (const tool of ['dacs_buy', 'dacs_purchase_status']) {
    expectRefusal(await call(tool, asked), { code: 'buyer_operation_refused' });
  }
  const view = await tools(t, {
    buy: assert.fail, resume: assert.fail,
    status: () => ({ ...asked, outcome: { class: 'refused', code: refusal.code, transportInvoked: true }, message: refusal.message }),
  });
  const answer = await view('dacs_purchase_status', asked);
  assert.equal(answer.structuredContent.purchaseId, asked.purchaseId);
  assert.notEqual(answer.structuredContent.message, refusal.message);
  assert.notEqual(JSON.parse(answer.content[0].text).message, refusal.message);
});
