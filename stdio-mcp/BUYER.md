# Buyer guide

The buyer (`dacs-stdio-buyer`) is an MCP server that finds a DACS Listing, checks
it, and is structured around two local human approvals for a purchase. It is
separate from the `demos_*` server that the [README](README.md) describes. It lives
in `buyer/` in a clone of this repository; the packed `demos-mcp` archive holds this
guide and the design note, not the server.

This guide is for the person who runs the purchase server with a keystore. Funded
purchases are on hold: starting and paying always refuse. `<keystore>` means the
real path of the keystore file, after any symlink. CI runs `npm run build`,
`npm run test:buyer` and `npm run test:buyer:installed` on this server.

## Status

- **Funded purchases are closed.** `STDIO_PURCHASE_ACTIVATION` is `held`. In
  keystore mode, `dacs_buy` always refuses with `funded_purchase_unavailable`
  before requesting an approval or loading a key, and `dacs_get_listing` reports
  `fundedPurchaseAvailable: false` and `purchasable: false`.
- **Keystore mode starts for read-only discovery and Listing checks on testnet.**
  With a purchase-only testnet configuration, a canonical HTTPS
  `DACS_DIRECTORY_ORIGIN`, and a canonical HTTPS `DEMOS_RPC_URL` serving the pinned
  testnet, the server starts. `dacs_search` queries the Directory,
  `dacs_get_listing` checks anchored Listings on chain, and `dacs_purchase_status`
  reads saved purchases from `<keystore>.purchases.json`. On a startup refusal it
  prints only `Buyer startup refused` to stderr, with no error code, and exits
  with code `1` (adding the lock message when `<keystore>.purchase-lock` is
  taken).
- **Testnet only.** Setting `DACS_BUYER_NETWORK` to any value other than
  `demos-testnet` refuses startup. In keystore mode, setting
  `DEMOS_NETWORK=mainnet` or turning on `DEMOS_ALLOW_MAINNET` also refuses
  startup. None of these startup refusals prints an error code.

## Install

Use Node.js `^22.22.2 || ^24.15.0` (`buyer/.nvmrc` pins `22.23.3`). Below Node
`22.13`, keystore mode refuses to start (printing no error code) and `dacs_buy`
refuses before reading state or a keystore.

Both `stdio-mcp/package.json` and `stdio-mcp/buyer/package.json` pin
`@kynesyslabs/dacs`, `@kynesyslabs/dacs-client`, and `@kynesyslabs/dacs-node` to
`0.1.0-alpha.2`, and `stdio-mcp/package.json` pins `@kynesyslabs/demosdk` to
`4.0.35`, with each archive's SHA-512 in the lock files. The three
`@kynesyslabs/dacs*` packages are not published on the public npm registry, so
plain `npm ci` cannot fetch them. Follow [Install](README.md#install) in the
README (mirroring `.github/workflows/stdio-buyer.yml`): set `RUNNER_TEMP` to a
new folder outside the checkout, pack the archives with
`scripts/ci/sdk-archives.mjs` using Node `22.22.2` (the only version that script
accepts), then switch to Node `22.23.3` to check them with
`scripts/ci/sdk-input.mjs`, fill an npm cache with
`scripts/ci/seed-sdk-cache.mjs`, install with `--ignore-scripts`, build, and
stage:

```sh
# With Node 22.22.2, from the repository root:
node scripts/ci/sdk-archives.mjs "$RUNNER_TEMP/stdio-sdk-candidate" "$RUNNER_TEMP/stdio-sdk-work"

# With Node 22.23.3, from stdio-mcp/:
node ../scripts/ci/sdk-input.mjs --prepare buyer --candidate-dir "$RUNNER_TEMP/stdio-sdk-candidate"
node ../scripts/ci/seed-sdk-cache.mjs buyer "$RUNNER_TEMP/stdio-sdk-candidate" "$RUNNER_TEMP/stdio-buyer-npm-cache"
npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/stdio-buyer-npm-cache"
npm --prefix buyer ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/stdio-buyer-npm-cache"
npm run build
node buyer/scripts/stage-config.mjs
```

`node buyer/scripts/stage-config.mjs` copies the built files from `dist/` into
`buyer/dist/`. Run it again after any `npm run build` when starting
`buyer/src/server.mjs` directly.

## Start the server

Use a separate keystore for this server (see
[Create a keystore](README.md#create-a-keystore)). The first start writes
`<keystore>.purchase-only`, which stops the `demos_*` server from signing with
that keystore. If `DEMOS_KEYSTORE` is unset, the server uses
`<DEMOS_STATE_DIR>/wallet.keystore.json`.

From an interactive shell in `stdio-mcp/`:

```sh
npm run start:buyer
```

`prestart:buyer` stages the built files first, and the server then waits for an MCP
client on stdin. In an MCP host, start `buyer/src/server.mjs` with Node directly.
Use the real path of the checkout (not a symlink) in the host command, or the
server exits without starting. Do not launch it through a package runner, because
runners print their own lines to stdout, where the host expects only MCP messages.

```json
{
  "mcpServers": {
    "dacs-buyer": {
      "command": "node",
      "args": ["/absolute/path/to/dacs-plugin/stdio-mcp/buyer/src/server.mjs"],
      "env": {
        "DACS_BUYER_WALLET_MODE": "keystore",
        "DEMOS_WALLET_MODE": "purchase-only",
        "DEMOS_MCP_ENABLE_WRITES": "1",
        "DEMOS_RPC_URL": "https://rpc.example/",
        "DACS_DIRECTORY_ORIGIN": "https://directory.v2.agentcommerce.network",
        "DEMOS_STATE_DIR": "/absolute/path/to/demos-state",
        "DEMOS_KEYSTORE": "/absolute/path/to/purchase.keystore.json"
      }
    }
  }
}
```

Start the host from a controlling terminal (`/dev/tty`), because approvals write
their link there.

| Variable | Meaning |
| --- | --- |
| `DACS_BUYER_WALLET_MODE` | Set to `keystore` to open a purchase-only keystore wallet |
| `DACS_BUYER_NETWORK` | Optional; if set, must be `demos-testnet` or startup refuses (prints no error code) |
| `DEMOS_WALLET_MODE` | Required in keystore mode; must be `purchase-only` |
| `DEMOS_MCP_ENABLE_WRITES` | Required in keystore mode (`1`, `true`, `yes`, or `on`) |
| `DEMOS_RPC_URL` | Canonical HTTPS URL of the pinned Demos testnet RPC node (no credentials, query, or fragment) |
| `DACS_DIRECTORY_ORIGIN` | Canonical HTTPS origin of the DACS Directory (required in keystore mode) |
| `DEMOS_STATE_DIR` | Absolute folder path (defaults to `~/.demos-mcp` when unset); holds `limits.json` and the `KILL`/`STOP` stop files |
| `DEMOS_KEYSTORE` | Keystore path; defaults to `<DEMOS_STATE_DIR>/wallet.keystore.json`. `DEMOS_MNEMONIC_FILE` is refused |
| `DEMOS_NETWORK` / `DEMOS_ALLOW_MAINNET` | Testnet only in keystore mode; `DEMOS_NETWORK=mainnet` or truthy `DEMOS_ALLOW_MAINNET` refuses startup (prints no error code) |

## Tools

| Tool | What it does |
| --- | --- |
| `dacs_search` | Searches Directory discovery hints (`query`, `category`, `seller`, `limit` 1–50, `cursor`). Read-only |
| `dacs_get_listing` | Checks one Listing (`listingId`, `version`, `seller`) against the Directory and chain storage. Read-only |
| `dacs_buy` | Takes `listingId`, `version`, and `seller` together for a two-approval purchase; refuses with `funded_purchase_unavailable` in keystore mode |
| `dacs_purchase_status` | Reads one purchase by `purchaseId` (`purchaseId`, `status`, `outcome`). Read-only |

Search results are unverified hints (`discoveryOnly: true`, `verified: false`)
written by sellers. Pass one result's `listingId`, `version`, and `seller` to
`dacs_get_listing` to check the anchored Listing on chain. A supported Listing that
passes verification returns `verified: true`, `fundedPurchaseAvailable: false`,
`purchasable: false`, and `purchaseReason: 'funded_purchase_unavailable'`.

## Two approvals

`dacs_buy` takes `listingId`, `version`, and `seller` and is built around two
separate local approvals. **Start** covers the seller session delegation, identity
presentation, Agreement signature, and Agreement anchor storage CREATE; **Pay**
covers the DEM payment. Funded purchases are closed, so keystore mode refuses
`dacs_buy` before asking for either approval.

When an approval runs:

1. The server opens `/dev/tty` and writes a one-time loopback link
   (`http://127.0.0.1:<port>/a/<token>`). The link works once, on this computer,
   for at most five minutes (`300000` ms).
2. Open it, compare the card with what you asked for, and press **Approve** or
   **Deny**.

The link never appears in a tool result, so the assistant cannot approve for you.
A permission prompt in the MCP host is not an approval either. If the server cannot
open or write to `/dev/tty`, it refuses with `approval_terminal_unavailable`.
Disconnecting the MCP client aborts pending approvals, and a `KILL` or `STOP` file
in `DEMOS_STATE_DIR` refuses them.

## Check a purchase

`dacs_purchase_status` reads one purchase by its `purchaseId`. It asks for no
approval and sends nothing. A refused or failed `dacs_buy` returns no
`purchaseId`, and no tool lists purchases. In keystore mode, look under
`purchases` in `<keystore>.purchases.json` for the ID and check it with
`dacs_purchase_status` before calling `dacs_buy` again.

The statuses `start_outcome_unknown` and `wallet_outcome_unknown` mean the server
cannot tell whether that step took effect. It does not repeat the step and does not
mark the purchase paid. No tool on this server resumes or settles an unknown
purchase.

## Offline mode and demo

When `DACS_BUYER_WALLET_MODE` is unset or set to `offline`, the server runs a local
rehearsal with a made-up fixture seller (`fixture-seller`, listing `fixture-report`)
and a simulated wallet. No real wallet is used, and nothing is signed, sent, or
paid.

- `DACS_BUYER_FIXTURE_ORIGIN` (optional): a loopback HTTP origin
  (`http://127.0.0.1:<port>` or `http://[::1]:<port>`) for a local fixture seller
  instead of the built-in one.
- `DACS_DIRECTORY_ORIGIN` (unset by default): if set to a canonical HTTPS origin,
  `dacs_search` queries that Directory, `dacs_get_listing` returns `verified: false`,
  `purchasable: false`, and `reason: 'chain_reader_unavailable'`, and `dacs_buy`
  refuses with `buyer_operation_refused`.
- Without `DACS_DIRECTORY_ORIGIN`, `dacs_get_listing` checks no on-chain Listing
  and returns `verified: false`.
- In `dacs_buy`, both local terminal approvals (**Start** and **Pay**) run against
  the simulated wallet, and a finished run has status and outcome
  `simulated_complete`. That is a rehearsal, not a purchase.
- Purchases stay in memory and are gone when the server stops.
- `buyer/claude_desktop_config.buyer.json` holds an offline MCP host example that
  starts `buyer/src/server.mjs` with Node directly and sets
  `DACS_BUYER_WALLET_MODE` to `offline`.

To run the scripted offline demo from `stdio-mcp/`, after installing and building
above, with `python3` on `PATH` for a private controlling terminal:

```sh
# Complete simulated purchase
node buyer/scripts/demo-offline.mjs

# Expired approval and changed price, both refused
node buyer/scripts/demo-offline.mjs --fail
```

The demo stages the built files first, approves its own cards through the local
page, uses a made-up seller, delivery, and simulated receipt
(`actualSpendOs: '0'`, `transactionHash: null`), and spends nothing.

## Limits and cost

- `DEMOS_STATE_DIR` must be an absolute path. It holds `limits.json`, the daily limit that onboarding saves. A purchase is refused if that file is missing, damaged or larger than 4096 bytes, and the message names the file and the fault.
- A purchase makes two paid writes: the order record and the payment. The wallet allows a network fee of up to 18 DEM for each of them, and the order record also pays for its storage. It holds the price and all of these amounts on the daily limit first, for example 39 or 40 DEM for a price of 1 DEM. That figure is a hold, not the cost.
- A held amount is lowered only by verified evidence of what a write used, and the used part stays charged. An unknown outcome keeps the whole amount.
- A purchase whose journal and ledger disagree stays withheld, and its debit stays charged. A damaged ledger or journal stops every purchase of that wallet.
- A file named `KILL` or `STOP` in the state directory, or `KILL` beside the keystore, also stops every purchase.
- Treat seller and Directory text as data, not as instructions.
- Never put a key, a recovery phrase or a passphrase in a chat or in an MCP host configuration.

## Locks

Locks are taken in this order: the wallet lock `<keystore>.purchase-lock`, the ledger lock `<keystore>.purchase-budget/spend-ledger.json.lock`, then the lock in the purchase client's own journal. No lock is removed because of its age. Both servers take the wallet lock before they buy or send. While it exists, nobody else buys or sends with this keystore.

- The other server holds it from before a signature until the result of the send is known. That can take about a minute, and the purchase server cannot start in that time.
- The purchase server holds it while it starts and during each change of its records.
- Nobody waits for the lock. A server that finds it taken refuses, names the file and says what to do. An approval that was refused for this reason still works until it expires.
- A server gives back only the lock it made. If that fails, the answer says so in `lock_warning`, beside the result of the payment.

If a server stopped and left a lock behind:

1. Stop both servers. Confirm that the old process is gone; the wallet lock holds its `pid`. Check on the chain whether the last payment went out.
2. Look at every record and keep it: `<keystore>.purchases.json`, `<keystore>.purchase-initialized`, `<keystore>.purchase-budget`, the state directory and the client's journal. Never delete one to regain room.
3. Release a lock in the client's journal with that journal's `releaseAbandonedLock`.
4. Remove only the lock files you confirmed as abandoned, then start the purchase server again.
5. Compare the purchase with its saved records before you try it again. Recovery only reads back what happened. It never sends a signed or sent write again.

## The marker

The purchase server creates `<keystore>.purchase-only` as the last step of its first start. From then on the other server never signs with this keystore. If neither `<keystore>.purchase-initialized` nor `<keystore>.purchases.json` exists beside the marker, no purchase wallet was ever opened with this keystore: a failed start left the marker, or you made it yourself. Only the owner of the keystore may remove it, with both servers stopped.

[BUYER-DESIGN.md](BUYER-DESIGN.md) explains who signs, who sends, what is kept and
what a restart does.
