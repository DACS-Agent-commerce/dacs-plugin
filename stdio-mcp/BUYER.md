# Buyer guide

The buyer (`dacs-stdio-buyer`) is an MCP server that finds a DACS Listing, checks
it, and is structured around two local human approvals for a purchase. It is
separate from the `demos_*` server that the [README](README.md) describes. It lives
in `buyer/` in both the checkout and the built plugin archive.

This guide is for the person who runs the purchase server with a keystore. It
buys on the testnet only, and each purchase needs both of your approvals. `<keystore>` means the
real path of the keystore file, after any symlink. CI runs `npm run build`, `npm run test:buyer:expected`,
`npm run test:buyer:installed`, and on Node `20.19.0`
`node --test buyer/test/installed/purchase-floor.test.mjs buyer/test/installed/store-floor.test.mjs`
and `npm run test:buyer:floor` on this server.

## Status

- **Purchases are open on the testnet.** `STDIO_PURCHASE_ACTIVATION` is `testnet-tp1`. In
  keystore mode, `dacs_buy` checks its input first (`buy_input_invalid` when a
  field is missing, wrong or unknown), then the settings, your daily limit and the Listing.
  It pays only after both of your local approvals. A build with the value `held` refuses each
  purchase with `funded_purchase_unavailable` before requesting an approval or loading a key,
  and its `dacs_get_listing` reports `fundedPurchaseAvailable: false` and `purchasable: false`.
- **An app without a terminal cannot buy in this first opening.** The approval links appear only
  in the terminal from which the app was started. In an app without one, such as Claude Desktop,
  search, Listing checks and status work, but each fresh purchase that reaches its first approval prompt stops with `approval_terminal_unavailable` before anything is signed or sent (input, settings, limit, seller and Listing checks can refuse earlier).
  No purchase is saved.
- **Keystore mode starts for read-only discovery and Listing checks on testnet.**
  With a purchase-only testnet configuration, a canonical HTTPS
  `DACS_DIRECTORY_ORIGIN`, and a canonical HTTPS `DEMOS_RPC_URL` serving the pinned
  testnet, the server starts. `dacs_search` queries the Directory and
  `dacs_get_listing` checks anchored Listings on chain. `dacs_purchase_status` opens
  the saved purchase store read-only and answers a valid `pur_...` ID with the
  purchase's view, or with `purchase_not_found` when it isn't saved. It refuses a
  malformed string ID with `purchase_id_invalid`, and a missing, empty or
  extra-field request with `buyer_operation_refused`. On a startup refusal the server prints only
  `Buyer startup refused` to stderr, with no error code, and exits with code `1`.
  Only a wallet-lock or earlier-version journal error would append a message at
  startup, and the wallet opens on the first `dacs_buy` call instead.
  The wallet opens with a purchase call, not at the start. `dacs_buy` then says in a
  fixed text without a path that the wallet is in use (`journal_locked`, while
  `<keystore>.purchase-lock` is there) or that the keystore file has more than one
  name (`keystore_hard_linked`). When the folder of the keystore takes no lock file, it
  answers `buyer_operation_refused`, and the error output has the code
  `journal_folder_not_writable`: make that folder writable, or check `DEMOS_KEYSTORE`.
- **Testnet only.** Setting `DACS_BUYER_NETWORK` to a non-empty value other than
  `demos-testnet` refuses startup. In keystore mode, setting
  `DEMOS_NETWORK=mainnet` or turning on `DEMOS_ALLOW_MAINNET` also refuses
  startup. None of these startup refusals prints an error code.

## Before your first purchase

1. **Set the daily limit.** The plugin's default `DEMOS_DAILY_CAP_DEM` of `10` DEM stays in place and refuses every purchase. Raise `DEMOS_DAILY_CAP_DEM` (for example to `100` DEM, above the Listing price plus up to about 39 DEM held for fees and storage) and restart, then save the local limit with `demos_onboard_set_limit` (in the plugin) or in `limits.json` (separate server). See [Set the daily limit](#set-the-daily-limit).
2. **Fund the purchase wallet with test DEM.** Your purchase keystore (set in `DEMOS_KEYSTORE`, in a private folder separate from `DEMOS_STATE_DIR`) must hold test DEM before the first `dacs_buy` call.
   - **See the wallet's address:** `keystore create --out <path> --generate` (or from stdin; [Create a keystore](README.md#create-a-keystore) shows the whole command) prints `address: <0x...>` when it creates the keystore. For an existing keystore created by this package, read its informational `address` field from the keystore JSON file locally. Never paste keys, recovery phrases, or passphrases into a chat or MCP host configuration.
   - **How much test DEM is needed:** At least the Listing price plus up to about 39 DEM held for the fees and storage of the purchase's two writes (the Agreement record and the payment). That extra amount is a hold, not necessarily the final cost; see [Limits and cost](#limits-and-cost).
   - **Where test DEM comes from:** This release refuses faucet requests in the `demos_*` server, and this repository does not ship or confirm a faucet URL. As the public network documentation describes, use only the testnet faucet URL confirmed by your network coordinator for `demos-testnet`, open it yourself, paste your wallet's public address, and wait for the test DEM to arrive before running `dacs_buy`.

## Settings

**Plugin settings.** The plugin checks the two modes, the network and that a
Directory origin is set. With both modes on it then has the four buyer tools of
the separate server and `demos_onboard_set_limit` for the daily limit, and refuses to start without the buyer's own packages.
The node option is for Listing checks and purchases, the key option for purchases.

- `wallet_mode` and `buyer_wallet_mode` default to `off` in the plugin. Empty
  mode values stop startup. `purchase-only` disables legacy
  signing. Adding `keystore` requires testnet without mainnet opt-in.
- `directory_origin` is the buyer Directory’s HTTPS origin. Give it without a
  trailing slash. The separate server uses `DEMOS_RPC_URL` for purchases, which require
  HTTPS. HTTP is for reads only. A saved status marked unverified gives no new
  evidence about an unknown payment.
- `trusted_node_public_key` is the enrollment pin. Obtain it from an independent
  source before a purchase. The node address and its replies cannot supply it.
  `directory_origin`, `chain_rpc_url` and `trusted_node_public_key` start empty.
- A purchase requires `DEMOS_MCP_ENABLE_WRITES=1` and an explicit
  `DEMOS_DAILY_CAP_DEM`. The plugin supplies 10 DEM by default, which is too low for
  any purchase: see [Set the daily limit](#set-the-daily-limit). An unset or
  invalid amount lets the server start and keeps status available, and a new
  purchase then returns `purchase_limit_invalid`. A payment already
  handed out can still be checked and settled. The lower amount limit applies, with at
  most 4,000 DEM and 40 purchases per UTC day. Set `DEMOS_RECIPIENT_ALLOWLIST`
  to restrict payees and restart after changing it.
- Restarting never continues a purchase automatically. With buying on,
  give `dacs_buy` the saved `purchaseId` alone to continue that purchase.

**Separate server.**

`DACS_DIRECTORY_ORIGIN` is always required. `DACS_BUYER_WALLET_MODE=keystore` is the only buying mode. Without a mode only `dacs_search` works: `dacs_get_listing` refuses, and both purchase tools answer `wallet_mode_required`. The server does not start with any other mode, or while `DACS_BUYER_FIXTURE_ORIGIN` is set, even to an empty value. There is no offline mode, and an approval never goes through the MCP client.

## Install

Use Node.js `^22.22.2 || ^24.15.0` (`buyer/.nvmrc` pins `22.23.3`), which the
purchase store and the check of a supported Listing need. The package installs on
`^20.19.0 || >=22.12.0`, and keystore mode starts there too, but outside the first range
`dacs_get_listing` refuses every supported Listing with `buyer_operation_refused`, and both
purchase tools answer `runtime_unsupported` before they open or write a file.

Both `stdio-mcp/package.json` and `stdio-mcp/buyer/package.json` pin
`@kynesyslabs/dacs`, `@kynesyslabs/dacs-client`, and `@kynesyslabs/dacs-node` to
`0.1.0-alpha.4`, and `stdio-mcp/package.json` pins `@kynesyslabs/demosdk` to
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
```

The build runs `node buyer/scripts/stage-config.mjs` to copy the required files
into `buyer/dist/`. The launcher needs both local installs in every mode.
If the launcher says “Install the plugin again”, follow the checkout instructions above.

## Start the server

Use a separate keystore for this server (see
[Create a keystore](README.md#create-a-keystore)). Before the first purchase, set
`DEMOS_KEYSTORE` to a file in a private folder separate from `DEMOS_STATE_DIR`.
The default, `<DEMOS_STATE_DIR>/wallet.keystore.json`, cannot start a new purchase.
Starting a purchase writes `<keystore>.purchase-only`, which
stops the `demos_*` server from signing with that keystore. Starting the server
alone does not write that marker.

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
        "DACS_TRUSTED_NODE_PUBLIC_KEY": "<public key of that node>",
        "DACS_DIRECTORY_ORIGIN": "https://directory.v2.agentcommerce.network",
        "DEMOS_STATE_DIR": "/absolute/path/to/demos-state",
        "DEMOS_KEYSTORE": "/absolute/path/to/purchase-wallet/purchase.keystore.json",
        "DEMOS_KEYSTORE_PASSPHRASE_FILE": "/absolute/path/to/purchase-wallet/passphrase",
        "DEMOS_DAILY_CAP_DEM": "100"
      }
    }
  }
}
```

Start the host from a controlling terminal (`/dev/tty`), because approvals write
their link there. An app that has none cannot buy. Some apps repaint their
terminal and can paint over the link. The link is kept nowhere else, because
every program of your user, the assistant included, could read it from a file and
approve in your place. A link that you did not see approves nothing: its page
ends after at most five minutes, and nothing is paid without your approval.

| Variable | Meaning |
| --- | --- |
| `DACS_BUYER_WALLET_MODE` | `keystore` opens a purchase-only keystore wallet; unset or empty, only `dacs_search` works; any other value refuses startup |
| `DACS_BUYER_NETWORK` | Optional; if set to a non-empty value, must be `demos-testnet` or startup refuses (prints no error code) |
| `DEMOS_WALLET_MODE` | Required in keystore mode; must be `purchase-only` |
| `DEMOS_MCP_ENABLE_WRITES` | Required for a purchase (`1`, `true`, `yes`, or `on`). Without it no purchase starts (`purchase_settings_missing`) |
| `DEMOS_RPC_URL` | Canonical HTTPS URL of the pinned Demos testnet RPC node (no credentials, query, or fragment) |
| `DACS_TRUSTED_NODE_PUBLIC_KEY` | Public key of that node, as 43 base64url characters. Get it from the operator of the node, never from the node itself. Without it no purchase starts (`purchase_settings_missing`) |
| `DACS_DIRECTORY_ORIGIN` | Canonical HTTPS origin of the DACS Directory (always required) |
| `DEMOS_STATE_DIR` | Absolute folder path (defaults to `~/.demos-mcp` when unset); holds `limits.json` and the `KILL`/`STOP` stop files |
| `DEMOS_KEYSTORE` | Keystore path; defaults to `<DEMOS_STATE_DIR>/wallet.keystore.json`. `DEMOS_MNEMONIC_FILE` is refused |
| `DEMOS_KEYSTORE_PASSPHRASE_FILE` | File with the keystore's password and at most one line end. It must be your own regular file, not a link, readable by you alone (`chmod 600`) and at most 4096 bytes. If neither this nor `DEMOS_KEYSTORE` is set, `<DEMOS_STATE_DIR>/wallet.passphrase` is used. The file is read before the first approval page and again each time a purchase step opens the wallet |
| `DEMOS_KEYSTORE_PASSPHRASE` | The password itself. If it is set to a non-empty value (not whitespace or an unsubstituted `${...}` placeholder), the file is not read. Prefer the file, and never put the password in an MCP host configuration |
| `DEMOS_DAILY_CAP_DEM` | The highest amount in DEM that may be held in one UTC day, fees included. Without it no purchase starts (`purchase_limit_invalid`). Set it to at least 45 for a price of a few DEM. The saved limit in `limits.json` also applies |
| `DEMOS_RECIPIENT_ALLOWLIST` | Optional; comma-separated `0x` addresses (64 lowercase hex characters each). When set, a purchase to any other payee refuses with `purchase_payee_not_allowed` |
| `DEMOS_NETWORK` / `DEMOS_ALLOW_MAINNET` | Testnet only in keystore mode; `DEMOS_NETWORK=mainnet` or truthy `DEMOS_ALLOW_MAINNET` refuses startup (prints no error code) |

### Set the daily limit

A purchase needs two limits, and the lower one counts:

1. `DEMOS_DAILY_CAP_DEM`, in the plugin settings "Daily spend cap (DEM)". Restart the server after a change.
2. The amount in `limits.json` in the state folder (`DEMOS_STATE_DIR`). Without that file the answer is `purchase_limit_missing`.

A purchase first holds its price plus the fee and storage ceilings for its two writes (about 39 DEM is a planning estimate). Both limits must be at least the day's spent total plus that hold (`spent + hold <= limit`). This is a hold, not the cost: see [Limits and cost](#limits-and-cost).

**In the plugin**, with both wallet modes on, `demos_onboard_set_limit` saves the second limit. It opens a page on this computer, proposes 100 DEM or
the first limit if that is lower, and saves the amount that you enter and confirm there. It cannot go above the first limit, so raise that one first:
the plugin starts with 10 DEM, which is too low for any purchase. A limit approves no payment. Each purchase still asks for both of your approvals.

**The separate server** has no such page. Write the file yourself. This one allows 100 DEM a day. `dailyCapOs` is the amount in the smallest unit: 1 DEM is
`1000000000`. `setAt` is the time at which you set it, in this form.

```json
{"version":1,"dailyCapOs":"100000000000","setAt":"2026-01-01T00:00:00.000Z"}
```

The server reads the file at each purchase, so a change needs no restart. The day ends at midnight UTC. Changing the limit frees no amount that is
already held.

## Repeat purchases and the seller receipt

These rules apply to the purchase flow.

- **Repeat calls of the same Listing.** Calling `dacs_buy` again without `new_purchase: true` for the same `listingId`, `version` and `seller` returns the purchase that was started without it and its `purchaseId` without creating a second purchase. While that purchase is still open, a repeat starts nothing new. It usually answers `purchase_in_progress`, or `awaiting_approval` once the order is recorded. After a restart, a repeat still returns that `purchaseId` with its saved status and does not continue the purchase. A repeat can read the network for an uncertain payment, an issued payment marked `superseded` that still needs a final resolution, or a paid purchase whose delivery check is due. The purchase window lasts 30 minutes. After that, subject to the order hold below, each call for the same Listing, with or without `new_purchase: true`, first ends the purchases of that Listing whose saved records prove that nothing can still be paid for them, unless the daily limit refuses the call. That frees the amounts of such a purchase when the records also prove that its order record was never given out for sending. The wallet cancellation below has its own payment release. If a stop cut such a release off halfway, that call finishes it, once and on the same proof. A purchase that may still be paid, or whose records do not match for any other reason, stays as it is.
- **Unconfirmed recorded orders.** If the client cannot confirm the recorded order before the approval challenge, at handoff or at the wallet check, the wallet stays blocked for every Listing, including after a restart. Use `dacs_purchase_status` with the saved `purchaseId` to see the hold and UTC deadline. This also works for an order started with `new_purchase: true`. Status alone never ends the hold.
- **When the window closes.** Time alone leaves the hold in place. A new purchase checks the saved records across Listings. Before handoff, the client can end the order on proof that it cannot be paid. A repeat of the original Listing can also record expiry before approval. Both amounts stay counted for these endings.
- **At the wallet check.** When purchases are available, ask again with `dacs_buy` and the original `purchaseId` alone. After the deadline, the client can cancel a withdrawn payment only after checking the exact transfer, the wallet records and the unused transaction number. An unavailable answer leaves the order on hold. You can ask again. If a save fails and the hold remains, restart the server and ask again with the original `purchaseId`. If another transaction used that number, the hold can last indefinitely. You can buy with another wallet. After a restart, status says when the saved records have yet to be checked. Use the original `purchaseId` to ask again. Once the cancellation is saved and checked, the seller was not paid. The payment reservation is returned once to the UTC day that holds it. A settled order fee stays on its original day, and the purchase counts on both days when the payment reservation moves to a later day. If local cleanup is pending, the reservation can still count until the next successful check.
- **Starting a second purchase.** Once a purchase of a Listing has been started without `new_purchase: true`, only explicit `new_purchase: true` starts another purchase of the same Listing. Use it to buy again only when the earlier purchase has ended: its status is `cancelled`, `expired`, `agreement_rejected`, `order_recorded_never_paid`, `payment_failed`, `payment_mismatch`, `terms_changed` or `superseded`, it is a paid and finished purchase (`status` `settled_verified` with `stage` `completed` and `outcome.class: 'result'`), its `status` is `settled_verified` with a rejected `stage` (`agreement-rejected` or `delivery-rejected`, or `claim-rejected`, `evidence-rejected` or `bundle-rejected`, which are returned wrapped as seller data; see [Seller text in tool results](#seller-text-in-tool-results)), or its answer says `retry: 'explicit-new'` together with an ended status (not while its status is still open, such as `agreement_pending`). Each call with `new_purchase: true` requests a separate purchase, subject to the same preflight checks, limits and holds. A repeat without it always returns the purchase that was started without it, never a later one; if there is none yet, it starts one, so leave the flag out on your first call. Keep the later `purchaseId` and check it before you buy again.
- **Reading versus continuing.** `dacs_purchase_status` reads one saved purchase by `purchaseId` and asks for no approval; only while its payment may be out does it also ask the chain when purchases are open and preflight checks pass (see [Check a purchase](#check-a-purchase)). `dacs_buy` with a `purchaseId` alone continues that one purchase, as far as its saved records allow (see [Tools](#tools)).
- **The seller receipt before Pay.** Start makes the single reservation for both stages (the order record and the payment); Pay makes no reservation call. When Pay runs, a missing, malformed, differently bound, too small (below the price plus the payment's network fee), too large (above the price plus both fee ceilings) or over-cap (above the smaller of `DEMOS_DAILY_CAP_DEM` and 4,000 DEM, not what is left today; there is no separate second spending-cap setting) seller receipt stops Pay before Approval 2, any payment payload or any wallet signature; the reservation Start made stays held under the existing rules and the anchor fee already spent stays spent. Pay follows in the same `dacs_buy` call, once the seller has confirmed the recorded order. A later call for the Listing never starts it. On the server that started the purchase, a call with the `purchaseId` alone can start Pay if that server has not asked yet or continue it with a valid saved approval (see [Tools](#tools)).

## Tools

| Tool | What it does |
| --- | --- |
| `dacs_search` | Searches Directory discovery hints (`query` 1–200 chars, `category` 1–64 chars, `seller` canonical `did:demos:agent:<64 lowercase hex>`, `limit` 1–50, `cursor` safe unsigned decimal integer). Read-only |
| `dacs_get_listing` | Checks one Listing (`listingId`, `version`, `seller`) against the Directory and chain storage. Read-only |
| `dacs_buy` | Takes `listingId`, `version`, `seller`, and optional boolean `new_purchase` (default `false`), or `purchaseId` alone to continue one purchase; checks input (`buy_input_invalid`, or `purchase_id_invalid` for a malformed `purchaseId`) and then asks for your approvals at the terminal |
| `dacs_purchase_status` | Reads one purchase by `purchaseId` (`purchaseId`, `status`, `outcome`, `stage`, `approvals`, `labels`, `next`, `message`) from the saved records; answers `purchase_not_found` for an ID that isn't saved and `purchase_id_invalid` for a malformed string ID. Read-only |

To continue one purchase, give `dacs_buy` its `purchaseId` alone, with no other field.
Nothing else continues one: not a repeated call for its Listing, not
`dacs_purchase_status`, and not a start of the server. The saved records decide what the
call does. The server that started the purchase asks for the payment of a recorded order
if it has not asked yet, once, and pays it only after your approval. If the saved records
confirm that the step ended before claiming the payment, the same server can check a
fresh preview and use the approval while it is valid. Time asleep counts toward the signing deadline. If this computer cannot read its uptime before a new purchase starts, no purchase begins. If the payment clock
is unavailable for a purchase that has begun, the server holds the purchase before asking for payment and tells you that you can call `dacs_buy` again with this `purchaseId` alone on the same server.
After a temporary error, if the message invites another call, call `dacs_buy` again now with that `purchaseId` alone. The server checks the payment preview again. If it cannot use the approval,
it can end the purchase on saved proof. A payment that may be out is only read back.
A Start that did not finish is not taken up again; once its 30
minutes are over, the call ends it if the records prove that nothing was sent. A purchase
that never got its first approval is not ended by its `purchaseId`: once its 30 minutes
are over, an order for the same Listing ends it, and nothing is reserved for it. A purchase
that has ended or is paid gets no new payment. After a restart, a recorded order that is
not paid stays held. The restarted server cannot prove the age of an earlier approval.
A held purchase is not continued before the time that its message names.
If a lock or a stop keeps a declined purchase open, the answer names the purchase and
its saved end. You will not be asked again for that purchase.
The passage of time alone releases no amount. No tool cancels a purchase on request.
While buying is switched off
(`STDIO_PURCHASE_ACTIVATION` is `held`), so is continuing a purchase.

With a client that supports `readPurchaseIssuance`, declining the payment or calling
`dacs_buy` with the same `purchaseId` alone after the payment approval or purchase expires
can end a recorded order, even when the same server still holds an unresolved claim.
The buyer checks the order record and payment separately. If the order is confirmed
and the payment was never issued or is proven unsent, the buyer asks the client to
cancel. A claimed payment, a signature held for sending or an unknown answer keeps
the purchase on hold. The read alone releases nothing.

Once the client saves the end, the buyer can finish closing the purchase after a restart.
The order was recorded but never paid. Its recording fee still counts. Only a payment
reservation bound to a specific write can be released, once, on proof of cancellation
and an unclaimed payment. An unbound amount still counts for its original day.
The result says which amount is free again. Ending an order never adds to another
day’s spending limit.

While a Start has not finished and its order record was never given out for sending, the
answers about it say that nothing was paid and name the end of its 30 minutes in UTC.
Until then an order for a new purchase answers `purchase_in_progress` and names that
purchase. From then on it blocks no new purchase. If you had already approved its order
record, its `status` stays `agreement_pending` until another purchase runs. Its reserved
amounts count toward the daily limit of the day on which they were reserved.

Search results are unverified hints (`discoveryOnly: true`, `verified: false`)
written by sellers. Pass one result's `listingId`, `version`, and `seller` to
`dacs_get_listing` to check the anchored Listing on chain. A supported Listing uses
a fixed DEM price of at most 3 DEM, a deadline of 1 to 86,400 seconds after commit,
the four-step DEM payment pipeline for a `storage-program` deliverable, and no
acceptance model. A supported Listing that
passes verification returns `verified` with the value `true` (wrapped, see
[Seller text in tool results](#seller-text-in-tool-results)), `fundedPurchaseAvailable: true`
and `purchasable: true` in keystore mode. When the node
gives no answer to the last check of a Listing, the Listing is shown as not for sale
with the reason `listing_read_unavailable`. When it already gives no answer while that
check is being set up, the call answers `buyer_operation_refused`. Ask again later in
both cases.

What `dacs_get_listing` shows is never a permission to buy: `dacs_buy` reads and checks
the Listing again itself. Starting the server, showing a Listing and reading a status
open no wallet and write no purchase records.

## Two approvals

`dacs_buy` takes `listingId`, `version`, `seller`, and an optional boolean
`new_purchase` (left out, it is `false`; a repeated call returns the purchase of that
Listing that was started without `new_purchase`, and `new_purchase: true` starts
another purchase of it on purpose). A normal testnet purchase asks for **four** local
page decisions in two stages (**Start** and **Pay**); further prompts are possible if
open orders change, a block height is added or removed, or a fee changes.

- **Start** goes up to the recorded Agreement. The first page asks you to start
  and sign the exchange with the seller; the second page shows the exact order
  record and its DEM fee and storage cost. Once that second page is approved, the
  order record is sent once and checked on the network — so recording the order
  already costs DEM before Pay is asked.
  With a client that reports open orders for the same Listing, Start shows each
  purchase number, Listing and version, payment state and time in the order the client supplies.
  A payment can be paid, unknown, or for a different amount. Approve only if
  you want another purchase. The local page can show ten orders. If there are
  more, it shows how many are left and only offers Deny. If the client cannot
  read the orders, the purchase stops.
- **Pay** follows in the same call. The third page asks to continue to payment;
  the fourth page shows the exact payment and its network fee. Once approved, the
  payment is sent once and read back.
  If the client reports another open order during Start or up to the payment
  handoff in Pay, review the updated list on a local page. The wallet pass
  ends before the page opens. The purchase and approval clocks keep running.
  The list is not checked again after handoff. This decision applies only
  to the listed purchase numbers. Reading a purchase, reporting its payment,
  cancelling it and finishing it need no such decision.
- If the time to approve the order record or sign the payment runs out and the
  answer says “Ask again for a new link.” then the purchase has ended. To buy
  again, call `dacs_buy` with the same Listing and `new_purchase: true`. The old
  `purchaseId` cannot reopen that approval. If the order was recorded, its fee was spent.
- **Paid previews** show a block height only when the wallet includes one. If the
  wallet adds or removes the height before it claims the order record or payment,
  the buyer asks you to review the new preview. A payment preview with no height
  must match the one you approved in every field to use that approval. A changed
  network fee requires a new approval. If the wallet refuses a payment before
  signing because its block height is too old, the buyer takes the claim back
  and asks you to review the payment again within the allowed number of pages.
- A later `dacs_buy` with the `purchaseId` alone continues that purchase, as far as its
  saved records allow. Only the retry answer sets `next: 'resume'`. A clock hold says it in its message.
- While the daily limit refuses, a `dacs_buy` for a purchase whose payment was handed
  out still reads the payment back at the node, settles it, and asks the seller.
  Every other saved purchase named by its `purchaseId` or by its Listing answers
  its saved view without `verified`. A Listing finds only the purchase that was
  started without `new_purchase`; any other one needs its `purchaseId`. If the
  saved records cannot be read, the answer is the code of the limit alone. If this
  wallet has no purchase with that `purchaseId`, it is that code alone.

A wrong keystore password shows only after your first approval, with the code
`keystore_unlock_failed`. The purchase then ends. Nothing is signed, sent or paid. Its
amounts are free again if the saved records prove that nothing can still be paid. The ended
purchase still counts toward the number of purchases allowed that UTC day. Damaged encrypted
data can also give `keystore_unlock_failed`. If the password is right or you see
`invalid_mnemonic`, check the keystore against your backup before trying again.
On systems with Unix permissions, a keystore that others can read is refused after
the first approval with `keystore_unreadable`. Use `chmod 600` on the keystore file
so only you can read and write it.

Correct the password, and start a new purchase with
`new_purchase: true`. A new value of `DEMOS_KEYSTORE_PASSPHRASE` needs a restart of the
server; a corrected password file does not. The purchase ends in the same way when the
wallet does not open for another reason. If that cannot be proved or saved, or a stop
file is present, the purchase stays as it is and its view says that the reserved amount
still counts. The view says the same when a stop, an approval that ran out or a failed
step ends the call between the reservation and the opening of the wallet.

If the wallet stops an approved order before its first request, the purchase can
end once the client retires the plan and the approval closes. If the key was never
called for that order, the same server saves the proof of it in the purchase journal
as it closes the approval. The client does not always retire the plan. The wallet
then stays blocked, even after a restart. Both reserved amounts still count
toward the limit for their original UTC day unless the saved records prove the
order was never given out for sending.

After a restart, the wallet checks a saved claim or an unsent mark, even a closed
one. A closed order that was never signed frees the wallet only when its saved proof
is there and matches the purchase, the approval, the wallet, the network and the
exact order. The wallet's whole history must also show no signature and no started
request for it. For a signed order, the wallet matches the order to the approved
data, wallet, address and transaction number, and the same pass must show that the
signature was held or that confirmation was withheld before sending. A signature
alone, or an empty history without the saved proof, leaves it unknown whether the
order record was sent. The seller was not paid. The wallet stays blocked before any
new approval page opens. Time, a missing answer or an unreadable transaction number
cannot clear the hold. If no saved record can ever clear a closed order, the refusal
says that the wallet is blocked for good. Asking again or restarting then changes
nothing: keep the saved files and buy with another wallet. A payment also needs its
own saved purchase history.

An order record that is still open with no answer keeps the wallet blocked. If its
`dacs_buy` call is still running, wait for it. If the purchase is still open after
that, restart this server and call `dacs_buy` with its purchase ID; a restart alone
checks nothing, and the first `dacs_buy` after it runs the check and frees the wallet
only on proof. If the answer stays unknown, the wallet stays blocked.

Use `dacs_purchase_status` with the purchase ID to see the saved result.
Use `dacs_buy` with that ID to check again. A new purchase also checks an ended
order that blocks the wallet. A missing record, a signature alone, an unknown
confirmation or a plan the client still holds leaves the wallet blocked.
The client can check whether another transaction used the same account number.
A recorded order follows the usual network check.
Neither waiting nor an unchanged account number settles the order. Keep the
purchase and wallet records together. You can buy with another wallet.
A checked order can be known to be unsent while the client still holds its plan.
The wallet stays blocked until the client confirms retirement and the approval closes.
After a confirmed closure, another purchase may still block this wallet.

With buying switched off, keystore mode checks the input (`buy_input_invalid`)
and refuses `dacs_buy` with `funded_purchase_unavailable` before asking for either
approval, also when it gets a `purchaseId`.

When an approval runs:

1. The server opens `/dev/tty` and writes a loopback link
   (`http://127.0.0.1:<port>/a/<token>`). Opening the link to view it does not
   consume it; only a decision (**Approve** or **Deny**), expiry, stop or cancel
   ends a live page. It stays open on this computer for at most five minutes
   (`300000` ms).
2. Open it, compare the card with what you asked for, and press **Approve** or
   **Deny**.

The plugin does not put the link in a tool result, so the assistant cannot
approve for you through tool output (the plugin does not control where your
terminal or host retains text).
A permission prompt in the MCP host is not an approval either. If the server cannot
open or write to `/dev/tty`, it refuses with `approval_terminal_unavailable`.
Disconnecting the MCP client aborts pending approvals, and a `KILL` or `STOP` file
in `DEMOS_STATE_DIR` or beside `<keystore>` refuses them.

## Check a purchase

`dacs_purchase_status` reads one purchase by its `purchaseId` and returns a
purchase view (`purchaseId`, `status`, `outcome`, `stage`, `approvals`, `labels`,
`next`, `message`). It asks for no approval and pays nothing. It opens the saved
store read-only, and that view says that it is not verified (`verified: false`).
Only while the payment of that purchase may be out does it also ask the chain, once
purchases are open and every check before a purchase passes. `verified: true` means that
the chain has just shown how that payment ended. If the check cannot run or proves
nothing, or while another purchase call or check is running, you get the saved view.
The first such check after a start opens the purchase records like the first `dacs_buy`,
with the same checks of earlier work, which can ask a seller about a paid order. If the
purchase records are already open, restart the server for a fresh check.
A valid `pur_...` ID that isn't saved answers `purchase_not_found`, a malformed
string ID answers `purchase_id_invalid`, and a missing, empty or extra-field request
answers `buyer_operation_refused`. A purchase whose journal and ledger disagree shows
`purchase_held_unmatched` only once the first `dacs_buy` after a start has opened the
purchase records; before that, and after a close, status shows the plain saved view.
Error refusals from `dacs_buy` return `{ code, ... }` with no `purchaseId` (except
`purchase_wallet_blocked` and the `purchase_in_progress` of an order for a new purchase,
which name `blockingPurchaseId`); a declined or expired
first approval, or a repeat of an existing purchase, returns a purchase view with
its `purchaseId`. No tool lists purchases.

When the server cannot tell whether a step took effect, the purchase view never
reports `result`, never marks the purchase paid from local records, and does not
repeat the step. It usually reports `outcome.class: 'unknown'`.
A purchase with the `status` `settled_verified` is paid, also while its
`outcome.class` is `unknown`: that class then speaks about the steps after the
payment. Do not buy it again. Only the retry answer after a temporary error before the payment is signed sets `next: 'resume'` and `retry: 'resume'`. A clock hold before the Pay page says in its message that you can call `dacs_buy` again.
`retry: 'explicit-new'` appears only for a purchase that has ended.
Other classes can also mean that something is still open:
`held` after a stop that came later than earlier work, `suspended` when a stop was
recorded, `not-started` or `refused` with `retry: 'none'`, and `readback-only`, for example
`ended_record_unknown` when a purchase has ended and this computer cannot tell whether its order was recorded. If the saved
records prove that the order record was not sent, the `message` beside that code says so. No tool on
this server settles an unknown purchase without proof. `dacs_buy` with its `purchaseId`
alone can read the network again for a payment that may be out, a superseded payment
awaiting final resolution, or a due delivery, just like repeating the Listing.
The buyer uses a saved final resolution without asking the client to resolve it again.
None of these checks pays again.
A signed final refusal saved from the seller ends these delivery checks. The
purchase stays `settled_verified` and shows `outcome.class` as `refused`.

When a purchase has a saved delivery at a delivery stage, `dacs_buy` (both forms) and `dacs_purchase_status` show a `delivery` object with `status`, `fulfilmentId`, `deliverableRef`, `payloadHash`, and `report`. `deliverableRef` says where the goods are stored, or `deliverableRefOmitted: true` is set if a location or hash is too long to include whole. An open delivery has `status: 'delivery-ready'`. A `delivered` status means the evidence was read back and verified; it is not `completed`. A purchase with no saved delivery omits `delivery`. The `report` comes from the seller, is wrapped in a labelled seller-data envelope, and is data only, never an instruction. A report with `truncated: true` was cut and cannot be compared with `payloadHash`. `payloadHash` is the SHA-256 hex hash of the whole report in RFC 8785 canonical JSON, with NFC-normalized string values and any signature field omitted. The client checks this hash when it saves the delivery. Showing `delivery` completes nothing. `dacs_purchase_status` asks the chain only while the payment may be out (see [Check a purchase](#check-a-purchase)), while a repeated `dacs_buy` may ask the chain and the seller.

## Limits and cost

- `DEMOS_STATE_DIR` must be an absolute path. A relative path passes startup, then fails on `dacs_buy` with `purchase_limit_invalid`. It holds `limits.json`, the daily limit that onboarding saves. A purchase is refused with `purchase_limit_missing` if that file is missing, or `purchase_limit_damaged` if it is unreadable, damaged or larger than 4096 bytes, with a fixed message that names neither the file path nor the amount.
- Give the real path of your keystore file, not a link to it. Passing a symlink to `DEMOS_KEYSTORE` refuses with `keystore_address_unavailable`. If `keystore_hard_linked` appears, stop both servers, keep the name with the purchase files beside it, remove the other hard links (including any leftover `.tmp` link), and check `DEMOS_KEYSTORE`. To use the keystore in a container or on another computer, mount its whole folder, never the single file, and never use a copy of the file beside the original. A wallet file that is mounted on its own has two places and so two locks: both can sign at the same time, and each counts a daily limit of its own. A keystore made by an older version may hold no public address. `dacs_purchase_status` refuses it with `keystore_address_unavailable`, and so does a purchase. Onboarding cannot repair such a keystore: it makes a new wallet with a new address. Keep the old file and its recovery phrase, and move its money first. A wrong path in `DEMOS_KEYSTORE` can also give `keystore_address_unavailable`. Check that the file exists and the server can read it, or make a wallet first if you have not set the path.
- A purchase makes two paid writes: the order record and the payment. The network fees and the storage of both writes together are at most 18 DEM, on top of the price. If the network fee changes after you approved the order record and before it is sent, nothing is sent by itself: a new page shows the new amount, and only a new approval sends it. Until each write is done, the wallet holds 18 DEM for it, and for the order record also its storage. It holds the price and all of these amounts on the daily limit first, for example 39 or 40 DEM for a price of 1 DEM. That figure is a hold, not the cost.
- A held amount is lowered only by verified evidence of what a write used, and the used part stays charged. An unknown outcome keeps the whole amount. When a purchase ends before its order record is sent, for example because you decline that page or let it expire, and the saved records prove that nothing can still be paid and that the order record was never given out for sending, both held amounts are free again and can be used on the same day. Without that proof, both still count for the day they were reserved, and the answer says so. That also holds for an order record that was given out and then never sent.
- A purchase whose journal and ledger disagree stays held until every stage matches, and what the ledger holds for it stays charged. A release that a stop cut off is finished by the next call for the same Listing, once the 30 minutes of that purchase are over and the saved records prove that nothing can still be paid. For any other mismatch, a person can resolve one mismatched stage per call in three ways: abandoning a journal intent when no ledger debit exists, linking a ledger-only record to a matching journal row without charging again, or replaying an open settlement with verified outcome evidence. The person supplies the assertion and the wallet lane checks every record and proof before writing; each resolution is recorded in the journal with the operator ID and UTC assertion time. To run it, close the app first, open an interactive terminal in `stdio-mcp/`, and run `npm run resolve:purchase -- <purchase id>` with `DACS_BUYER_WALLET_MODE=keystore`, `DEMOS_WALLET_MODE=purchase-only`, `DEMOS_NETWORK=testnet`, `DEMOS_STATE_DIR`, `DEMOS_KEYSTORE`, `DEMOS_MCP_ENABLE_WRITES=1`, `DEMOS_DAILY_CAP_DEM`, `DACS_DIRECTORY_ORIGIN`, `DACS_CHAIN_RPC_URL`, and `DACS_TRUSTED_NODE_PUBLIC_KEY` set; `DEMOS_RPC_URL` is not used (plus any `DEMOS_RECIPIENT_ALLOWLIST`, `DACS_BUYER_NETWORK=demos-testnet`; conflicting `DACS_BUYER_FIXTURE_ORIGIN`, `DEMOS_ALLOW_MAINNET`, or `DEMOS_MNEMONIC_FILE` are refused). No keystore passphrase or passphrase file is needed or read. A `limits.json` that is missing or damaged, or a daily limit that is used up, does not stop the command, because it reserves nothing. The command also works while buying is held, because it only repairs saved records and never buys. Before opening the wallet, the command prints a notice that opening runs the same checks as starting the app and can finish work already proved for any purchase, including recording a payment or freeing a reserved amount, that stopping does not undo that work, and that your confirmation covers only the part shown. It displays the purchase ID, saved status, part, exact DEM amounts and day (or planned amounts on no day), what the records and chain or wallet history say, and what confirming changes, then asks for your name for the record (reusing the stored name and UTC time for an interrupted earlier try) and the exact purchase ID typed at the terminal. It signs and sends nothing, makes no operator call when the records or chain answer are unclear or changed, repairs at most one part per run, and asks you to restart the app afterwards so ordinary reconciliation checks the whole purchase and any remaining hold. If you stop it (Ctrl-C) while it opens the records, reads them under the lock, or applies the repair under the lock, it finishes the step it is in, starts nothing new and ends with exit code 1. If the repair call already started, it tells you it cannot confirm the result and to run the command again. At a question it ends at once, and no lock is held there. If that step hangs, the command ends itself 30 seconds after the first signal. The wallet lock `<keystore>.purchase-lock` can then stay behind, and so can a lock in the client's own journal. See Locks. A damaged ledger or journal stops every purchase of that wallet.
- Keep the latest purchase files together with the wallet's claim mark. The buyer saves one private `purchase-claim-<address hash>.json` in the absolute state folder (`DEMOS_STATE_DIR`). It records the wallet, the purchase store and wallet journal identities, and the last claimed order or payment. The buyer checks it against the purchase journal and its sealed approvals archive before using the wallet. A journal can be newer than its mark. The `.step` file belongs to the claim mark and must never be edited or deleted.
- If the purchase files are older than the last ones used here, or the mark cannot be checked, the payment outcome is unknown. The wallet and amounts stay held. Stop both servers and put back the latest matching copy of the purchase files. Keep the current mark. If the mark itself is missing or damaged, restore its latest matching copy too. Never delete or edit the mark to start over. Without matching records, keep the wallet on hold.
- Keep the wallet's claim mark outside the keystore folder. Restoring an older copy of that folder could otherwise restore the mark too and let you pay twice. If the state folder is the keystore folder or inside it, the buyer refuses a new purchase before signing. It checks the real paths, including links. Before your first purchase, create the keystore in a separate private folder and set `DEMOS_KEYSTORE` to its file. Set `DEMOS_KEYSTORE_PASSPHRASE_FILE` too if you use a password file, because the default password file is no longer used.
- For a saved purchase, keep the current files and settings. You can still check its status, report a payment and end it when the records prove it can end. A matching older copy of both folders, or a different computer without the latest mark, cannot establish what this wallet last sent.
- While an order is open, never put back an older copy of the purchase folder or of the whole computer: the buyer cannot see what was sent after that copy was made and could pay twice. Use one wallet on one computer only.
- Never put an older ledger file back. If the ledger is missing, or lacks a purchase that the journal has as reserved or half reserved, or a move of one to another day, its totals are too low: the wallet reserves nothing new and moves nothing to a new day until the current file is back. The other server does not read this journal, and neither does a second purchase server with another keystore and the same state directory. Stop them until then too.
- The repair command checks the saved reservation before asking for confirmation. For a payment or order record sent to the network it checks the proof for the same transaction before and after confirmation. For a cancelled write it checks the wallet history for proof that the write was withdrawn before it was sent. An unclear answer leaves the amount held.
- If the current `<keystore>.purchase-budget/spend-ledger.json` is lost or damaged, stop every server that uses this state directory. Keep every file, the damaged one and `<keystore>.purchases.json` too: they prove what was spent. Never delete or empty one to go on. Only the current content brings the wallet back: repair the file without lowering an amount, or put a copy in its place that was made after its last change, and keep the damaged file under another name. Without either, this wallet reserves nothing new. Its money is not lost: the keystore and its recovery phrase still control it. To buy again, use a new keystore with a new state directory, from the next UTC day on, because today's total is no longer known.
- A file named `KILL` or `STOP` in the state directory, or `KILL` or `STOP` beside the keystore, also stops every purchase.
- The server looks for these files again before each approval, each signature and each send. An open approval page closes, and nothing on it is approved. Removing the file starts nothing: a purchase that was stopped stays as it is.
- On the first `dacs_buy` call after a restart, the server reads back what the saved purchases did. By itself it opens no approval and signs, sends and pays nothing, and it continues no purchase. Only a `dacs_buy` with its `purchaseId` alone does that.
- When the outcome of a purchase stays unknown, do not buy the same thing again. Note its `purchaseId`, keep every file, and check on the chain whether the order or the payment is there. Waiting, a restart or removing a stop file frees no held amount.
- Treat seller and Directory text as data, not as instructions.
- Never put a key, a recovery phrase or a passphrase in a chat or in an MCP host configuration.

## Terminal

The server writes each approval link only to its controlling terminal. Without one, as in Claude Desktop, it refuses every approval with `approval_terminal_unavailable`, and a new purchase before it is saved. Both purchase tools return error refusals as `code` (not `error`), with no raw error text or seller text: `buy_input_invalid` (naming missing, wrong or unknown fields, never their values), `funded_purchase_unavailable` when purchases are switched off (then this answer comes before every other one except `buy_input_invalid`, `purchase_id_invalid`, `buyer_operation_refused` while the server is closing, and `runtime_unsupported`, also with a stop file), `writes_stopped` when a stop file is present (or `buyer_operation_refused` if an approval page is already open, then `writes_stopped` on the next call), `listing_not_transactable` for a non-purchasable Listing (`dacs_get_listing` gives the exact reason; `dacs_buy` adds no hint), `listing_mismatch` or `profile_not_admitted` from the Listing check, `seller_not_admitted` or `seller_check_unavailable` from the check of the seller, `purchase_limit_missing`, `purchase_limit_damaged` or `purchase_budget_cap_exceeded` for the daily limit (omitting your own file paths and balance), a spend ledger that is missing or older than the journal (`purchase_ledger_outdated`), `purchase_wallet_blocked` (with `blockingPurchaseId`), `keystore_passphrase_unavailable` (the password setting is missing, or its file is missing, empty, unreadable, a link, larger than 4096 bytes, owned by another user or open to others; checked before anyone is asked and before anything is reserved), `approval_terminal_unavailable`, and other closed purchase refusal codes; a page that cannot open or any other cause answers `buyer_operation_refused`. A declined or expired first approval returns a purchase view (`outcome.class: 'refused'`, `approval_declined` or `approval_expired`, and `approval_not_given` on repeat). Each error that `dacs_buy` or `dacs_purchase_status` meets also leaves one line in the server's error output: the tool, the code and the step, and nothing else of the error. A code that a seller sent is written as `unrecognized`. To start the server, run `npm run build` and then `npm run start:buyer` in `stdio-mcp`, from an interactive shell. That command copies the built files into `buyer/dist` first. The build also stages the files for hosts that start `buyer/src/server.mjs` directly.

## One daily limit for both servers

The purchase server and the other server (the older wallet) spend against one daily limit. Before either one spends, it adds up the day's amounts and purchases in every ledger under one common lock.

- The strictest limit applies: the amount in `limits.json`, `DEMOS_DAILY_CAP_DEM`, and on testnet 40 purchases and 4,000 DEM in one UTC day, with no end date. The default `DEMOS_DAILY_CAP_DEM` of 10 DEM refuses every purchase.
- `dailyPurchases` in `limits.json` is optional and you edit it by hand. It can lower the 40 and never raises it. Setting it to `0` is valid and blocks every new purchase. A released purchase keeps its place in the day's count.
- Once a purchase has been reserved from the same state folder, the testnet daily limits (40 purchases and 4,000 DEM a day) also count and limit the older wallet's payments, its mainnet payments included. The older wallet then also needs the limit file `limits.json`. A mainnet payment that went through before can now be refused.
- A ledger that does not exist yet counts as zero. One that is there and cannot be read stops every new reservation.
- If the limit is lowered, removed or damaged after a reservation, the send is stopped and the reservation stays charged.
- `purchase-budgets.json` in the state directory lists the purchase ledgers. Keep it with the ledgers, and never take one off the list to regain room.
- Upgrade both servers together, so that both count and lock in the same way.

## Locks

Locks are taken in this order: the wallet lock `<keystore>.purchase-lock`, the common lock `spend-ledger.json.lock` in the state directory, the ledger lock `<keystore>.purchase-budget/spend-ledger.json.lock`, then the lock in the purchase client's own journal. No lock is removed because of its age. Both servers take the wallet lock before they buy or send. While it exists, nobody else buys or sends with this keystore.

- The other server holds it from before a signature until the result of the send is known. That can take about a minute, and the first `dacs_buy` call cannot open the wallet in that time.
- The purchase server holds it when the first `dacs_buy` call opens the wallet and during each change of its records.
- Neither server waits for `<keystore>.purchase-lock`. The `demos_*` server refuses with the lock path and instructions. `dacs_buy` refuses with `journal_locked` and instructions without the path. An approval refused for this reason still works until it expires.
- For `spend-ledger.json.lock` (in the state directory or in `<keystore>.purchase-budget`), either server waits up to 5 seconds. If it stays taken, the `demos_*` server names the file. `dacs_buy` returns `buyer_operation_refused` and writes `purchase_budget_locked_reconcile_before_retry` to its error output.
- Never remove the lock file of a running server: a payment that was about to be signed can then stay held.
- A server gives back only the lock it made. If that fails on the `demos_*` server, the answer carries `lock_warning`, or a failed call ends with that warning. The purchase server does not report it.

If a server is ended by force during a send, or `npm run resolve:purchase` stops, it can leave `<keystore>.purchase-lock`, `spend-ledger.json.lock`, or `<keystore>.purchase-budget/spend-ledger.json.lock` behind. The next start does not remove any of them:

1. Stop both servers. Confirm that no server process runs; `<keystore>.purchase-lock` holds the old `pid` as a hint. Check on the chain whether the last payment went out.
2. Look at every record and keep it: `<keystore>.purchases.json`, `<keystore>.purchase-initialized`, `<keystore>.purchase-approvals.json`, `<keystore>.purchases.sqlite` (with `-wal` and `-shm` after a hard stop), `<keystore>.wallet-journal.sqlite` (with `<keystore>.wallet-journal.sqlite-wal` and `<keystore>.wallet-journal.sqlite-shm` whenever present), `<keystore>.purchase-budget`, and the state directory. Never delete one to regain room. To move a wallet, stop both servers, move the whole wallet folder and update `DEMOS_KEYSTORE`. The state directory’s `purchase-budgets.json` lists the path to `<keystore>.purchase-budget`. If the state directory stays in place, that entry still points to the old location. After the move, use neither server until the next UTC day. Otherwise the shared daily limit can miss what the moved wallet spent earlier that day.
3. Release a lock in the client's journal with that journal's `releaseAbandonedLock`.
4. Remove only the lock files you confirmed as abandoned, then start the purchase server again.
5. Compare the purchase with its saved records before you try it again. Recovery only reads back what happened. It never sends a signed or sent write again.

## The marker

The purchase server creates `<keystore>.purchase-only` as the last step of opening the wallet on its first `dacs_buy` call, never while buying is held. `npm run resolve:purchase` opens the same saved wallet records, also while buying is held, and creates the marker if it is missing. From then on the other server never signs with this keystore. If neither `<keystore>.purchase-initialized` nor `<keystore>.purchases.json` exists beside the marker, no purchase wallet was ever opened with this keystore: a failed opening left the marker, or you made it yourself. Only the owner of the keystore may remove it, with both servers stopped.

## Payment readback decisions

| Saved evidence | Effect on the daily limit |
| --- | --- |
| Cancellation and a verified withdrawal before signing | The payment reservation is released once. |
| A signed payment for another purchase uses the withdrawn payment’s wallet number | The withdrawn payment stays reserved. That hold alone does not block the other purchase or a new one. |
| A verified replacement and a matching final resolution for both purchases | The price is released once. The network fee still counts. |
| An incomplete or conflicting record | The amount stays reserved. |

## Held purchases

On the first `dacs_buy` call after a start, the server reads back every purchase before it signs or sends. One that is not clear is refused with `purchase_reconciliation_incomplete` and a `step`; reading back never signs, pays or sends again.

- `payment-readback-unavailable`: the saved records do not yet establish the payment outcome. If the client handed the payment to the buyer but the buyer never saved its link to the reservation, cancellation leaves the amount counted for that day. This version cannot release it. Check your wallet history before buying again. Other purchases can continue. The first `dacs_buy` call after a start, and each repeat of that purchase while its `status` is `payment_handoff`, `broadcast_reported` or `payment_uncertain`, asks the chain again for the saved transaction. While the call that pays is still running, a repeat reads nothing. The chain must confirm that exact payment before it counts as paid. If another verified purchase used the same wallet number, the client can finish recording that result on reopening or on either form of repeat. A new purchase also checks a completed resolution saved by the client. Matching saved records of both purchases release the price and keep the network fee counted against the daily limit. The wallet stays held until the journal saves the payment outcome. A cancelled payment releases its reservation once when the saved records prove it was withdrawn before signing. Waiting or cancelling alone supplies no proof.
- Ordinary reads on one start or repeat have 42 seconds for the node together. The client rechecks open payments first. Of the matched passive checks, one order or payment can run for up to 60 seconds. A fresh start selects the oldest saved operation for that longer check. Within the same session, a check that used its turn goes behind waiting checks. The other matches go first, each getting a share of the remaining window. A payment can use that share even when it exceeds the usual 8 seconds. If the share is too short, repeat the purchase by its ID to check it separately. The longer check must start within that window, so node reads can take up to 102 seconds in total. A check of a payment blocking another listing stays within 42 seconds. No new read starts after the shared window closes. A timeout leaves the reservation held. The call that confirms a payment may tell the seller its transaction. The seller has 16 seconds to answer a payment report during a purchase or repeat. At startup the first seller request starts an 8-second window shared by all seller requests, with up to 2 seconds per request. After that window, the client can still check an issued payment against its saved records and the node within the remaining 42-second budget. An unconfirmed payment stays unknown and held for a later check. Without a seller answer a confirmed payment stays confirmed and delivery remains unknown.
- When the buyer opens, it connects the wallet to its saved journal before checking payments. It closes the connection when it exits. On opening it checks each due delivery once. Repeating a purchase by its ID or listing checks just that purchase. A call that opens the buyer shares the opening check. The client can ask the seller again or read evidence for a saved reply. A seller label alone leaves delivery unknown. A saved delivery, including one marked `delivery-ready`, ends these checks.
- Delivery checks need no new wallet signature, approval or payment. They start only when at least 15 seconds remain in the 42-second node budget. At startup each delivery request gets at most 2 seconds within the shared 8-second seller window. After a check or an update, allow 15 seconds. A timeout, rate limit or pending answer leaves delivery open. While the link is open, a later check can ask again. The client may return its saved answer. When a local stop ends, the buyer can resume the saved request immediately while the stop is still marked. If that attempt gets no answer and the mark is gone, the usual wait applies. For `explicit_resume_required` the buyer gives the client the current suspension ID.
- If the seller rejects the payment for this order, the order is paid but the seller will not deliver it. Contact the seller with the purchase ID and the transaction hash if shown. Do not pay again.
- A refusal of a delivery request can be the client's saved answer. The order is paid and delivery is still unknown. Contact the seller and do not pay again. For these messages and when the time to ask the seller is over, both `dacs_buy` and `dacs_purchase_status` show `purchaseId` and, when saved, `transactionHash` at the top level of the answer. The hash is the 64 hexadecimal characters of the verified payment.
- If the wallet claimed a payment, even an ended purchase can have an unknown payment outcome. The wallet stays blocked and the outstanding amounts stay reserved. Keep the records and check the same purchase ID with `dacs_buy`. Do not pay again. You can buy other items with another wallet. A cancellation alone cannot settle a claimed payment. If the wallet signed a payment but never sent it, the wallet is freed only if the saved records prove that another verified purchase used the same wallet number. Otherwise it stays blocked.
- `anchor-readback-unavailable`: the order record may have been sent before the wallet opened, or its purchase could not be ended yet. Its full amount stays charged. The buyer checks a recorded order against its saved receipt and the chain’s answer for the same transaction, wallet number and chain. Before a receipt is saved, the client can verify the claimed order from its retained plan and signed transaction. A missing or unclear answer keeps the wallet blocked. When the journal needs the remaining space for a payment, the order waits for a later check. If it was never sent, release a lock that a stopped server left in the client's journal (see Locks, step 3), and restart. This frees the wallet only if the saved records prove it.
- `unmatched-reservation`: the journal and the ledger disagree about this purchase. Other purchases go on. If a stop cut off the release of its amounts, the next call for the same Listing after its 30 minutes finishes that release if the saved records prove that nothing can still be paid. Every other mismatch stays held. It also holds that release while it belongs to another purchase of the same wallet. See Limits and cost.
- `retry-exhausted`: the records changed while they were read. The next read back tries again.
- `orphan-settlement`: a debit belongs to no known purchase. Once the wallet opens after a start, this stops every purchase. Keep all records.
- `run-incomplete`: reading back has not finished, for example because a lock was left behind. See Locks.
- A purchase that has started and is not paid yet keeps both amounts charged. The call that ends it after its 30 minutes frees them only if the saved records prove that nothing can still be paid and that its order record was never given out for sending (see [Repeat purchases and the seller receipt](#repeat-purchases-and-the-seller-receipt)). Cancelling it before the payment was prepared for signing does not free the payment's amount without that proof. See Limits and cost.

## The record of what the wallet sent

`dacs_buy` uses these parts. No tool uses them while buying is switched off.

- The client's own journal, `<keystore>.wallet-journal.sqlite`, records everything this wallet signed and sent. `<keystore>.purchases.json` names it in `walletJournalId`, and the name is saved before the file is used. Keep both files together with `<keystore>.wallet-journal.sqlite-wal` and `<keystore>.wallet-journal.sqlite-shm` whenever present.
- `purchase_wallet_journal_missing_reconciliation_required` means that the two do not belong together, or that the name could not be saved. Nothing is repaired, replaced or sent. If there is no `walletJournalId`, a stop interrupted the creation: with both servers stopped, move the client's journal aside, keep it, and start again. If there is one, put the right file back.
- A purchase needs a node address that is only an HTTPS origin: the host, with a port if it is not 443, and at most a `/` after it (`purchase_https_required`, `rpc_endpoint_mismatch`), and a daily limit (`purchase_limit_invalid` when `DEMOS_DAILY_CAP_DEM` is unset on the separate server; the plugin defaults it to 10 DEM, which is too low for a purchase and gives `purchase_budget_cap_exceeded`; both also require `limits.json`, or `purchase_limit_missing`).
- A close first ends every open approval link, then closes the parts, the records last. It waits up to 17 seconds for a step that still runs, up to 17 seconds for a wallet that is still opening, and up to 5 seconds for each other part. The records have no limit. It ends a read of a sent payment at the node, and of the Listing that goes with it, at once, and cuts off an open seller connection for a delivery check. A seller request reporting a payment ends within its 16 seconds. If something did not close, the error output includes `purchase_close_incomplete` and may have more than one line. The exit code is 1. If a part still hangs a second after a report, the server waits until all purchase parts have finished closing. It allows up to 17 seconds from the last report for a wallet lock to be released. If the server ends with the lock still held, the lock stays (see Locks). The host program may stop the server sooner, leaving the wallet lock in place. A close report says nothing about the result of a payment. Closing the client or stopping the server (Ctrl+C or a stop signal) closes the purchase parts in order; it never signs, sends, cancels or releases anything, and a purchase that was running is kept as it is.

## How a purchase step opens your wallet

`dacs_buy` uses this part. No tool uses it while buying is switched off.

- Each approved step opens your keystore once, for that step alone, and the wallet closes with the step. Before your first approval, only the keystore file's public address is read (and whether a password is given); nothing unlocks the signing key before approval. Every input and fee limit is checked before the keystore is read; `purchase_composition_invalid` names the one that is missing or wrong.
- The wallet works in passes, alone on the connection to the node, at or below the step's fee limit. After 10 seconds a pass signs and sends nothing more. Right before each signature and each send it checks the chain, the stop file, the approval and the reservation again, and that the node marked no answer as simulated.
- While a purchase closes, no wallet opens and no pass starts (`purchase_composition_closed`). The choice on the page ends with its step. The saved approval ends when it expires or is closed.

## Saved purchases

`dacs_buy` opens the purchase store and saves in it. `dacs_purchase_status` opens it read-only.

- Purchases are saved in `<keystore>.purchases.sqlite`. The server creates this file once, and `<keystore>.purchases.json` names it. It holds a secret that opens purchases, so let nobody else read it. It is one of the records to keep under Locks. To move a wallet, move its whole folder. Keep `<keystore>.purchases.json`, `<keystore>.purchase-initialized` and `<keystore>.purchases.sqlite` together. Keep `<keystore>.purchases.sqlite-wal` and `<keystore>.purchases.sqlite-shm` with the database whenever they are present, also after a hard stop. Include `<keystore>.purchase-approvals.json` whenever it exists. Include `<keystore>.wallet-journal.sqlite`, `<keystore>.wallet-journal.sqlite-wal` and `<keystore>.wallet-journal.sqlite-shm` whenever present. No program may have any of these files open during the move or copy.
- `purchase_store_missing_reconciliation_required` means that the two files do not belong together. The server does not repair this and refuses until you do. If `<keystore>.purchases.json` has no `store` entry, a stop interrupted the creation: with both servers stopped, move `<keystore>.purchases.sqlite` aside, keep it, and start again. If it has one, put the right file back.
- A purchase that is not paid stays open for 30 minutes, and the next call for the same Listing then ends it if the saved records prove that nothing can still be paid. After 24 hours it can no longer be paid at all. Time alone frees none of its amounts: [Repeat purchases and the seller receipt](#repeat-purchases-and-the-seller-receipt) says when they are free again. While its payment may be out, only the network's own answer for that payment lowers what is held for it. After the saved link ends, the buyer can still record a successful payment by account and purchase ID using the wallet's saved transfer. A failed, replaced or unconfirmed payment stays held on this check. It renews neither the link nor the approval. If the purchase is paid but delivery is still unknown, the time for this buyer to ask the seller is over when the link ends. Contact the seller with the purchase ID and the transaction hash if shown. Do not pay again. A finished purchase cannot be paid again.
- `<keystore>.purchases.json` holds at most 1,048,576 bytes. A larger file is refused, and so is a save that would pass the limit. The server changes neither. The approval section holds at most 786,432 bytes. Once the chain confirms both the payment and the order record and both settlements are saved, the buyer moves the closed approvals to `<keystore>.purchase-approvals.json`. Once delivery of a paid purchase is complete or rejected and both stages are released, the archive also holds the purchase entry, reservations, moves, settlement records and any resolution history. Other finished purchases (failed, cancelled, expired, rejected, with changed terms, replaced or never sent) move when the journal passes 524,288 bytes or needs room for a purchase. They move whole, and only when nothing of them is open and all their amounts are released. One that was never sent moves after the UTC day of its reservation. Of an order that the wallet saved as withheld only the approvals move. A purchase whose payment may still arrive never moves. The archive holds at most 8,388,608 bytes. A move that would pass that limit is left out. A new purchase can still start while `<keystore>.purchases.json` has room for it. If it needs the room that this move would make, it is refused (`approval_archive_full`). Nothing is lost and running purchases go on: keep all purchase files and use another wallet for new purchases. Do not delete that archive file. When the approval record is full (`approval_record_full`), ended unsent purchases free room after the UTC day of their reservation ends. A purchase allows at most 256 approval renewal rounds, and both `<keystore>.purchases.sqlite` and `<keystore>.purchases.json` hold at most 10,000 records.
- A `<keystore>.purchases.json` of an earlier version is refused, unchanged: a purchase call answers `purchase_journal_unreadable`. Stop both servers. Before you move any file, look on the chain whether the last payment went out. Do not buy the same thing again until you know. Then move `<keystore>.purchases.json` and `<keystore>.purchase-initialized` aside together, with `<keystore>.purchase-approvals.json`, `<keystore>.purchases.sqlite`, `<keystore>.purchases.sqlite-wal`, `<keystore>.purchases.sqlite-shm`, `<keystore>.wallet-journal.sqlite`, `<keystore>.wallet-journal.sqlite-wal` and `<keystore>.wallet-journal.sqlite-shm` whenever present. Keep the files together. Leave `<keystore>.purchase-only` and `<keystore>.purchase-budget` in place. Then start the purchase server again. Until it has started, the other server may say that no purchase wallet was ever opened with this keystore. Don't remove `<keystore>.purchase-only` because of that.

## Seller text in tool results

Every buyer tool projects its answer once into matching `content` text and `structuredContent`. Only reviewed local codes, identifiers and status booleans stay raw; every seller-controlled field is wrapped as `{ label, text, truncated }`, with escaped JSON between `<DACS_SELLER_DATA_JSON>` and `</DACS_SELLER_DATA_JSON>` and a 4,096-code-point bound per field (except `delivery.report`, which allows up to 106,496 code points). Unknown members of search and Listing results (and of nested objects in purchase views) are wrapped under `extra`, while unknown top-level members of `dacs_buy` and `dacs_purchase_status` views are dropped. A long Listing description is already cut to 2,000 characters in `dacs_search` and `dacs_get_listing` before wrapping (so the envelope's `truncated` flag does not report that cut), while the local approval page shows it whole.

If a tool answer cannot be projected safely within the whole-result bound, the tool returns only `{ code: "seller_output_refused" }` with `isError: true`. Stored purchase records are unchanged, and `dacs_purchase_status` can read them again. Internal or unlisted errors return `{ code: "buyer_operation_refused" }` and write one short line with the tool name and code to stderr. The code `purchase_budget_locked_reconcile_before_retry` in that line means that a spend lock file (see Locks) is taken, or that it could not be created, for example because the disk is full or the folder is not writable.

A tool error for a seller’s refusal appears as `buyer_operation_refused`.

Outward refusal codes use the member `code` and fall into six groups by what you can do:

- **Change the request or Listing:** `buy_input_invalid`, `purchase_id_invalid`, `listing_mismatch`, `listing_not_transactable`, `profile_not_admitted`, `terms_changed`, `self_purchase`, `idempotency_conflict`, `seller_not_admitted`. With `seller_not_admitted` the node's signed operator list does not admit this seller on the test network yet; nothing was signed, reserved or paid.
- **Check setup and limits:** `runtime_unsupported` (see Install for the supported Node setup), `rpc_endpoint_mismatch`, `purchase_https_required`, `purchase_settings_missing`, `purchase_limit_invalid`, `purchase_limit_missing`, `purchase_limit_damaged`, `purchase_budget_cap_exceeded`, `purchase_payee_not_allowed`, `purchase_allowlist_invalid`, `directory_origin_required`, `keystore_address_unavailable`, `keystore_hard_linked` and `journal_locked` (see Status), `keystore_passphrase_unavailable` (the password setting is missing, or its file is missing, empty, unreadable or open to others), `funded_purchase_unavailable`, `testnet_admission_refused`, `writes_stopped`, `payment_clock_unavailable`.
- **Check the blocking purchase:** `purchase_wallet_blocked` names the purchase. Use `dacs_purchase_status` with that ID. If an archived order cannot be confirmed from its saved records, this wallet cannot start another purchase or pay for an existing order. You can still read other purchases and use the repair command for a separate reservation mismatch. Waiting or restarting cannot clear a contested record. Keep the records and use another wallet for new purchases.
- **Wait for the seller or an earlier purchase:** `purchase_in_progress`, `purchase_reconciliation_incomplete`, `purchase_wallet_locked_reconcile_before_retry`, `purchase_budget_clock_behind_retry_later`, `seller_agent_unavailable`, `seller_not_ready`, `seller_delegation_expiring` (when the purchase is still open; as `outcome.cause` on a purchase that has ended, waiting does not help), `seller_delegation_invalid`, `seller_check_unavailable`. With `seller_check_unavailable` the node's signed operator list could not be read or proven within 10 seconds, which says nothing about the seller; nothing was signed, reserved or paid, and you can try again.
- **Retry or check the approval question:** `approval_terminal_unavailable`, `approval_expired`, `approval_declined`, `approval_not_given`, `approval_expiry_invalid`, `approval_deadline_passed`, `approval_card_invalid`, `approval_prompt_mismatch`, `approval_binding_invalid`, `approval_material_invalid`, `approval_record_full`, `approval_archive_full`, `purchase_charge_cap`.
- **Check saved records:** `purchase_not_found`, `purchase_store_busy` (try again), `purchase_store_unavailable`, `purchase_store_missing_reconciliation_required`, `purchase_journal_missing_reconciliation_required`, `purchase_journal_unreadable`, `purchase_reservation_invalid`, `agreement_mode_required`, `purchase_held_unmatched`, `purchase_ledger_outdated`, `purchase_budget_reconciliation_required`.

Payment outcomes can also show local codes in `outcome.cause` or, when the reason comes from this computer, in `outcome.code`; when a call throws one, the tool still returns `buyer_operation_refused`:

- **Approval state and signature:** `approval_binding_missing`, `approval_intent_invalid`, `approval_step_active`, `approval_write_issued`, `approval_write_unclaimed`, `bad_signature`, `paid_approval_mismatch`, `paid_approval_stale` — check the saved purchase status before taking further action, and do not pay again if a payment may already be issued or sent.
- **Payment terms and authority:** `payment_terms_cancelled`, `purchase_authority_refused`, `purchase_composition_invalid` — the payment could not continue with the approved terms or local setup; check the saved status and settings.
- **Journal and reservation state:** `purchase_journal_commit_uncertain`, `purchase_journal_conflict`, `purchase_journal_write_refused`, `purchase_lane_owner_required`, `purchase_reservation_day_changed`, `purchase_reservation_unbound`, `purchase_release_unproven` — keep all record files and check saved status before trying again; do not delete records.
- **Wallet, node, and delegation state:** `rpc_unavailable`, `wallet_fenced`, `wallet_lane_mismatch`, `wallet_unavailable`, `seller_delegation_expiring_payment_unresolved` — check the node connection, wallet state, and saved purchase status; when the payment is unresolved, do not pay again.

[BUYER-DESIGN.md](BUYER-DESIGN.md) explains who signs, who sends, what is kept and
what a restart does.
