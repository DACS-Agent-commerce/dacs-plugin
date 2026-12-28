// The failed transaction is in block 1 and its result is committed in the next block.
export function failureProof(txHash, txNonce = 1) {
  return { txHash, txStatus: 'failed', blockNumber: 1, resultCommittedInBlock: 2,
    nonceFence: txNonce - 1, txNonce, usedByFailure: false };
}

/** Append the check on a plain database connection, as ops.record does for a purchase. */
export function saveFailureCheck(db, id, at, proof) {
  db.prepare(`INSERT INTO operation_events (operation_id, seq, at, type, data)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, 'payment_failure_checked', ? FROM operation_events WHERE operation_id=?`)
    .run(id, at, JSON.stringify(proof), id);
}
