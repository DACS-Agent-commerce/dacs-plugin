# Known gaps

## Process stop between payment handoff and payment grant

A native payment handoff runs in two transactions: the client commits the payment
coordinates, `payment_handoff` status and `payment_handoff` event in one transaction,
and the portal route then mints the relay capability and records the payment grant in
a second transaction.

If the server process stops between those two transactions, the store retains the
handed-out payment coordinates and status without a payment grant. The page never
received the payment payload, but the server cannot distinguish this record from a
handoff without a grant that may have reached a wallet, so the signed lane reader
answers `unknown`.

Consequence:

- The purchase stays held and blocks the buyer wallet's next purchase (`unresolved_payment`).
- Cancel, wallet report and a second `/approve` or `/handoff` do not free the wallet,
  end the purchase or issue a new capability or payment grant.
- The purchase page and chat status show the payment outcome as unknown, never state
  that nothing was paid, and offer no action to pay again.

Text shown to the buyer on the purchase page:

> It is not known whether your wallet signed or sent this payment. Do not start or pay it a second time. Keep your order number: `<id>`. This page shows the result once the server finds it on the chain.

Text shown to the buyer in chat status tools (`get_purchase_status`, `verify_deal`):

> It is not known whether your wallet signed or sent this payment. Do not start or pay it a second time. Keep your order number: `<id>`. The purchase page shows the result once the server finds it on the chain.
