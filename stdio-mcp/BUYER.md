# Buyer wallet guide

This guide is for the person who runs the purchase server with a keystore. Funded purchases are on hold: starting and paying always refuse. `<keystore>` means the real path of the keystore file, after any symlink. CI runs `npm run build`, `npm run test:buyer:expected` and `npm run test:buyer:installed` on this server.

## Settings

`DACS_DIRECTORY_ORIGIN` is always required. `DACS_BUYER_WALLET_MODE=keystore` is the only buying mode. Without a mode only `dacs_search` works: `dacs_get_listing` refuses, and both purchase tools answer `wallet_mode_required`. The server does not start with any other mode, or while `DACS_BUYER_FIXTURE_ORIGIN` is set, even to an empty value. There is no offline mode, and an approval never goes through the MCP client.

## Limits and cost

- `DEMOS_STATE_DIR` must be an absolute path. It holds `limits.json`, the daily limit that onboarding saves. A purchase is refused if that file is missing, damaged or larger than 4096 bytes, and the message names the file and the fault.
- Give the real path of your keystore file, not a link to it. A keystore made by an older version may hold no public address; a later version will refuse it with `keystore_address_unavailable`, and this version does not check it yet. Onboarding cannot repair such a file: it makes a new wallet with a new address. Keep the old file and its recovery phrase, and move its money first.
- A purchase makes two paid writes: the order record and the payment. The network fees of both together may be at most 18 DEM. Until each write is done, the wallet holds 18 DEM for it, and the order record also pays for its storage. It holds the price and all of these amounts on the daily limit first, for example 39 or 40 DEM for a price of 1 DEM. That figure is a hold, not the cost.
- A held amount is lowered only by verified evidence of what a write used, and the used part stays charged. An unknown outcome keeps the whole amount.
- A purchase whose journal and ledger disagree stays withheld, and its debit stays charged. A damaged ledger or journal stops every purchase of that wallet.
- A file named `KILL` or `STOP` in the state directory, or `KILL` beside the keystore, also stops every purchase.

## Terminal

The server writes each approval link only to its controlling terminal. Without one, as in Claude Desktop, it refuses every approval with `approval_terminal_unavailable`. `dacs_buy` names a refusal only by a code from a fixed list: a reason of the Listing check, a declined approval, a page or terminal that cannot open, purchases switched off (also by a stop file), or a spent daily limit (`purchase_budget_cap_exceeded`, without amounts). Every other cause is `buyer_operation_refused`. To start the server, run `npm run build` and then `npm run start:buyer` in `stdio-mcp`, from an interactive shell. That command copies the built files into `buyer/dist` first. A host that starts `buyer/src/server.mjs` itself needs `node buyer/scripts/stage-config.mjs` after each build.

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

## Saved purchases

- Purchases are saved in `<keystore>.purchases.sqlite`. The server creates this file once, and `<keystore>.purchases.json` names it. It holds a secret that opens purchases, so let nobody else read it. It is one of the records to keep under Locks. Move or copy the two files only together and with the server stopped.
- `purchase_store_missing_reconciliation_required` means that the two files do not belong together. The server does not repair this and refuses until you do. If `<keystore>.purchases.json` has no `store` entry, a stop interrupted the creation: with both servers stopped, move `<keystore>.purchases.sqlite` aside, keep it, and start again. If it has one, put the right file back.
- A purchase that was not paid closes after 24 hours. One whose payment may be out stays readable for up to 30 days, so that its result can be read back. A finished purchase cannot be paid again.
- `<keystore>.purchases.json` holds at most 1,048,576 bytes. A larger file is refused, and so is a save that would pass the limit. The server changes neither.
- A `<keystore>.purchases.json` of an earlier version is refused, unchanged, and the server says so when it starts. Stop both servers. Move `<keystore>.purchases.json` and `<keystore>.purchase-initialized` aside together, with `<keystore>.purchase-approvals.json` if it exists, and keep them. Leave `<keystore>.purchase-only` and `<keystore>.purchase-budget` in place. Then start the purchase server again. Until it has started, the other server may say that no purchase wallet was ever opened with this keystore. Don't remove `<keystore>.purchase-only` because of that.
