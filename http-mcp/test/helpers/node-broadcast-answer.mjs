/**
 * A node's answer to a broadcast of `transaction` that it took. `extra` names the transaction by the hash it was sent
 * with; `response` is a message for a native transfer and null for a storage program.
 */
export const nodeTook = ({ hash, content }) => ({
  result: 200,
  response: content.type === 'native' ? { message: 'Transaction applied, waiting for confirmation' } : null,
  require_reply: false,
  extra: { confirmationBlock: 43, lastBlockNumber: 42, published: true, hash, disposition: 'mempool' },
});
