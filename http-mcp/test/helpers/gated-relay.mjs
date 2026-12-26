// The native relay router over the stores and the transport of signed-relay-world.mjs, with every wait in the hands of the test: the account
// proof of a named buyer is held until the test answers it, and the test holds the client's own connection fence to keep a call under way.
import http from 'node:http';
import express from 'express';
import { createWalletRpcRouter } from '../../src/portal/wallet-rpc.mjs';
import { RELAY_ACCESS_HEADER, RelayAccessError } from '../../src/wallet/relay-access.mjs';
import { PUBLIC_ORIGIN, recordingLogger } from './relay-world.mjs';
import { furtherBuyer } from './more-buyers.mjs';

/** Lets everything that waits for no event of the test go on. */
export async function turns(count = 25) { for (let index = 0; index < count; index += 1) await new Promise(setImmediate); }

/** Resolves once `check()` is true; the network of the test itself decides when. Rejects with `name` after twenty seconds. */
export async function until(name, check) {
  for (const end = Date.now() + 20_000; !check();) {
    if (Date.now() > end) throw new Error(`never came: ${name}`);
    await new Promise(setImmediate);
  }
}

/**
 * Mounts the router and sends every request of `s` to it. `buyer(id)` adds a buyer; `watch(id, relay)` names one that is there already.
 * `hold(id)` keeps that buyer's next account proofs open until `answer(id)`; `held(id)` says whether one is open and `asked(id)` counts them.
 * `left(id)` says whether a client left before its answer. `take(id)` hands the open proof itself to the test, which answers it by a call while later ones are held.
 * `clock.ahead` moves the router's clock alone. `fence(address)` takes the client's connection fence. `free()` gives back every fence and
 * answers every open proof; the world does so before it closes, so a failed test ends at once.
 */
export async function gatedRelay(s, { busyWaitMs = 60_000, isStopped = () => false } = {}) {
  const { w } = s, names = new Map(), counts = new Map(), holding = new Set(), open = new Map(), gone = new Set(), fences = new Set(), clock = { ahead: 0 }, logger = recordingLogger();
  function requestAccount(req, res) {
    const id = names.get(req.get(RELAY_ACCESS_HEADER));
    res.once('close', () => { if (!res.writableEnded) gone.add(id); });
    counts.set(id, (counts.get(id) ?? 0) + 1);
    return holding.has(id) ? new Promise(resolve => open.set(id, () => resolve('acct-relay'))) : 'acct-relay';
  }
  const server = http.createServer(express().use(createWalletRpcRouter({ config: { publicOrigin: PUBLIC_ORIGIN }, logger, relayAccess: w.relayAccess, requestAccount: async (req, res) => requestAccount(req, res),
    operations: w.ops, accounts: w.accounts, nativeProfile: {}, nativeTransportFor: async () => { throw new RelayAccessError(); }, signedAdmission: w.admission, signedTransport: w.nativeTransport,
    stoppedNow: isStopped, busyWaitMs, now: () => Date.now() + clock.ahead })));
  // A pause of the test does not end an idle connection.
  server.keepAliveTimeout = 0;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const answer = id => { const give = open.get(id); holding.delete(id); open.delete(id); give?.(); };
  async function free() {
    for (const id of new Set([...holding, ...open.keys()])) answer(id);
    for (const pending of [...fences]) { fences.delete(pending); try { await (await pending).release(); } catch { /* Given back already. */ } }
  }
  // The world closes what was opened last first.
  s.state.opened.push(async () => { await free(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); });
  w.origin = `http://127.0.0.1:${server.address().port}`;
  const watch = (id, relay) => { names.set(relay.capability, id); };
  return {
    clock, logger, watch, free, answer,
    buyer(id) { const made = furtherBuyer(s, id); watch(id, made.relay); return made; },
    take(id) { const give = open.get(id); open.delete(id); return give; },
    hold: id => holding.add(id), held: id => open.has(id), left: id => gone.has(id), asked: id => counts.get(id) ?? 0,
    fence(address) { const pending = w.owner.acquireConnectionFence({ address }); fences.add(pending); return pending; },
    release: (address, leaseId) => w.nativeTransport.walletBinding({ phase: 'release', address, leaseId }, {}),
  };
}
