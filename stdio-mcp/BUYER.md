# Buyer wallet guide

This guide is for the person who runs the purchase server with a keystore. Funded purchases are on hold: starting and paying always refuse. `<keystore>` means the real path of the keystore file, after any symlink. CI runs `npm run build`, `npm run test:buyer` and `npm run test:buyer:installed` on this server.

## Limits and cost

- `DEMOS_STATE_DIR` must be an absolute path. It holds `limits.json`, the daily limit that onboarding saves. A purchase is refused if that file is missing, damaged or larger than 4096 bytes, and the message names the file and the fault.
- Give the real path of your keystore file, not a link to it. A keystore made by an older version, without its public address, is refused with `keystore_address_unavailable`: create it again with onboarding.
- 18 DEM is the most a purchase can add to its price. A larger figure, such as 39 or 40 DEM for a price of 1 DEM, is a temporary hold on the daily limit and not a cost.
- A held amount is lowered only by verified evidence of what a write used, and the used part stays charged. An unknown outcome keeps the whole amount.
- A purchase whose journal and ledger disagree stays withheld, and its debit stays charged. A damaged ledger or journal stops every purchase of that wallet.
- A file named `KILL` or `STOP` in the state directory, or `KILL` beside the keystore, also stops every purchase.

## Locks

Locks are taken in this order: the wallet lock `<keystore>.purchase-lock`, the ledger lock `<keystore>.purchase-budget/spend-ledger.json.lock`, then the lock in the purchase client's own journal. No lock is removed because of its age. While the wallet lock exists, the other server does not sign with this keystore.

If a server stopped and left a lock behind:

1. Stop both servers. Confirm that the old process is gone; the wallet lock holds its `pid`.
2. Look at every record and keep it: `<keystore>.purchases.json`, `<keystore>.purchase-initialized`, `<keystore>.purchase-budget`, the state directory and the client's journal. Never delete one to regain room.
3. Release a lock in the client's journal with that journal's `releaseAbandonedLock`.
4. Remove only the lock files you confirmed as abandoned, then start the purchase server again.
5. Compare the purchase with its saved records before you try it again. Recovery only reads back what happened. It never sends a signed or sent write again.

## The marker

The purchase server creates `<keystore>.purchase-only` as the last step of its first start. From then on the other server never signs with this keystore. If neither `<keystore>.purchase-initialized` nor `<keystore>.purchases.json` exists beside the marker, no purchase wallet was ever opened with this keystore: a failed start left the marker, or you made it yourself. Only the owner of the keystore may remove it, with both servers stopped.
