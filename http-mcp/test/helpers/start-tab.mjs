// One browser tab with its own wallet and gate on the world of installed-start-world.mjs: a click on Start runs the page's own steps
// over the world's real routes. Several tabs of one purchase can run side by side.
//
// Import ./lift-purchase-hold.mjs and installed-start-world.mjs before this module.
import { sha256Hex } from '@kynesyslabs/dacs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../../public/portal/seller-session-delegation.mjs';
import { ebSign, ebTransmit } from '../../public/portal/embedded-wallet/effect-boundary.mjs';
import { sellerTextLine } from '../../public/portal/seller-text.mjs';
import { createIntentGate } from '../../public/portal-intent/gate.mjs';
import { runStart } from '../../public/portal-intent/start-flow.mjs';
import { createWorld } from './effect-boundary-doubles.mjs';

/**
 * Opens a tab on `w`. `asked` counts what the wallet was asked to sign, by purpose; `posts` holds the routes the Start asked, in order, and
 * `reads` the routes it asked through the page's own request function. `before[route]` runs once, before the next request to that route;
 * what it throws is the page's answer. `after[route]` runs once with the answer, before the page has it.
 */
export function openTab(w) {
  const { purchase, buyer, clock } = w, tab = { asked: {}, posts: [], reads: [], logs: [], before: {}, after: {} };
  const once = async (from, route, given) => { const then = from[route]; delete from[route]; await then?.(given); };
  async function request(route, body) {
    await once(tab.before, route, body);
    const { http: status, ...json } = await w.post(route, body);
    await once(tab.after, route, json);
    return { status, json };
  }
  const routeOf = path => path.split(`/portal/api/purchase/${purchase.id}/`)[1];
  const gate = createIntentGate({ approve: async () => true, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: clock.now });
  gate.attach({ isLocked: () => false, getPublicAccount: () => ({ address: buyer.address }), async request({ method, params: [given], effect }) {
    if (method === 'readEffectHistory') return { success: true, data: { lane: given.lane, identity: null, hash: null, records: [] } };
    tab.asked[effect.purpose] = (tab.asked[effect.purpose] ?? 0) + 1;
    if (await gate.approve({ method, address: buyer.address, message: given }) !== true) return { success: false, error: { code: 'user_rejected' } };
    const boundary = createWorld({ operationId: effect.operationId, lane: JSON.stringify(['msg', effect.operationId, effect.purpose, sha256Hex(given)]) }), signature = new Uint8Array(buyer.signBytes(given));
    boundary.checks.approval = () => effect.approval();
    const { outcomes: [outcome] } = await boundary.runPass({ approvalRevision: effect.approvalRevision, sign: handle => ebSign(async () => signature, handle)(),
      stages: [{ name: 'dispatch', send: (handle, bytes) => ebTransmit(value => effect.submit(Buffer.from(value).toString('hex')), handle)(bytes) }] });
    return outcome?.state === 'acknowledged' ? { success: true, data: { signature: Buffer.from(signature).toString('hex'), type: 'ed25519', address: buyer.address, submitted: outcome.result } }
      : { success: false, error: { code: 'dispatch_not_acknowledged' } };
  } });
  return Object.assign(tab, {
    /** How often this tab's wallet was asked for the Agreement signature. */
    agreements: () => tab.asked.agreement ?? 0,
    /** A click on Start with every step after it. `with_` takes the place of the page's own functions. */
    start: (with_ = {}) => runStart({ id: purchase.id, token: purchase.token, address: buyer.address, gate, origin: 'http://127.0.0.1', sdk: true, sellerTextLine, now: clock.now, wait: async () => {},
      stage5: async ({ view }) => view, log: (text) => tab.logs.push(text),
      async api(path, body) {
        const route = routeOf(path);
        tab.reads.push(route);
        const { status, json } = await request(route, body);
        if (status !== 200) throw Object.assign(new Error(json.message), { code: json.error, status });
        return json;
      },
      async boundedJson(path, options) {
        const route = routeOf(path), body = JSON.parse(options.body);
        tab.posts.push(route);
        const reply = await request(route, body);
        if (options.accept(reply.json, { status: reply.status }) !== true) throw Object.assign(new Error('TEST the answer has another shape'), { code: 'bounded_shape', status: reply.status });
        return reply;
      }, ...with_ }),
  });
}
