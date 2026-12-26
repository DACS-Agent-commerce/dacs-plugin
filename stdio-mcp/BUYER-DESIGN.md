# Buyer design note

This note explains who signs, who sends, what is kept, and what a restart does in
the buyer server. [BUYER.md](BUYER.md) explains how to install and run it.

**Funded purchases are closed.** `STDIO_PURCHASE_ACTIVATION` in
`buyer/src/activation.mjs` is `held`. In keystore mode, `buyer/src/wallet-seam.mjs`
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
- **Today:** `buyer/package.json` depends on `@kynesyslabs/dacs-client`, and the
  guard and reservation lane exist as modules. `buyer/src/server.mjs` wires
  `buyer/src/buyer-adapter.mjs`, but over `unboundPurchasePorts()`, which refuse every
  call, not over the client purchase service or the guard. With a keystore, nothing
  signs or sends.

## Where each check runs

| Check | Module | Today |
| --- | --- | --- |
| Pinned testnet chain | `createTestnetAdmission` (`buyer/src/admission.mjs`) | `admit` runs at keystore startup and before chain reads; `approval-guard.mjs` calls `beforeSignature`, not wired to `server.mjs` |
| Local human approval | `createBuyerServerFromEnv` (`buyer/src/server.mjs`), `page.mjs`, `approval-terminal.mjs` | Runs on `/dev/tty` and loopback HTTP; links live in memory |
| Terms unchanged | `buyer/src/buyer-adapter.mjs` | Reads and checks the Listing again before the first approval page; the page shows the saved terms. Runs only once purchases open |
| Single unresolved write and budget hold | `buyer/src/journal.mjs`, `buyer/src/reservation-lane.mjs` | Keystore mode opens journal and ledger; funded writes are held |

## What is kept

Keystore mode writes durable files beside `<keystore>` (its real path):
`<keystore>.purchases.json` (`0600`, max `1048576` bytes, compare-and-set on
`revision` via temp file, fsync, rename, and directory fsync under the `O_EXCL`
lock `<keystore>.purchase-lock`), `<keystore>.purchase-initialized`,
`<keystore>.purchase-approvals.json` (archived approvals sealed by SHA-256 in the
journal), `<keystore>.purchase-budget/` (`SpendLedger`), and
`<keystore>.purchase-only` (written last on first start). Purchases and the SDK
client's operation records belong in `<keystore>.purchases.sqlite` (`0600`), which
the journal names. `openPurchaseStore` (`buyer/src/purchase-store.mjs`) creates and
opens it, but `buyer/src/server.mjs` doesn't call it yet.

## What a restart does

- Pending approval links live in memory; a client disconnect or restart drops them.
- In keystore mode, reopening `<keystore>.purchases.json` checks its schema and
  `<keystore>.purchase-initialized`, and refuses if `<keystore>.purchase-lock` was
  left behind (locks are never removed by age).
- No shipped path calls a wallet yet. In the journal an `issued` write keeps
  `active` so nothing overwrites it: a crash after it leaves the purchase unknown,
  not refused. No write is repeated; recovery reads the chain instead, and
  no MCP tool here performs that readback.
- An approved order record is saved as `claimed` when its approval is used, and as
  `issued` right before its first request. If a start finds it as `claimed`,
  `release` in `buyer/src/reconcile.mjs` saves it as `unsent`, after which no
  request of it can start, then ends the purchase and frees the wallet. Any other
  state, and a missing one, keeps the wallet held.

## Trust boundaries

- **Untrusted:** Directory text, seller text, and RPC replies (size and time caps
  apply, and chain identity is checked against the pinned testnet record).
- **Can ask, cannot approve:** the MCP host and model never see approval links.
- **Trusted:** this host, its files, and the person at `/dev/tty`.
