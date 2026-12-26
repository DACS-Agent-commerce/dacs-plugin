// What becomes of a payment that was sent when the seller gives no answer of its own to the payment command, through the real purchase factory and the
// client's own seller connector. Both purchase switches are open in this file.
process.env.NODE_ENV = 'test';
// This one comes before the world, whose own double of the whole connector then stays out.
await import('../helpers/seller-connector-hook.mjs');
const { paymentAnswerTest } = await import('../helpers/answered-purchase.mjs');

paymentAnswerTest("a server error without the seller's proof", () => ({ status: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"internal"}') }));
paymentAnswerTest('a closed connection', () => ({ close: true }));
// The client waits 15 seconds for the seller.
paymentAnswerTest('no answer in time', () => ({ hold: true }), { limit: 15_000 });
