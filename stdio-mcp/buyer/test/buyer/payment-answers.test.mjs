// What the seller answers to the payment command after the payment was sent, through the real server parts, the real purchase factory and the client's own
// seller connector: answers that have a body. Both purchase switches are open in this file.
process.env.NODE_ENV = 'test';
// This one comes before the world, whose own double of the whole connector then stays out.
await import('../helpers/seller-connector-hook.mjs');
const { paymentAnswerTest } = await import('../helpers/answered-purchase.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_HEADER } = await import('@kynesyslabs/dacs/wire');

/** The answer with one changed byte in the seller's signature. */
function changeSignature(answer) {
  const proof = JSON.parse(Buffer.from(answer.headers[DACS_SELLER_HTTP_HEADER], 'base64url').toString('utf8')), signature = Buffer.from(proof.signature, 'base64url');
  signature[10] ^= 1;
  return { ...answer, headers: { ...answer.headers, [DACS_SELLER_HTTP_HEADER]: Buffer.from(canonicalize({ ...proof, signature: signature.toString('base64url') })).toString('base64url') } };
}

paymentAnswerTest('a good answer', own => own(), { isGood: true });
paymentAnswerTest('a changed signature', async own => changeSignature(await own()));
paymentAnswerTest('the signed answer to another request', (_own, { commitments }) => commitments);
paymentAnswerTest('broken JSON', async own => ({ ...await own(), body: Buffer.from('{"request":') }));
