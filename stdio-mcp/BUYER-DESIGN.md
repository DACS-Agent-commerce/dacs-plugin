# Buyer design note

This note explains who signs, who sends, what is kept, and what a restart does in
the buyer server. [BUYER.md](BUYER.md) explains how to install and run it.

**Purchases are open on the testnet.** `STDIO_PURCHASE_ACTIVATION` in
`buyer/src/activation.mjs` is `testnet-tp1`. With the value `held`, `buyer/src/wallet-seam.mjs`
refuses `start` and `purchase` with `funded_purchase_unavailable` without loading a
key, and `dacs_buy` answers with the same code before it opens a page, a store or a
wallet.

## The signing and transmission seam

The [checker guide](docs/thin-plugin.md#the-signing-and-transmission-seam) defines
the target boundary: `@kynesyslabs/dacs-client` prepares, sends, and reads back a
purchase, while this package supplies only a guarded signer.

```text
MCP host ── dacs_buy ──> buyer ── card ──> person approves on a local page
                           │
                           v
SDK client:  prepare ──> [guarded signer] ──> transmit ──> read back
```

- **Who signs (boundary):** `createApprovalGuard` (`buyer/src/approval-guard.mjs`)
  and `createPaidWrites` (`buyer/src/approval-paid-writes.mjs`) verify each message
  and paid-write preview against the saved approval, saved purchase, budget hold,
  and testnet fence (`beforeSignature`), and store the request before signing. The
  guard sends nothing.
- **Who sends (boundary):** `@kynesyslabs/dacs-client` (`createPurchaseService`,
  `createProtocolPurchases`, `createKeylessSignedRelayTransport`) builds and
  transmits signed bytes and reads results back. `createDemosPublicChainReader`
  holds no key and reads testnet only; the purchase service decides settlement.
- **Today:** `buyer/src/server.mjs` checks the purchase switch before it asks
  `createPurchaseFactory` in `buyer/src/runtime.mjs` for the buyer adapter. The
  factory connects the adapter to the client purchase service, approval guard
  and reservation lane. The switch allows testnet purchases. A status request
  reads the saved purchase and asks for no approval; only while its payment may
  be out does it also ask the chain when purchases are open and preflight
  checks pass.

## Where each check runs

| Check | Module | Today |
| --- | --- | --- |
| Pinned testnet chain | `createTestnetAdmission` (`buyer/src/admission.mjs`) | `admit` runs at keystore startup and before chain reads; `approval-guard.mjs` calls `beforeSignature` through the guard connected by the purchase factory |
| Local human approval | `createBuyerServerFromEnv` (`buyer/src/server.mjs`), `page.mjs`, `approval-terminal.mjs` | Runs on `/dev/tty` and loopback HTTP; links live in memory |
| Terms unchanged | `buyer/src/buyer-adapter.mjs` | Reads and checks the Listing again before the first approval page; the page shows the saved terms |
| Single unresolved write and budget hold | `buyer/src/journal.mjs`, `buyer/src/reservation-lane.mjs` | Keystore mode opens journal and ledger with the first purchase call |

## What is kept

Keystore mode writes durable files beside `<keystore>` (its real path):
`<keystore>.purchases.json` (`0600`, max `1048576` bytes, compare-and-set on
`revision` via temp file, fsync, rename, and directory fsync under the `O_EXCL`
lock `<keystore>.purchase-lock`), `<keystore>.purchase-initialized`,
`<keystore>.purchase-approvals.json` (archived approvals sealed by SHA-256 in the
journal), `<keystore>.purchase-budget/` (`SpendLedger`), and
`<keystore>.purchase-only` (written last on first start). The factory opens the
purchase records through `openPurchaseStore` in `buyer/src/purchase-store.mjs`.
It creates `<keystore>.purchases.sqlite` (`0600`) once and saves its identity in
the journal. Later opens check that identity. The file holds saved purchases,
charges and the client’s operation records. Status uses `openSavedPurchases`
to read an existing store without creating one.

## What a restart does

- Pending approval links live in memory; a client disconnect or restart drops them.
- In keystore mode, reopening `<keystore>.purchases.json` checks its schema and
  `<keystore>.purchase-initialized`, and refuses if `<keystore>.purchase-lock` was
  left behind (locks are never removed by age).
- No shipped path calls a wallet yet. In the journal an `issued` write keeps
  `active` so nothing overwrites it: a crash after it leaves the purchase unknown,
  not refused. No write is repeated; recovery reads the chain instead, and
  no MCP tool here performs that readback.
- An `issued` journal entry or a claim whose outcome is unknown blocks a new
  purchase. An `approved` write has not been claimed and does not by itself
  block a new purchase.
- An order record starts as `approved`. Using the approval marks it `claimed`,
  and the first request marks it `issued` before it leaves. For a claim,
  `buyer/src/reconcile.mjs` checks the purchase records and wallet history for
  requests, including those under another step with the same address or nonce.
  Only proof that no request started lets it mark the claim `unsent`, end the
  purchase, retire the plan and close the approval. If the key was never called,
  the same write saves the proof of that, bound to the purchase, the claim, the
  wallet, the network and the hash of the order's bytes. After a restart, a closed
  `unsent` order frees the wallet only with that proof and a whole wallet history
  that has no signature, started request or key call for it, or with a matching
  held signature or withheld confirmation. An answered confirmation or a started broadcast keeps
  it held. Both reserved amounts stay charged. An uncertain request keeps the
  wallet held.

## Trust boundaries

- **Untrusted:** Directory text, seller text, and RPC replies (size and time caps
  apply, and chain identity is checked against the pinned testnet record).
- **Can ask, cannot approve:** the MCP host and model never see approval links.
- **Trusted:** this host, its files, and the person at `/dev/tty`.
