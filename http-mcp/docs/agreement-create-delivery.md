# Agreement CREATE delivery

The client's wallet handoff stores one canonical request per purchase and returns
`outcome_unknown` immediately. It signs and sends nothing. Its public random delivery
id survives a lost response. Authenticated purchase views expose its id, state and
retirement, with the fee limit. Retirement is null until the first retirement event.

The client names a fee limit for each CREATE: the text of a positive whole number of
OS, at most 19 digits. It covers gas and the node's fees, not storage. A request
without a readable limit is refused `fee_limit_missing` and saves no delivery. The
limit is saved with the request and never changes. The claim repeats it as
`feeCeilingOs`: a claim without it is refused `invalid_request`, and one with another
value `fee_limit_changed`. Both leave the challenge unused. The embedded wallet
refuses a CREATE whose fees are above the limit before it asks for approval, and
again before it signs.

The standalone router uses the purchase handoff token, linked buyer wallet and live
Start. While the constant purchase hold (`src/sdk/purchase-hold.mjs`) is set, its
`challenge`, `claim` and `pass` routes refuse with `purchase_path_held`
(409), before reaching `recovery_held` or signed relay grant refusals, unless an
earlier check refuses (see `SWITCHES.md`). Once the purchase
path is open, the buyer signs an `agreement-create-claim` challenge binding the
purchase, terms, Agreement, Start, delivery, request hash and expiry; a recovery-held
purchase refuses the challenge with `recovery_held` (409), and the claim before consuming it,
and so does a purchase that the purchase client works on, with `claim_conflict` (409).
A purchase whose wallet was linked again since it was prepared, or that has no recovery row,
refuses `challenge`, `claim` and `pass` with `recovery_generation_changed` (409) before
anything is issued or used up. Reading it stays possible. While the purchase client keeps a
suspension of the purchase, the three refuse with `seller_suspended` (409), use nothing up
and leave a pause of the server as it is. While the server's signed relay couldn't be built,
`prepare_purchase`, the challenge and the claim answer `not_configured` (503 on the two routes)
before anything is saved or used up. The two routes do so too without an admission over that
relay, since the claim could record no grant. The server's log names the code of the error only.
Otherwise one app transaction consumes that challenge, changes `issued` to `claimed`,
stores the capability hashes, and (with signed admission) records the CREATE relay
grant; a grant refusal rolls the whole claim back (409
`signed_relay_recovery_unavailable` if the CREATE lane already signed, or 403
`relay_access_denied`).
Only the winning claim returns the stored bytes as base64, their hash, a journal
capability and a relay capability. Repeated claims return state only.

The journal capability permits evidence access, independently of effect authority.
Effect authority rechecks purchase admission, binding, stop input, purchase state and
Start expiry. An issued delivery may follow a newer matching Start, also when the older one is over; a claim never moves.
Once the purchase path is open, a recovery pass requires a purchase that is not
recovery-held (else `recovery_held`), a CREATE lane that has not signed through the
signed relay (else `signed_relay_recovery_unavailable`), a live recovery Start, the
journal capability and complete bounded history proving no possible earlier dispatch
or unknown confirmation (while the constant purchase hold is set, `pass` refuses
before these checks with `purchase_path_held`). A retained
browser dispatch or broadcast record comes only after a signature lease, so its lane refuses
the pass with `signed_relay_recovery_unavailable`; neither a withheld record of the server
nor a presented history clears it. A granted pass returns a fresh relay capability with no signed
relay grant, revokes older ones and records the signed-byte hash
and history digest. It returns no bytes and permits no new claim or signature.

The app database and client's wallet journal have separate transactions. A lost claim
answer leaves the purchase readback-only; no capability or delivery is reissued.
If the client committed its handoff before the delivery was stored, resume remains
readback-only and a claim challenge reports `delivery_missing`. The wallet stays held
until either the client reads back its recorded Agreement or the server saves the chain
proof that another transaction from the wallet used the request's account number and its
order address is empty; the release then reports `claim-not-freed` because the installed
client does not accept `retired` for that proof yet, so the wallet stays reserved until
the client is updated.
A purchase with no request is complete only when its saved account and wallet agree,
its events are consecutive and neither the client's `walletAnchorClaimed` mark nor its
`protocol_wallet_anchor_claimed` event, a CREATE grant or a delivery event is present, or
when that claim holds the complete saved retirement proof and its purchase ended unpaid.
An issued request also has no claim time or journal capability. A fetched request
has one grant for its saved bytes. The grant's signing time, lease and confirmed
hashes must agree with the admissions in order. A record that cannot establish
the outcome permits no release, new signature or send. Check it again by readback.
A fetched request without a grant is held the same way. Only a saved retirement with
its whole proof ends it.

When readback cannot establish the outcome, keep the wallet held and ask the operator
to compare the original purchase events, delivery, relay admissions and wallet journal
with the verified chain record. Keep the original files together for review. A missing
record alone never authorizes a retry or a manual release.
The host supplies mounting and the admission, binding and stop inputs.

## Journal and results

Send canonical JSON to `POST /portal/api/purchase/:id/agreement-create/journal` or
`…/result` with the handoff token and the claim's `x-dacs-create-journal` header.
The linked buyer can read and report after expiry, closure or switch-off. The first
`broadcast-started` needs live authority under the lane lock. Only its matching
`broadcast-accepted` can follow. Retries preserve both original stages.
The app appends history first, then projects one value at `sr2/wallet/` plus the
JSON array of network, chain identity and address. Browser acceptance stays
`sr2-readback-pending`. A read or retry repairs an interrupted projection.
Only authenticated client readback establishes a receipt. Result reports are
unverified, with room for eight distinct reports per job in the client journal.
Neither route sends a transaction. The journal body limit is 539641 bytes,
with 1754 extra bytes for the finished value. Results allow 64 KiB.

If the journal reports `journal_locked`, inspect `journal.inspectLocks()`.
The client reclaims a proven exited holder. For an unproven holder, independently
confirm the old process has exited, including across boots or PID namespaces.
Only then call `journal.releaseAbandonedLock({ key, instance, fence })` with
that row's values. Read the lane again without resending. A retained delivery
requires its original `wallet-journal.sqlite` on startup.

## Upgrade

From `http-mcp/`, check the old app database before upgrading. Pass the path to the
store, keeping it with its side files.

```sh
node --disable-warning=ExperimentalWarning bin/dacs-check-v4-orders.mjs /path/to/dacs-chatgpt.sqlite
```

The check prints the total and counts by state. Unknown states count as open under
`unknown`. Exit 0 means no open orders. Exit 2 means there are open orders. Exit 1
means the check could not give a count. If the file is changing or has pending SQLite
files, close the old app cleanly and retry. Never delete those files to run the check.

Schema version 5 requires the two times of a signed relay grant (`given_back_at` and
`lease_ended_at`) with the triggers that fix their order and refuse every later use of the
grant, and the trigger that compares a payment's whole record before a cancellation
(`native_payment_record`). As version 4 did, it also requires the two delivery tables with the delivery's fee limit,
`purchase_session_recovery`, the signed relay grant's canonical confirmation hash column, the
triggers that keep a withdrawn purchase from an approval (`withdrawn_before_approval`),
a payment handoff (`withdrawn_before_handoff`), a delivery insert (`withdrawn_before_delivery`), or
a delivery claim (`withdrawn_before_claim`), one that forbids deleting a delivery row
(`agreement_create_deliveries_no_delete`), one that keeps the owner, wallet, binding and
delivery of a recovery row fixed (`purchase_session_recovery_fixed`), and the triggers
that keep a signed payment's grant, refuse a grant for a closed handout and prove a native
cancellation. There is no migration.
The app refuses a different schema at startup with
`purchase_state_schema_mismatch`, and another version number with
`unsupported_state_schema_version`. The app reads committed state in place.
It preserves the database and WAL bytes. SQLite may create or update the shared
`-shm` index, and the server sets private file permissions before inspection.
Startup names the stored version when it can display it.

An earlier version's file without an unfinished purchase is set aside when no other process
has it open. It gets the name `<file>.v<version>.older` in the same folder, with a number
behind it when that name is taken, and a new database starts in its place. Startup says so
and names the new file name:

- Accounts, wallet links and saved one-time keys start anew.
- The wallet's own record of payments, `wallet-journal.sqlite`, stays in use.
- The old file is kept under its new name, neither converted nor deleted.

A file with an unfinished purchase is refused, and the message names those purchases:
those that are not final, those whose payment failed or did not match, those that ended after
a payment request went out, those that are paid but not completed, and those whose Agreement
CREATE is still in doubt by the records that decide whether the server frees a wallet. A
cancelled, superseded or expired purchase counts as finished only when the file holds no
payment request and no signed grant for it. A
stored wallet result is no outcome, a `retired` counts only with its whole proof, and a
saved claim without its delivery row is in doubt. An expired purchase with a saved
Agreement, anchor claim or wallet receipt still counts as unfinished. A paid protocol purchase can still
need work after a delivery rejection. With protocol terms, a bundle rejection or a
completed stage with buyer copy readback counts as finished. If the purchases cannot be
read, or a later version made the file, the message says so; treat the file as holding an
unfinished one.

What to do after a refusal:

1. Keep the old directory whole, with its database and `wallet-journal.sqlite` together,
   and the app database with its side files when `DACS_DATABASE_PATH` points elsewhere.
   The journal records what each wallet has already signed and sent. Without it an open
   purchase can be neither checked nor finished.
2. Start the old build with that directory and finish every open payment, delivery and
   Agreement CREATE, because the new directory does not know what the wallets already sent.
   If one cannot be finished, keep the old folder and the old version for it, and do not
   buy with that wallet in the new one.
3. Stop the old build. Once every purchase is finished, start this version with the same
   directory: it sets the older file aside. While one cannot be finished, start this version
   with a new data directory and a fresh database instead. Unset or update
   `DACS_DATABASE_PATH`, and copy only `participant-enrollment.json` to the new directory.

## Retirement

For a claimed delivery, post canonical JSON with `token`, `hash` and `history` to
`/portal/api/purchase/:id/agreement-create/retire` with the same journal header
and linked wallet. The limit is 64 KiB. A possible dispatch requires readback.
A signed request stays `pending-retirement` because the reader cannot prove
the transaction absent. A history opens with `signed`, or with `signing-started` and then
`signed` of the same pass. One that holds only `signing-started` comes with a null hash and
stays pending too. For a never-signed request send a null hash and empty
history. With no browser stage, pass or stored wallet result, the app reads the
request's own chain. Any stored wallet result,
missing recorder or unreadable journal refuses retirement with `readback_only`
and writes no event; if the result lock cannot be taken in time, the route
answers `journal_locked` (503). Two things read from the chain close the delivery, and
only both together: an included transaction with the request's account number that the
wallet's own key signed and that is not the request, and the request's address read as
empty at that transaction's block or a later one. The transaction may be of any kind.
A higher account number alone, an empty address without a block, and a read that fails,
is partial or lags behind leave it pending. With purchases off there is no reader for
this and every request stays pending.

The saved `retired` names the transaction's hash and block and the block of the address
read. It is written in one transaction with the end of the purchase, `expired` once its
time is over and `cancelled` before, and frees what every other end frees. A `retired`
without the whole of this counts as pending. A purchase that ended this way never comes
back, and a record of its request that lands later leads to no payment.

The transaction's status is read first and its body after it. The status has to name the
block that committed the result, and the body has to be confirmed in the block that the
status names. A status without that block leaves the request pending.

The server also tries this by itself, without the journal capability and without a new
signature, at these moments:

- the buyer says No on the purchase's page or checks it again;
- the buyer cancels it in the chat, and the server then releases the wallet;
- a sign step of its Agreement is sent again, on its page or by a Start; for a claim with
  no saved request row, that check also compares the client's retained plan against the
  chain and records the retirement proof if spent (while a chat read only reads back);
- the same wallet prepares its next purchase;
- another purchase of the same wallet ended unpaid and its wallet is released, also by a
  view of its page. A release goes through the wallet's purchases, newest first, and tries
  the fetched requests that it reaches. Otherwise a view of a page tries nothing.

It reads its own records first and tries nothing while one names a signature: a relay
lease that was given (unless both times of its unused return are saved), a signed lane
that can still get one, a stored browser stage, pass or wallet result, or a started
retirement. Signed bytes in the wallet journal keep the
request pending too; they are read after the chain. Each server runs one try of a purchase
at a time, and its pause before the next one grows from two seconds to one minute. Two
servers can try at the same moment, and a restart clears the pause; the end is still saved
once. Under the stop file nothing is read or saved.

A purchase that the server holds after a restart is not tried, also when it was cancelled
before: its wallet stays locked even if another transaction has used the account number.
The page and the chat name such a transaction as the way out only while the saved delivery
and its relay lane allow a try. Otherwise they say that the wallet stays locked, and a
release answers `stays-locked` instead of `may-have-been-sent`. A wallet result or signed
bytes that only the client journal holds are read later, during the try.

The response gives `retirement.state`. Retirement is refused with
`signed_relay_recovery_unavailable` when a `result` event is saved, or when
the signed relay lane is `signed` or cannot be read, also with purchases off. One signed
lane is closed all the same: the relay admitted only its bind and gave no signature lease,
the purchase is withdrawn, closed or out of time, so that no lease can follow, the hash is null, the
history is empty or holds only `signing-started`, and the chain proves the request spent as
above. The lane, the purchase and the lease are read in the transaction that saves
`retired`. While one of these is missing the refusal stays and nothing is saved. No route
writes a `result` event: `/result` reports go to the client journal, where the retire
route reads them before it asks for the retirement. Both `pending-retirement` and
`retired` block effect authority (new browser stages, recovery passes, signed relay
grants, admissions, leases and sends). Reads and result reports remain available.
A retry after `retired` returns that state without another chain read or result check,
even after a late result report.
The client reads a delivery with a whole `retired` as `retired`, and is asked to free the
wallet. A client that doesn't know that state keeps its wallet fence: the release is then
`fetched-not-freed` (or `claim-not-freed` for a claim with no saved request row), and a
new CREATE on that wallet is still refused.
