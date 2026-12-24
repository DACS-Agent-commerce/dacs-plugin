# Purchase readback after restart

With SDK purchases on, the app reserves Start and Agreement CREATE delivery ids
before the first action on an existing purchase. Preparing a purchase creates
the operation without signing or sending. It does not reserve those ids.

The app keeps one recovery row per admitted purchase in its database.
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

A held purchase remains read-back-only, with five exceptions. A purchase whose payment
the server verifies after the restart leaves the hold (see the last section). The unsent Agreement
plan of an ended purchase is released when the server's delivery record proves
that no wallet fetched it, also after a restart, and also after a changed wallet
link while no payment was handed out. The buyer's No, or the end of its time,
also ends an open held purchase when no wallet fetched its Agreement request.
The buyer can also withdraw the approval of a held purchase, which only saves
the withdrawal. From the chat (`cancel_wallet_handoff`), behind the purchase hold,
a buyer can cancel a held purchase when its saved state, read under the purchase's
own write lock, proves that nothing was signed, claimed, issued or sent (no
Agreement, hold, payment or delivery); this also marks any approval withdrawn and
marks the recovery row terminal. None of these signs or sends anything. There is no operator
release.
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
A journal failure gives `recovery_readback_failed`. A stale revision gives
`recovery_conflict`. Before gate installation, actions refuse with `recovery_gate_missing`.

## A payment that may be out

After startup the server reads the held purchases whose payment was handed out, in the background
(`src/sdk/restart-readback.mjs`). This applies to `payment_handoff`, `broadcast_reported` and
`payment_uncertain` with the hold cause `recovery_readback_only`. It reads the chain identity,
the status, the transaction and the block. The client compares them with the signed copy in the
wallet journal and decides on a copy of the purchase first.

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
  or ends the purchase. Two concurrent clicks share one check. For a claimed Agreement CREATE that
  may be out, the same bounded page recheck compares the lane record with the purchase before
  answering `verified`, reads the CREATE back on an in-memory copy once, and commits the finished
  copy records into the real wallet journal under the wallet lock only if the real records are
  unchanged (without a second node read); a CREATE that is not found leaves the journal unchanged
  and stays held, and opening failures return `chain_unavailable`.
- A payment the client verifies is saved and ends that purchase's hold. The normal delivery path then
  starts once for all servers on one data folder (the event `restart_delivery_started`). While the
  constant purchase hold is set, or for a purchase that the stop file has paused, no delivery starts and no
  such event is saved. The buyer's click on the purchase page goes on with a paused one.
- While the stop file is present the check changes nothing, and an explicit resume skips only a
  saved pause while still honoring a live stop file right before writing the real journal (saving
  the stop as a pause outside any transaction). Once the stop file is removed, either a later start
  or the buyer's explicit recheck on the purchase page can verify the payment and end the hold.
- A delivery that stops or fails after that event is not started again by a later start. The check on the
  purchase page goes on with it, each time it is asked. Until the delivery is verified the page and the
  chat say that the purchase is paid and its delivery is still open. The chat tools only read.
- Every other answer, a missing signed copy or another open payment of the same wallet changes
  nothing. The check signs and sends nothing, frees no wallet and never says that a purchase is unpaid.
- A purchase that was already verified and still waits for its delivery leaves the hold with its saved
  result, without a read of the node.
- One start reads at most 20 purchases, the last changed first, each after a pause of one second, and
  begins none after 60 seconds. The rest stays held until the next start and is counted in the log
  event `purchase_restart_readback_left`. Closing the server ends the check.

The log event `purchase_restart_readback` gives the outcome for each purchase. A purchase that is not
verified stays held. Its retained payment record blocks every new purchase from the same wallet, and
waiting for expiry does not release it. A new purchase from that wallet fails with
`unresolved_payment`, including after another restart.
