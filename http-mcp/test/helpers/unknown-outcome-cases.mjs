// Ways a testnet-tp1 payment or Agreement CREATE can end without a clear outcome after its confirm request went out.
// The wallet tests and the page tests arrange them the same way, so the page is shown the wallet's own answers.
const write = (kind) => (rows) => rows[0]?.kind === kind;
const failSave = (w, kind) => w.indexedDB.abortAt(write(kind), new Error('the disk is full'));
const confirmReply = (w, reply) => { w.reply = (extra, answer) => (extra === 'confirmTx' ? reply(answer) : undefined); };
const changed = (change) => (w) => confirmReply(w, (answer) => { change(answer.response.data); return Response.json(answer); });
const reset = () => { throw new TypeError('connection reset'); };
// Stops the wallet from the first stop read after the lane's newest record is `kind`.
const stopAfter = (w, kind) => { w.onStop = () => { if (w.rows().at(-1)?.kind === kind) w.stopped = true; }; };
const claim = (w, answer) => { w.phase = (phase) => (phase === 'broadcast' ? answer() : undefined); };

/** Makes every history read fail once the lane's record `kind` is being saved, or without one its last broadcast record. */
export function loseHistory(w, kind) {
  const { match, error } = w.indexedDB.abortRule ?? { match: () => false };
  const last = kind ? write(kind) : (rows) => /^broadcast-(withheld|unknown)$/.test(rows[0]?.kind);
  w.indexedDB.abortAt((rows) => { if (last(rows)) w.indexedDB.failReads(); return match(rows); }, error);
}

/**
 * One row per point where the wallet saves a record after the confirm request went out: the record whose save fails,
 * what happened to the requests, the requests that left, and the cause the answer names. `arrange(w)` sets it up on a
 * `transactionWallet`. A CREATE has three more, for its own journal.
 */
export const FAILED_SAVES = [
  { point: 'the confirmation was accepted', kind: 'confirm-acknowledged', posts: ['confirmTx'], cause: 'eb_persist_failed' },
  { point: 'the confirmation answer was lost', kind: 'confirm-unknown', posts: ['confirmTx'], cause: 'eb_persist_failed', also: (w) => confirmReply(w, reset) },
  { point: 'the node refused the confirmation', kind: 'confirm-unknown', posts: ['confirmTx'], cause: 'eb_persist_failed', also: changed((data) => { data.valid = false; }) },
  { point: 'a stop held the confirmed transaction', kind: 'signed-held', posts: ['confirmTx'], cause: 'eb_persist_failed', also: (w) => stopAfter(w, 'confirm-acknowledged') },
  { point: 'the broadcast was about to start', kind: 'broadcast-started', posts: ['confirmTx'], cause: 'eb_persist_failed' },
  { point: 'the relay refused the broadcast claim', kind: 'broadcast-withheld', posts: ['confirmTx'], cause: 'eb_persist_failed',
    also: (w) => claim(w, () => Response.json({ error: 'relay_access_denied' }, { status: 403 })) },
  { point: 'a stop refused the broadcast claim', kind: 'broadcast-withheld', posts: ['confirmTx'], cause: 'eb_persist_failed', also: (w) => stopAfter(w, 'broadcast-started') },
  // The runtime reports the stop as an unanswered broadcast, which came before the failed save.
  { point: 'a stop withheld the claimed broadcast', kind: 'broadcast-withheld', posts: ['confirmTx'], also: (w) => claim(w, () => { w.stopped = true; }) },
  { point: 'the broadcast was accepted', kind: 'broadcast-acknowledged', posts: ['confirmTx', 'broadcastTx'], cause: 'eb_persist_failed' },
  { point: 'the broadcast answer was lost', kind: 'broadcast-unknown', posts: ['confirmTx', 'broadcastTx'], also: (w) => { w.lost = true; } },
].map(({ kind, also, ...row }) => ({ ...row, saved: kind, arrange(w) { also?.(w); failSave(w, kind); } }));

const failPut = (stage) => (w) => {
  const { put } = w.journal;
  w.journal.put = (key, row) => { if (row.stage === stage) throw new Error('the journal is full'); return put(key, row); };
};
/** The points where a CREATE's own journal entry cannot be saved, or is not read back as it was written. */
export const FAILED_JOURNAL_SAVES = [
  { point: 'the CREATE could not be journalled as issued', posts: ['confirmTx'], arrange: failPut('broadcast-started') },
  { point: 'the issued CREATE was not read back exactly', posts: ['confirmTx'], cause: 'journal_error',
    arrange(w) { const { get } = w.journal; w.journal.get = (key) => { const row = get(key); return row && { ...row, nonce: row.nonce + 1 }; }; } },
  { point: 'the accepted CREATE could not be journalled', posts: ['confirmTx', 'broadcastTx'], arrange: failPut('broadcast-accepted') },
];

/** Confirmation answers that say nothing certain, and answers that refuse or change the signed transaction. */
export const UNCLEAR_CONFIRMATIONS = {
  'a 200 reply holding result 500 and valid false': (w) => confirmReply(w, () => Response.json({ result: 500, response: { data: { valid: false } } })),
  'a 200 reply holding a text for result 500': (w) => confirmReply(w, () => Response.json({ result: 500, response: 'failed' })),
  'a lost reply': (w) => confirmReply(w, reset),
  'a malformed reply': (w) => confirmReply(w, () => new Response('{"result":')),
  'a refused authentication': (w) => confirmReply(w, () => Response.json({ error: 'wallet_auth_replayed' }, { status: 409 })),
  'a confirmation the server had already taken': (w) => confirmReply(w, () => Response.json({ error: 'signed_relay_already_forwarded' }, { status: 403 })),
  'a lost reply and then an unreadable history': (w) => { confirmReply(w, reset); loseHistory(w, 'confirm-unknown'); },
};
export const REFUSED_CONFIRMATIONS = {
  'a [Confirm] refusal': changed((data) => { data.valid = false; data.message = 'node text'; }),
  'another transaction hash': changed((data) => { data.transaction.hash = 'c'.repeat(64); }),
  'another amount': changed((data) => { data.transaction.content.amount = '1'; }),
  'another fee': changed((data) => { data.transaction.content.transaction_fee.rpc_fee = '99999999999'; }),
  'other bytes for the same transaction': changed((data) => { data.transaction.extra = true; }),
};

/** The server answers that it had already taken this broadcast. */
export const takenBroadcast = (w) => { w.reply = (extra) => (extra === 'broadcastTx' ? Response.json({ error: 'signed_relay_already_forwarded' }, { status: 403 }) : undefined); };

/** `[name, arrange]` of every way above that a payment can end, and of a relay code the wallet does not know. */
export const UNKNOWN_PAYMENTS = [
  ...Object.entries({ ...UNCLEAR_CONFIRMATIONS, ...REFUSED_CONFIRMATIONS }),
  ...FAILED_SAVES.flatMap(({ point, saved, arrange }) => [[point, arrange], [point + ', with an unreadable history', (w) => { arrange(w); loseHistory(w, saved); }]]),
  ['the server had already taken the broadcast', takenBroadcast],
  ['the relay refused the claim with an unknown code', (w) => claim(w, () => Response.json({ error: 'eb_made_up' }, { status: 403 }))],
];
