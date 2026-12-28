# Purchase readback after restart

With SDK purchases on, preparing a purchase saves the operation and its recovery
row in one transaction, or neither. The row reserves the Start and Agreement
CREATE delivery ids. Preparing signs and sends nothing. Preparing again with the
same key answers the saved purchase and writes no row.

The app keeps one recovery row per purchase in its database. Only `prepare`
writes one; every later action reads it and refuses without it.
It binds the account, wallet, wallet link challenge and startup binding.
The binding covers the profile, approved record digest, endpoint and transport
authority. Reconnecting to the same endpoint can change the connection id.
The delivery id stays fixed. The Start id follows a successful delivery rebind.

## What startup reads

Startup holds every unfinished purchase before serving requests. It compares
the saved context and ids, then reads local event summaries and the retained
wallet journal lane. It never signs, sends, confirms or resumes the purchase.
The log event `purchase_recovery_readback` describes local records only.
Even a finished lane records only the presence of a receipt and an observation.

An `active` row reserves the ids. A `recovering` row records the start of
readback. A `recovered` row records its completion. Startup repeats readback
for all three states. A `terminal` row is final and excluded from recovery.
A paid purchase awaiting a countersignature still needs action. Settlement
requires protocol terms, completion and buyer copy readback to become final.
A cancelled purchase stays eligible for readback because payment may arrive late.

## Holds

A held purchase remains read-back-only, with eight exceptions. A purchase whose payment
the server verifies after the restart leaves the hold (see the last section). One whose node or settings were
changed keeps it, and once its payment is verified the check of its delivery passes (same section). The unsent Agreement
plan of an ended purchase is released when the server's delivery record proves
that no wallet fetched it, also after a restart, and also after a changed wallet
link while no payment was handed out. While buying is open, the buyer's No, or the end of its time,
also ends an open held purchase when no wallet fetched its Agreement request.
The buyer can also withdraw the approval of a held purchase, which only saves
the withdrawal. From the chat (`cancel_wallet_handoff`), behind the purchase hold,
a buyer can cancel a held purchase whose saved state is exactly what `prepare`
leaves, or whose handed-out payment stopped before signing or has a proven failure on
the chain (see the section on the cancel after a restart).
While buying is open, a buyer can also end a held purchase whose Agreement order record is saved and
read back, the seller committed, and no payment was handed out, from the chat (`cancel_wallet_handoff`)
or with No on its page (same section).
And after a new link of the same wallet two actions pass, as without a hold
(see the section on a new wallet link). None of these signs anything with a wallet or sends anything
to the chain. The check of a paid purchase may ask the seller for the delivery (same section).
There is no operator release.
While the constant purchase hold (`src/sdk/purchase-hold.mjs`) is set, purchase
actions after `prepare`, payment relay grant issuance, and Agreement CREATE `claim` and `pass`
refuse with `purchase_path_held` (409 on the portal) before `recovery_held`,
unless an earlier check refuses (see `SWITCHES.md`), and signed native relay phases return 403 `relay_access_denied`
(logging `purchase_path_held` as the phase refusal cause, or
`native_wallet_binding_held` or `native_wallet_rpc_held` when signed admission
did not start). Once the purchase path is open, purchase actions and
Agreement CREATE `claim` and `pass` refuse a held purchase with `recovery_held`,
while signed native relay phases (logging `recovery_held` as the phase refusal
cause) and signed relay grants return 403 `relay_access_denied` instead. A hold's
cause can be `recovery_readback_only`,
`recovery_row_missing`, a startup binding failure, or a readback refusal.
Changed details give `recovery_account_changed`, `recovery_wallet_changed`,
`recovery_generation_changed`, `recovery_ids_changed` or `recovery_binding_changed`.
The Agreement CREATE steps `challenge`, `claim` and `pass` compare the wallet link too: once the
wallet was linked again they refuse with `recovery_generation_changed` (409), and a hold answers first.
A journal lane that cannot be read gives no other cause: the readback logs its stage as `unreadable`, and
the log event `purchase_recovery_lane_unreadable` names the purchase and the code of the error, never its text. A stale revision gives
`recovery_conflict`. Before gate installation, actions refuse with `recovery_gate_missing`.

## After a new link of the same wallet

A purchase keeps the wallet link it was prepared under. When the same wallet is linked to the same account again,
the recovery row and the present state differ in that link and in nothing else. Two actions then pass while the row is
`active` or `recovered` and the ids of the delivery and its Start are the reserved ones, also on a held purchase whose
hold names only the restart (`recovery_readback_only`) or the new link (`recovery_generation_changed`). Three other ways
that end a purchase or belong to its end do not depend on the link and keep their own rules (see Holds): the release of the
unsent Agreement plan of an ended purchase, while no payment was handed out; the buyer's No on the page, or the end of the
purchase's time, while no wallet fetched its Agreement request; and the withdrawal of an approval, which only saves the
withdrawal. Every other purchase action refuses with `recovery_generation_changed`, or `recovery_held` after a restart.
The two actions are

- the buyer's cancel, while nothing of the purchase waits at a wallet. The status is `agreement_pending`,
  `awaiting_approval` or `approved`, and no payment coordinates, payment grant, event of a handed-out payment or
  wallet report is saved. The delivery record of the Agreement CREATE is complete and shows no request, one that no
  wallet fetched and that has no relay grant, or one that is read back: the saved stage is `seller-committed` and the
  receipt of the CREATE is saved. A field that is missing or cannot be read refuses, and after a restart the
  purchase's own saved pause does too. The general row of a stop refuses nothing by itself. This is read when the cancel is asked for and again when the purchase client reads
  the purchase, in the tick in which the client saves the end (`src/sdk/unissued-purchase.mjs`). In between, the open
  mark of a payment handout is closed, as in every cancel that goes to the client, so a handout that is still on its
  way gets no grant.
- the plain check of the delivery (`protocol/recheck` without `resume`) of a paid purchase, whose payment is verified.

A resume (`resume: true`, with or without a suspension id) and an attach (`verifyDeal` with `attachOnly`, which the page's
automatic check and the delivery start after a restart use) are refused like every other action. They change nothing, and a
saved pause stays. The plain check waits for a saved pause as always (`writes_suspended`), so the delivery of a paused purchase
under a new link is not checked. On a held purchase an attach goes to the passive reader instead of the gate: it answers
`readback_only` from the saved records, does not read the payment from the chain, writes and sends nothing and ends no pause.
The readback after a restart saves a proven payment under the new link too. When it ends the hold of a purchase whose wallet was
linked again since, it leaves the delivery to the plain check of the page and logs the refusal once, at level info. Only a click
that resumes asks for the link, right before the save: under a new link it saves nothing and ends no pause.

Neither changes the recovery row or a hold. For a purchase whose payment was handed out and is not verified no action passes: it
stays as it is, and its page and its status answer from the saved records. The next start gives its hold the cause
`recovery_generation_changed`, and from then on its payment is not read back from the chain. A purchase that was held with
`recovery_readback_only` before its wallet was linked again is still read back until the next start.

The plain check signs nothing with the wallet and sends nothing to the chain. It reads the node, and it may ask the seller
for the delivery: one HTTPS request with the hash of the payment, the capability that the seller issued for the session and
the delegation that the wallet signed when the session began. This server adds no signature; the seller signs its answer.
The seller is asked while no final delivery is saved, with a new request as long as its answer is that the delivery is
pending, and only within the time of the purchase's approval and over the node connection that the approval was given on.
A restart opens a new connection. From then on, with or without a new link, a check asks the seller nothing: an answer saved
before the restart is read back from the chain and the delivery saved, and without one the purchase stays paid with no
delivery saved. Once the delivery and the signed records it was read from are saved, a check reads the chain and asks the
seller for nothing. While one of those records is missing, a check may ask for it, a limited number of times.

## Cancel after a restart

The cancel can end four kinds of purchase: one that is only prepared, one whose order is recorded and
the price was not paid or handed out, and one whose handed-out payment stopped before signing or
failed on the chain (all below). For the first it reads the saved state in the transaction that cancels.
It passes only when

- the hold cause is `recovery_readback_only`, and the recovery row is there, `recovered`, with the
  same account, wallet, wallet link and startup binding;
- the stop file is not set, and no pause of this purchase is saved. A saved one refuses with `writes_suspended`: the
  purchase page shows where the purchase stands, and No there ends it only while that button is shown and no wallet has
  fetched the Agreement request;
- the purchase is `agreement_pending` at the stage `identity`, its saved state has only the members
  `prepare` saves, no write attempt, and its only event is `created`;
- no approval, claimed challenge or challenge that names the purchase, Agreement CREATE delivery,
  payment coordinates, wallet report, relay capability or signed relay grant is saved for it;
- its job id is known, and the wallet journal is readable and holds no record that names the job id
  or the purchase.

Anything else refuses with `recovery_held`, says why and writes nothing: a later step, an input that is
missing or unreadable, a challenge whose binding cannot be read. A signed identity or session, a claimed
challenge and an approved purchase therefore refuse. The buyer approves only after the Agreement is on
the chain, so an approved purchase is never cancelled as a prepared purchase; it can only be cancelled
under the recorded-order rules below.

The journal is a database of its own. The cancel reads it, and cancels, under the purchase's Agreement
lock of the journal (`plugin/agreement/<purchase id>`). The client holds that lock for a whole Agreement
submission and reads the purchase again once it has it. So a plan is written before the cancel reads the
journal, which then sees it, or never, because the submission finds the purchase cancelled. A lock that
stays taken refuses.

The cancel also marks the approval withdrawn and the recovery row `terminal`. Only its own answer says
that nothing was signed. Asked again, the cancel answers that the purchase is already cancelled and
changes nothing of it; in the running server it may still close the open mark of a payment handout or
finish a wallet release that is due. After another restart the cancelled purchase is held again. Even
at a new node address, repeating the cancel lifts that hold when the account, wallet and link match,
no transaction hash was reported, and the saved withdrawal, final cancellation event and terminal row show this restart cancel.
The repeat reads these records without opening a new payment or changing the saved purchase.

A purchase that an ordinary cancel ended says the same when it is asked again, with or without a new
wallet link or a restart, and its hold stays (`src/sdk/repeated-cancel.mjs`). The status is read before
the pause, so a paused purchase gives this answer too, and its pause stays saved. For a purchase that
ended in another way, such as the buyer's No on the page, the hold stays. A reported hash needs
the saved failure proof below for a repeat to lift the restart hold.

### A recorded order whose price was not paid

A purchase at `awaiting_approval` or `approved` whose Agreement order record is already on the chain
and committed by the seller is cancelled after a restart, from the chat (`cancel_wallet_handoff`) or
with No on its page (`page: 'agreement'`), only when, under the purchase's Agreement lock and the
wallet's native lane lock, all of this holds (`src/sdk/restart-readback.mjs`):

- the hold cause is `recovery_readback_only`, the recovery row is `recovered` with the same account,
  wallet, wallet link and startup binding, the stop file is not set, and no pause of this purchase is
  saved;
- the saved stage is `seller-committed`, `nativePaymentLaneIssued` is false, no payment event is
  recorded, the `anchorReceipt` is `finalized` and `established` for this wallet, its delivery row is
  `claimed` with matching account, wallet, terms hash and request hash, and `unissuedPurchase` passes
  (no payment coordinates, payment grant, payment-capable relay capability, wallet report or payment
  lane state other than unsigned);
- the locked lane matches the purchase's native wallet lane, and the wallet journal is readable and
  contains:
  - exactly one complete `eb/` CREATE record set for this order (including `confirm-acknowledged` and
    `dispatch-acknowledged`), and no signed `eb/` row of a kind other than `create` or `native`;
  - matching `devnet/native-transfer/<hash>` and `devnet/native-wallet` rows for the order record;
  - any `sr2/wallet/` record at the wallet's lane and any `sr2/adapter/` record matching this order
    showing the finished CREATE (with `amount` `0` or `'0'`);
  - no `eb/` native signed transfer or `devnet/transfer-claims/` claim without a readable whole-number
    nonce, with a nonce equal to or higher than the order record's nonce, or naming this order (older
    resolved transfers and claims with a numeric nonce below the order record's nonce, including to
    the same seller and price, are allowed);
  - no `devnet/native-` row of this wallet that is unresolved, lacks a readable whole-number nonce,
    has a nonce equal to or higher than the order record's nonce, or names this order;
  - no other record naming the purchase, job id or order record hash.

In one database transaction the cancel withdraws any approval, closes any open handout mark, deletes
relay capabilities, transitions the purchase to `cancelled` with `RECORDED_ORDER_CANCEL_REASON`, and
marks the recovery row `terminal`. The order record itself stays on the chain; the wording states
that the order was recorded and the price was not paid. Repeating the cancel from the chat or with
`page: 'agreement'` returns the same ended answer without writing (while the recovery row is
`terminal`, the approval is withdrawn, no hash is reported and the last event reason is
`RECORDED_ORDER_CANCEL_REASON`).

Page views and chat status calls run the same read-only proof only after the cheaper database, hold,
stop, pause and link checks pass, and keep no answer in memory; the cancel always reads the journal
fresh. On the page view, when the approval time of a recorded order is over and the proof holds, it
offers the end instead of saying the outcome is unknown; without the proof, the unknown-outcome text
stays.

### A payment that stopped before signing

A payment at `payment_handoff` or `payment_uncertain` can end before signing when, under the
purchase's Agreement lock and the payer's lane lock of the wallet journal, all of this holds
(`src/sdk/restart-payment-cancel.mjs`):

- the account, wallet and wallet link match the recovery row. The same rules for the hold cause, row
  and startup binding apply, with the exception below for a changed node. The stop file is not set.
  The purchase's own pause does not refuse this cancel and stays saved. What
  blocks signing and sending is the hold, and then the closed grant, also when the cancel ends halfway;
- the chain answers the payer nonce that was saved with the payment;
- the wallet journal is readable. It holds no claim on this nonce, also none that has ended, no retained
  transaction of this wallet at this nonce or a later one, no earlier one that is not resolved, and no
  signed bytes at this nonce or a later one in the dispatch history;
- the purchase has exactly one payment grant. A wallet request signed it, it has no lease and no
  confirmation, and every other rule of the closing action holds (`createPaymentClose` in
  `src/wallet/signed-relay-admission.mjs`). A grant that is closed already passes too.

After a change of node address or transport authority, this cancel can end a handed-out payment held
with `recovery_binding_changed`. The recovery row can be `active` or `recovered`. If it is still
`recovering`, restore the earlier settings and restart the server to finish recovery before cancelling.
The saved terms must
match their digest and name this server's network and chain. The node must prove that identity when the
cancel starts and again after the nonce and journal reads, before the grant closes. Each check has
ten seconds, including the time to open the connection. If the check of the node does not finish or
startup readback closes during either check, the wallet stays held. Try cancelling
again. If the chain differs or the node names two chains, restore the earlier settings or use a node on the same chain.
The hold still blocks approval, handoff, signing and sending.

The cancel then takes two steps, each in a transaction of its own. The first closes the grant for good and deletes
its relay capability; from then on the database refuses a lease. The second reads all of the saved state
again, checks the close, and cancels the purchase, which frees the wallet. When the server stops or a write
fails in between, the payment is closed and the wallet still held, and the next cancel finishes. A lease is
saved before the signature answer leaves the server, so a payment without one was never released for signing.

Without a proven failure, anything else refuses with `recovery_held` and frees nothing: a grant that no request signed, no grant, a
second grant, a lease, a hash in the history, a claim, or a record that cannot be read. `GAPS.md` lists the
cases that stay held.

### A payment that failed on the chain

The buyer can cancel at `payment_handoff`, `payment_uncertain` or `broadcast_reported` under the same locks and recovery checks. A fresh failure proof can complete an unfinished report (`pending`, `not-found`, `unavailable`, `malformed`, or `included` with `sourceDisposition: 'failed'`, when it has no `txStatus`, `slotConsumed` is `false` and no alternate key is recorded) for the same saved hash; every other saved `included` reading stays held. The server checks the approval, handoff, lease, confirmed copy, both wallet records and any admissions that still exist. Own-lane signing passes `p1` to `pN` without gaps matching the saved lease hash and exact signed bytes, and an ended claim matching the saved lease hash, nonce, payee, amount and payload digest, do not block cancellation; a signing row with different bytes, a gap, a malformed pass number or a different operation id, and any active claim or other claim at that nonce, stay held. An expired leased confirmation can outlive all its admissions once the retention period has passed. The signed content must give the saved hash and match the payer, payee, amount and nonce. A reported hash must agree with the confirmation.

The bound node must show the failed transaction in a confirmed block and explicitly identify the
block that recorded its result. The payer nonce can still equal the saved fence. With the next client
it can also be one higher if the node counted failures at that height and the same transaction is
still failed in the same block after the nonce read. A higher number seen earlier still counts.
An unknown result, another transaction or an incomplete record leaves the purchase held.
While the hold cause is `recovery_binding_changed`, this end is not offered: restore the earlier settings,
restart the server and ask again. A repeat is answered while no other hash is reported for the purchase.

The client checks a copy of the journal. The server saves the failed observation before recording the
cancelled transfer and failed transaction in the wallet journal. It keeps the lease and confirmation.
One transaction checks the records again, records the proof, ends the purchase, withdraws the approval
and ends recovery. A cancel after an interruption checks the proof again. Nothing is signed or sent.
The buyer is told that the payment failed, no goods were paid for and the fee may have been spent.

## Purchases without a recovery row

A purchase without a row was prepared by a version that did not write one with it. No row is added
later. Startup holds it with the cause `recovery_row_missing`, and every purchase action on it refuses
with `recovery_held`, with or without a restart. Taking an approval back is not refused. While buying is
open, the buyer's No on the purchase page is not refused either. It keeps its own rules and texts: it
ends such a purchase while no wallet has fetched its Agreement request, and opening the page after the
time to approve ends it under the same condition. The refusal, `get_purchase_status`, `verify_deal`, a repeated `prepare_purchase`
and the purchase page say that the purchase was started with an earlier version, that it is held, cannot
go on and cannot be cancelled from the chat, that the No can end it (said only while buying is open), and
that the server does not know whether something was signed or paid. The warnings that a wallet may have the request and that a purchase
is on hold after a restart stay beside it. In the status answers and on the page, a purchase whose payment
is verified keeps its own text.

## A payment that may be out

After startup the server reads the held purchases whose payment was handed out, in the background
(`src/sdk/restart-readback.mjs`). This applies to `payment_handoff`, `broadcast_reported` and
`payment_uncertain` with the hold cause `recovery_readback_only`, and with `recovery_binding_changed` when the chain saved in
the purchase's terms is the chain of this server; the terms must fit their saved digest. For the latter the node must first
prove that chain. A network is recognised by its genesis hash, and a simulation mark (`x-dacs-simulation`) from a node on
another machine is ignored. The page and the chat give the text of the purchase's state and add that the purchase is only read back,
because the server's node or its settings were changed; a cancelled purchase without a payment gets only its own text. It keeps its hold after the payment is verified: only its delivery goes on, and every other action stays
refused, also after another restart. The page and all three chat tools (`get_purchase_status`, `verify_deal` and a repeated
`prepare_purchase`) explain the changed node. When the node does not prove its network, the page says for an open purchase “The server's node
did not prove its network, so nothing was checked. Do not pay again.” A paid purchase stays held, and its page names the same reason after
its own text. The page of a paid purchase and the chat show this result until the node proves its
network for that purchase or the server restarts. When `verify_deal` has an answer of the node, it says instead that the node did not prove
its network at its last check. A stop that is on before or during this proof is answered as the stop (`readback_only`) and says nothing
about the network. The readback reads the chain identity,
the status, the transaction and the block. For both the journal path and the saved-copy path,
restart readback decides on a copy of the purchase first. It compares with the signed copy in
the wallet journal first: the wanted hash is the hash in the payment coordinates reported
before the restart, or else the hash confirmed by the purchase's signed pay grant. A wallet
journal lane record counts as this payment's copy only when its hash matches the wanted hash
(or when neither hash is known), and when a wanted hash is known its own
`devnet/native-transfer/<hash>` record must also exist. Otherwise, when a wanted hash is known,
restart readback reads the confirmed payment copy saved with the confirmation
(`payment_signed_copy_saved`) through `createConfirmedCopyReader` bound to that purchase and
wallet. A hash reported before the restart that differs from the confirmed hash finds no saved
copy and reads or settles nothing from it. The session's chain reader (`sessionChainReader` in
`src/sdk/switch-on.mjs`) also passes `createConfirmedCopyReader({ db, wallet })` to
`createDemosChainReader`; when the source names its own `sourceDisposition`, the saved copy is
not consulted. That reader gives no copy while another purchase with the same payer, nonce, payee
and amount names the same hash, so both stay held; a restart reads the paid one by its own number.
A saved copy settles a payment only once the node has recorded the result of the block that
includes it; a node that does not report whether a block's result is recorded
(`resultRecorded` in `src/wallet/confirmed-payment-copy.mjs`) is taken at the inclusion of the
payment. On restart readback, `observeTransfer` always passes `allowUnretained: false`;
only `observePurchaseTransfer` (which compares the observation and full confirmed transaction
body against the saved copy) passes `allowUnretained: true` when settling from the saved copy.

- A hash reported on the purchase page after a restart is saved as reported and unproven only
  (`purchase_wallet_reports`). It never moves the purchase by itself; a second, different hash is
  kept beside the first, never in place of it. Only the readback moves the purchase.
- The purchase page's recheck (`Re-check DACS steps`) runs the same read-only check for a held
  purchase whose payment may be out, with a growing pause up to `maxPauseMs` (`RECHECK_BOUNDS`)
  and one try per `maxPauseMs` after the attempt limit. Unanswered node reads count toward the
  bound, and answers during a pause or after the limit report when the next check is available,
  which the page displays. On the default page (with `DACS_INTENT_APPROVAL=on` and auto-advance
  off), the click is offered for held native payments in `payment_handoff`, `broadcast_reported`,
  and `payment_uncertain` without requiring a stop pause. It never signs, sends, frees the wallet,
  or ends the purchase. Two concurrent clicks share one check. The page names the button only while it
  shows it, and after a click that the stop or a saved pause refuses it draws the saved state, so the
  next click resumes.
- For a claimed Agreement CREATE that may be out, the same bounded page recheck compares the lane
  record with the purchase. A changed node must prove the chain before the server opens the CREATE source.
  Without proof the check answers `chain_unproven` and leaves the journal untouched. The check reads the CREATE
  back once on an in-memory copy. It then writes the records that this read changed into the real wallet journal, under the
  wallet lock (and the native lane lock when a native record changed) and without a second node read.
  Under the locks it first compares exactly these records with the real ones: a record that is new or
  different there answers `journal_changed` and nothing is written. Each record is read back after its
  write, and the lane record comes last, so a check that ends in between is finished by the next click.
  A journal error, or a record that reads back differently, answers `journal_unavailable` with the time
  of the next check. A CREATE that is not found leaves the journal unchanged and stays held, and
  opening failures return `chain_unavailable`. Without a matching signed lane record there is nothing to
  read back: the recheck refuses with `recovery_held`, as for every other held purchase, and the try does
  not count. The refusal says that the purchase is on hold after a restart, or that it is only read back because the
  server's node or its settings were changed, and that it must not be started or paid a second time. In between it says
  whether a wallet fetched the Agreement request and whether a payment was handed out. It denies either only when the
  same records that decide a release of the wallet show it; otherwise it says that this is not known.
- The buyer's resume of such a CREATE saves the verified Agreement and ends the hold once the hosted session, the wallet
  records and the absence of any payment are checked. The next check then asks the seller for its commitment, whose answer
  carries the seller receipt that a payment needs. After another restart a resume goes on from the saved Agreement. A
  purchase whose commitment was already asked for, or that is paused, stays held; a paused one is still read back.
- A payment the client verifies is saved and ends that purchase's hold. The normal delivery path then
  starts once for all servers on one data folder (the event `restart_delivery_started`). While the
  constant purchase hold is set, or for a purchase that the stop file has paused, no delivery starts and no
  such event is saved. The buyer's click on the purchase page goes on with a paused one.
- While the stop file is present the check changes nothing, and an explicit resume skips only a
  saved pause while still honoring a live stop file. The check asks for the stop again once it has the
  journal locks, right before its first write, and saves the stop as a pause outside any transaction. Once the stop file is removed, the
  readback in the background, a later start or the buyer's explicit recheck on the purchase page can verify the payment
  and end the hold.
- A delivery that stops or fails after that event is not started again by a later start. The check on the
  purchase page goes on with it, each time it is asked. Until the delivery is verified the page and the
  chat say that the purchase is paid and its delivery is still open. The chat tools only read.
- Every other answer, a missing signed copy or another open payment of the same wallet changes
  nothing. The check signs and sends nothing, frees no wallet and never says that a purchase is unpaid.
- With the original settings a purchase already verified and still waiting for delivery leaves the hold with its
  saved result. With a changed node it keeps its hold. A row still marked `recovering` allows the delivery check
  when the purchase is `settled_verified` and the payment coordinates have a saved verification time. The server
  checks the chain and the wallet link as for a recovered row.
- One pass reads at most 20 purchases. Open payments come first, then verified purchases, most recently changed
  first within each group. The server pauses one second before each check and starts none after 60 seconds. A stop
  observed even briefly before the network check counts toward another pass once the stop is gone. A purchase that
  is not verified for any other reason is passed over, and the next one is read. The rest stays held until the next start and
  is counted in the log event `purchase_restart_readback_left`. Closing the server ends the check.

The log event `purchase_restart_readback` gives the outcome for each purchase. A purchase that is not
verified stays held. Its retained payment record blocks every new purchase from the same wallet, and
waiting for expiry does not release it. A new purchase from that wallet fails with
`unresolved_payment`, including after another restart.
