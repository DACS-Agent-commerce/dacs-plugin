# One Start approval (embedded wallet)

`DACS_INTENT_APPROVAL=off|on` defaults to `off`. With the switch on, the
experimental embedded wallet can approve one bounded purchase Start. Payment
keeps its separate approval and transfer path. Extensions keep per-step dialogs.

`DACS_INTENT_APPROVAL=on` is refused together with `DACS_PORTAL_AUTO_ADVANCE=on`
(`loadConfig`, `createApp` and the portal router fail at startup, naming both).
Auto-advance serves purchase pages its own rewrite of `portal.js`, built from
the file without the Start hooks, and keeps its own per-tab wallet-request
journal and a standalone Agreement CREATE action, none of which is held to a
Start. `DACS_READBACK_CACHE=1` composes with it: the cache holds only a
purchase's verified, included Agreement readback for the payment gates. The
Start records, the wallet's fence and the issuance check never read through
it, and every intent route reads the purchase from its durable record.

The dialog shows the Listing pin, seller, price, network and source-pin caveats,
account, wallet, job, terms hash, deliverable hash and schema, buyer/seller
identity hashes, exact Agreement generation time and delivery deadline, and
any delegated app session public key with its exact validity window. It lists
signatures, planned writes and nonces, fee ceilings and Start expiry. On
devnet the CREATE step also makes four operator RPC auth signatures: two for
the source bind and signature requests, one when the node validates the record
(`confirmTx`) and one when it broadcasts it (`broadcastTx`). The SDK makes the
last two inside its own node request. Each signs only SHA-256 of
`ed25519:<address>:<timestamp>`, signs no transaction and moves no funds; the
operator refuses a stale or reused source set. The dialog lists them with the
CREATE.

Covered profiles are `fixed-price-pay-dem/v1` on the simulated fixture and
`sr2-wallet-agreement/v1` on the source-pinned devnet Agreement transport,
without an Agreement context, and SDK purchases on the approved testnet record.
Fixture writes are server-side simulated writes; devnet covers one buyer
Agreement CREATE with a ceiling of 4 DEM. On testnet one limit of 18 DEM covers
all network costs of the purchase, storage included; the price comes on top.
The planned write list and total fee calculation support additional steps
without changing the intent format, but no buyer Vet write is enabled yet.

The page passes on what it knows of SDK purchases. While that is unknown, it
starts nothing and refuses step-by-step signing with `profile_unknown`. A page
known to have no SDK purchases keeps the step-by-step approvals, except for an
SDK purchase, which it refuses with `sdk_purchase_start_only`. A testnet Start
passes on the server's fee limit for the whole purchase; without a valid one the
page refuses the Start before its dialog.

The wallet hash-checks the signed Listing supplied at Start against the
approved Listing pin and verifies its one ed25519 signature by the seller.
It refuses, with the `listing` reason (or `anchor`), a Listing or purchase
with: a presentation kind other than `per-claim`; a seller claim that is not
a Demos agent key; a `revocationState`; no SR-2 anchor in the purchase terms;
a signature value that is not 86 characters; a seller key of small order
(which has no private key); or a browser without Ed25519. A deliverable schema must be an absolute URI without
spaces. It derives the deliverable, seller identity hash and
deadline interval from that material. It rebuilds the entire Agreement from
these facts, the checked buyer identity, exact approved time, fixed payout
rules and fixed not-performed Vet references. The structured server draft must
match exactly. Delegation payloads must match the displayed key, window and
scope exactly. Broker challenges are re-rendered and checked, including their
time bounds. The wallet's Agreement CREATE request must match the checked
Agreement, wallet, chain, nonce and exact debit ceiling. The existing SDK
verifies both Agreement signatures, builds the CREATE itself and keeps its
write journal and no-resend fencing.

Other operator and DEM-delivery context profiles keep per-step approvals. A
testnet purchase has seller-signed Vet records for both parties. Its gate signs
in this order, each step only after its own check:

1. the app-session authorization, before its validity window ends;
2. the identity presentation, only with the nonce of the seller's challenge,
   which was checked against this bundle first, and before it expires. After an
   attempt no other challenge is accepted; a resumed bundle must carry the nonce
   saved with it;
3. the Agreement, only for the draft checked with this purchase's own Vet
   references and with the challenge time saved for the purchase;
4. the claim of the one Agreement CREATE request. The wallet derives this text
   itself from the approved Start, the checked Agreement and the served delivery,
   and refuses any difference, a delivery that is not `issued`, a fee limit above
   the Start's, and a passed deadline.

Each Start takes a token before its first check. Only the Start that holds the
token opens the dialog, uses the approval or ends it, so an older Start that
finishes late neither uses nor ends a newer one.

A mismatch stops before the affected signature or write. The Start lives for
at most 10 minutes. Locks, wallet/session changes, newer Starts, peer-tab
Starts and expiry invalidate it, including pending work: a signature that
completes after the drop is discarded.

For the Agreement CREATE, the wallet holds every step of the CREATE request
until the wallet records it as issued: each SDK signature (the source auth
signatures and the CREATE transaction), each node request (reads,
`confirmTx`) and each source phase (bind, signature, broadcast), checked
before it starts and again before its answer is used (including source errors),
and the issuance itself,
where the Start must still be the current one, its wallet unlocked and
unchanged, and its expiry not reached. A replaced, locked or expired Start
therefore signs nothing more, starts no new node or source request, gets
no wallet dialog for its CREATE, is never issued or broadcast, and closes the
purchase as for a stopped CREATE. The source lease release still runs: it only
frees the lease, signs nothing and sends nothing for the record. A request
already sent when the Start is dropped, including the SDK's automatic retries
of it, cannot be recalled; its answer is discarded. Once issued, the CREATE is broadcast once (with the `broadcastTx`
auth signature) and only read back; a later drop changes nothing about it.

Durable IndexedDB claims, keyed by the
server's Start record, are written before each purchase signature request
(identity, delegation, Agreement, anchor, broker session or claim), so none of these
is requested twice under one approval, even after a reload or in another tab.
The four operator RPC auth signatures are not claimed: each is fresh by
design (the operator refuses a reused or stale source set), so a claim could
only refuse, never reuse. Instead the wallet builds them itself and allows
exactly these inside the one CREATE request: the two source ones and
`confirmTx` before issuance, `broadcastTx` only after. The covered CREATE
request is one-shot: a second invocation is refused, so the allowance never
restarts.
After an interruption before the Agreement CREATE reaches the wallet, the
buyer starts again: the new Start is a new record and a new approval. Off
testnet it may sign the same messages again. On testnet it goes on from the
steps the server saved and never signs a message again that the wallet has a
record of. If the server still asks for such a step, with the same message and
under the same approval, and the wallet has no answer saved for it, the clicked
Start sends the kept signature once more: at most one in each Start, before the
message's own deadline, and while the wallet's lane has room for it. One message
goes out at most twice in all. The wallet counts the sends in its own records of
that purchase, under its lock, so the limit holds after a reload and over all
tabs; a send that was held back does not count. The server takes a copy of a
signature it saved meanwhile as the same step, also when it saved it while the
`sign` step waited. A payment, an Agreement CREATE and its claim are never sent
again this way. A Start that may not send the kept signature says that the server
did not have it when this Start began, and after two sends also that it may have
gone out twice. When the server refuses a send, the page says that this Start does
not send the signature again, and after its last send that no further Start in this
browser signs or sends it.
Nothing was paid, the wallet can sign for other purchases, and the buyer
ends this purchase and prepares a new one. Wallet records that cannot be read or
do not match this Start are an unknown outcome, and so is a send that another tab
made first. Any 5xx answer after a
signature is an unknown outcome, not a refusal. A stopped CREATE is different: the broker
has already handed it to the wallet, and the broker records any wallet
refusal at that point as final. The wallet reports it with the reason it
stopped (`superseded`, `expiry` or `wallet`; "Nothing was sent"), and the
purchase closes as `agreement_rejected` with nothing written or paid; the
buyer prepares a new purchase. Without durable
storage the embedded wallet keeps the per-step dialogs. Devnet Start also
requires the session module's source-phase marker; without it the portal keeps
per-step approvals. Existing write
recovery remains readback-only.

Right before the wallet signs the Agreement, the page asks
`POST /portal/api/purchase/:id/wallet-check` with the Start's `intent`.
The answer `{ id, ready: true }` changes nothing. Any other answer leaves
the wallet unasked.

Six routes under `/portal/api/purchase/:id/intent/` take a TP-1 purchase from
its Start to the signed Agreement: `start`, `begin`, `delegation`,
`presentation`, `context` and `sign`. Every other profile is refused with
`intent_unsupported`. `start` answers what the wallet checks and the first step
that is still open; the others need the current Start record with that step open,
take at most one wallet signature and answer from the saved purchase. One request
runs per purchase at a time, and the server sends none again by itself. While a
`begin`, `delegation`, `presentation` or `sign` request of the purchase still
runs, also after its page got the 202 below, a new `start` is refused with the advice to try again shortly: the wallet is asked for nothing,
the older Start and a pause stay, and the next `start` after that request goes on.
A purchase that is over, because it ended or a wallet fetched its CREATE request,
is not refused this way: `start` answers how it ended or its recovery. A signed
`presentation` answers within eight seconds, with 202 while the seller's answer
is still awaited. A Start whose answer was lost is not repeated: a new Start reads
the saved steps and goes on from the last one. The records live in memory, so
after a restart of the server a purchase whose first step is saved gets no new
Start here. All six need the parts of a server with SDK purchases on and stop at
the purchase hold before the purchase is read.

Once the Agreement is signed and its CREATE request is saved, the request waits
for the wallet to fetch it. Until then `sign` asked again and “Re-check DACS
steps” only read the saved purchase and answer it: they sign, save and send
nothing, and a pause stays. Both need a purchase that is open and in time and a
saved request that is the one the purchase client claimed for it. The Start that
asked for the request may be over or replaced by a newer one: the newer one goes
on to the claim.

Once a wallet has fetched the request, it is only read back. “Re-check DACS
steps” asks the purchase client when the wallet's signed CREATE is stored here
in the form that client takes, and answers the saved purchase otherwise: whether
the wallet signed is then not known, so the purchase stays open until its time is
over and the wallet stays held. It ends, and the purchase client is asked to free the
wallet, once a re-check or a sign step reads from the chain that the request can no longer
be included. A purchase on hold after a restart is not tried: see "Retirement" in
`agreement-create-delivery.md`. While the purchase client works on a purchase,
no wallet gets its request, and the claim is refused with `claim_conflict`. A
re-check or a sign step asked meanwhile for the same purchase waits for it, and
is then answered from what it saved, or asks the purchase client itself. After
the wait, and before anything ends or the client is asked, it meets the stop, a
pause, a hold, a withdrawal and the end of the time to approve like a new
request; a click is refused only by a pause saved since it came. After 30
seconds the request gives up with `purchase_busy` and changes nothing. The
step-by-step `agreement/sign` follows the same rules. A held purchase gets the
refusal of its hold.

A purchase whose approval was withdrawn does not wait for its wallet. While no
wallet has fetched its request, each of these calls ends it as `cancelled` and
frees the wallet; a Start or a sign step is then refused, because the purchase
has ended. A stop, a pause and every hold answer first.

In every other case the purchase client decides. It can end a purchase whose
request no wallet fetched, or whose request is proven never signed. A Start of an
ended purchase is refused, and the saved purchase shows where it stands.

A purchase that met the stop file stays paused after the file is removed. Only
the buyer's click on Start lifts the pause, once that Start is accepted. A Start
that the page sends by itself and the five later routes answer
`writes_suspended`, also with a fresh or a kept signature; the saved steps stay, and the
clicked Start goes on from them. A replaced or late request that meets the stop
file is refused with `writes_stopped` and saves the pause too. While the purchase
client holds a suspension of its own, a Start answers `seller_suspended`: the
buyer loads the page again, uses “Re-check DACS steps” and then starts again.
A Start that only reads back a CREATE the wallet already fetched is not held to
that suspension.

The original `/agreement/*` routes retain their original admission checks. Server
Start generations are allocated before awaits, and linkage is rechecked before
issuance. Planned nonces still use the configured chain reader; a difference
from the wallet's pinned relay causes safe refusal and requires a new purchase
or aligned configuration.

With the switch off, the shipped portal assets are byte-identical to main and
are served through ordinary static middleware. With the switch on, exact hooks
are inserted at startup, including one in the embedded wallet's session module
(`sdk-provider.mjs`) that lets the Start's fence see each source phase before
it is sent and after its answer or error; without a Start it changes nothing. Missing or duplicate anchors, pre-existing hooks or
legacy markers cause startup failure. No marked hook bytes ship in the original
assets, and alternate URL spellings cannot expose hooks with the switch off.
