# Known gaps

## A payment handed out without a grant

A native payment is handed out in three steps, each saved in a transaction of its own:

1. The server saves the event `payment_handout_marked` with a fresh id, only while the
   payment is not handed out yet.
2. The client saves the payment coordinates, the status `payment_handoff` and the event
   `payment_handoff`, once per purchase.
3. The server saves the relay capability together with the payment grant, for the
   payment that was marked with this id. Only then does the page get the payment.

A server with SDK purchases on that has no signed relay admission gives no payment out: it
answers `not_configured` before the client is asked. Any other server without that admission
saves no mark and no grant. Before it gives out a payment that an earlier run marked, it saves
`payment_handout_ungranted`, so that mark does not count any more. It gives nothing out once
the mark is closed.

| Saved | The signed lane reader says | What frees the wallet |
| --- | --- | --- |
| Mark, handout, grant | `unsigned` until a wallet request signs, then `signed` | The buyer's cancel, by the rules for a grant |
| Mark, handout, no grant | `unsigned`: no page got the payment | The buyer's cancel in the running server. It saves `payment_handout_closed` first, and the store then refuses a grant |
| Handout without a mark or after `payment_handout_ungranted`, no grant | `unknown` | Nothing here |

What is still missing:

- **A handout without a mark stays held for good.** It blocks this wallet's next purchase
  (`unresolved_payment`). Cancel, wallet report and a second `/approve` or `/handoff` do
  not free the wallet, end the purchase or issue a new capability or payment grant. The
  purchase page and the chat status show the outcome as unknown, never state that nothing
  was paid, and offer no action to pay again.
- **Another version of the server does not know the marks.** It never reads or writes
  them, because it does not open this database: the store holds triggers that name them,
  and a version with another schema refuses the file at startup with
  `purchase_state_schema_mismatch` and leaves it unchanged. There is no migration, in
  either direction.

## Cancelling a payment after a restart

Before signing, cancellation requires a grant signed by a wallet request that never got
a lease (`purchase-recovery.md`). A leased payment needs proof that its own transaction
failed on the chain. The buyer can ask for this check after startup readback finishes,
including for a reported hash whose last reading was unfinished.

The grant, saved signed copy, payer signature, wallet journal and recorded block result
must agree. An expired leased grant with a confirmed hash can outlive all its admissions
once the retention period has passed. Recovery saves the failure before updating the
wallet journal and ends the purchase once. The transaction fee may have been spent.

These payments stay held after a restart:

- **A payment without a grant**, also one with a mark, **and a grant that no wallet
  request signed.** In the running server the buyer's cancel can end both.
- **A payment with a claim in the wallet journal**, also when the claim has ended and no
  lease was saved. The client removes an ended claim only when it writes the next one of
  this wallet, which stays held.
- **A payment whose wallet has sent another transaction since.** The installed client
  also keeps a failed payment held if the payer nonce advanced by one. Recovery at that
  number requires explicit proof from the client that this failure used it.
- **A payment for which the client saved a cancellation of its own before the grant was
  closed.** Before signing, the closing action takes such an entry only on a closed grant.
  For a recorded failure, a retry can reuse a single matching entry for this purchase.
- **A payment with an unknown outcome.** A pending or missing result, a conflicting hash
  on this purchase or a verified settlement of the same hash on another purchase keeps
  the payment held.

## The close of a signed payment in the running server

The server hands each buyer session's purchase client a closing action, `closePayment`, that
finds only that session's own purchases. The installed
client does not call it yet, so while the server runs, a cancel of a payment that a wallet
request signed, and that nothing shows as failed, answers `payment_uncertain` and the wallet
stays held until a restart. What is missing is in the client:

- its cancel does not ask for the close when the lane reader answers `signed`;
- its wallet source has no cancellation that depends on that close, so a cancel before
  signing after a restart writes no entry in the wallet journal. The closed grant alone keeps
  this server from asking for a signature or sending the payment;
- it does not check the close again and record `payment_close_checked` in its own status
  transaction. The store refuses its cancellation of such a payment without that event;
- a client package with these three has to be installed.

## Cancels that the store does not end

The store ends a handed-out native payment as cancelled only with its proof. Where the
installed client would end one without that proof, the cancel answers `payment_uncertain`
with the sentence for a payment that is held. The purchase is saved as `payment_uncertain`
and keeps its wallet:

- **A signed payment that the wallet source refused, while another transaction of the wallet
  took its number.** The proof is the close of its grant, and nothing closes it in the
  running server (see above). After a restart the payer nonce is no longer the saved one, so
  it stays held.
- **A payment on which the hash of another failed transaction was reported.** The proof for a
  payment that failed on the chain is its own transaction: read back as failed, and the one
  that the payment's grant confirmed. The grant saves that hash once. A payment that this
  server broadcast settles when it lands and its own hash is reported. One that was not
  confirmed yet stays held, because after a report no confirmation is taken for it.
- **A payment that was confirmed and not broadcast.** It stays held, with or without a report,
  when it is not on the chain, and no cancel ends it. When it is on the chain, both
  `sessionChainReader` (`src/sdk/switch-on.mjs`, bound to the session wallet) and restart
  readback (`src/sdk/restart-readback.mjs`, bound to the purchase and wallet) pass
  `createConfirmedCopyReader` to `createDemosChainReader`. In restart readback, the wanted hash
  is the hash in the payment coordinates reported before the restart, or else the hash confirmed
  by the purchase's signed pay grant. A wallet journal lane record counts as this payment's copy
  only when its hash matches the wanted hash (or when neither hash is known), and when a wanted
  hash is known its own `devnet/native-transfer/<hash>` record must also exist. Otherwise, for a
  known wanted hash, the saved `payment_signed_copy_saved` copy is read through
  `createConfirmedCopyReader` and compared against the chain observation and full confirmed
  transaction body before verifying and settling once. A hash reported before the restart that
  differs from the confirmed hash finds no saved copy and settles nothing from it.
  In restart readback, `observeTransfer` always keeps `allowUnretained: false`; only
  `observePurchaseTransfer` sets `allowUnretained: true` on the saved-copy path (the installed
  client settles native Agreement payments through `observePurchaseTransfer`). In `sessionChainReader`, the saved copy is
  consulted only when the source omits `sourceDisposition`. When the source names its own
  `sourceDisposition` or the journal already holds the matching signed copy, the source keeps
  the first word. Missing, damaged, duplicated or mismatched copies stay held and unverified,
  and so does a payment whose including block has no recorded result yet (a node that does not
  report whether a block's result is recorded, per `resultRecorded` in
  `src/wallet/confirmed-payment-copy.mjs`, is taken at the inclusion of the payment). While another purchase
  with the same payer, nonce, payee and amount names the same hash, the session's reader settles
  neither; a restart reads the paid one by its own number.
  After a saved-copy settlement without a wallet journal record, the client's `recheck` advances
  to `payment-observed` and `nativePaymentEvidence.observeDemosTransfer` returns `included`; the
  following seller HTTP and `SettlementEvidence` readback is not exercised without a saved
  seller capability.

## A purchase whose wallet was linked again

A purchase keeps the wallet link it was prepared under. After a new link of the same wallet the
actions on it refuse with `recovery_generation_changed`, and so do `challenge`, `claim` and `pass`
of the Agreement CREATE. The cancel of a purchase that waits at no wallet and the plain check of the
delivery of a paid one pass, and so do the release of an ended purchase's unsent Agreement, the
buyer's No and the withdrawal of an approval (`purchase-recovery.md`). Two things don't ask for the
link: `agreement-create/resume`, and relay access that was already given out, which goes on until it
expires and checks the owner. Status and evidence stay readable. The server has no route that unlinks
a wallet. What is missing:

- **Going on with a payment that was handed out and is not verified.** No action on it passes. After
  the next start it is not read back from the chain, and the wallet stays held. A later way to end a
  wallet link must therefore refuse while a payment of that wallet is open: `payment_handoff`,
  `broadcast_reported` or `payment_uncertain`.
- **Going on after a readback that did not finish.** The recovery row then stays `recovering`. A later
  start reads the purchase again only under the same wallet link; under a new one its cancel and its
  delivery check refuse. A later way to end a wallet link must also refuse while such a row is there.

## Texts for an unknown outcome

Text shown to the buyer on the purchase page for an unknown outcome:

> It is not known whether your wallet signed or sent this payment. The purchase stays held. Do not start or pay it a second time. Keep your order number: `<id>`.

Text shown to the buyer in chat status tools (`get_purchase_status`, `verify_deal`):

> It is not known whether your wallet signed or sent this payment. The purchase stays held. Do not start or pay it a second time. Keep your order number: `<id>`.
