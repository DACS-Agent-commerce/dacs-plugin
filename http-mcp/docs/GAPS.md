# Known gaps

## A payment handed out without a grant

A native payment is handed out in three steps, each saved in a transaction of its own:

1. The server saves the event `payment_handout_marked` with a fresh id, only while the
   payment is not handed out yet.
2. The client saves the payment coordinates, the status `payment_handoff` and the event
   `payment_handoff`, once per purchase.
3. The server saves the relay capability together with the payment grant, for the
   payment that was marked with this id. Only then does the page get the payment.

A server that has no signed relay admission saves `payment_handout_ungranted` instead of
step 1 and gives the payment out without step 3.

| Saved | The signed lane reader says | What frees the wallet |
| --- | --- | --- |
| Mark, handout, grant | `unsigned` until a wallet request signs, then `signed` | The buyer's cancel, by the rules for a grant |
| Mark, handout, no grant | `unsigned`: no page got the payment | The buyer's cancel in the running server. It saves `payment_handout_closed` first, and the store then refuses a grant |
| Handout without a mark or after `payment_handout_ungranted`, no grant | `unknown` | Nothing here |

What is still missing:

- **After a restart a payment without a grant stays held**, also one with a mark. The
  cancel after a restart needs the payment's own grant.
- **A handout without a mark stays held for good.** It blocks this wallet's next purchase
  (`unresolved_payment`). Cancel, wallet report and a second `/approve` or `/handoff` do
  not free the wallet, end the purchase or issue a new capability or payment grant. The
  purchase page and the chat status show the outcome as unknown, never state that nothing
  was paid, and offer no action to pay again.
- **Another version of the server does not know the marks.** It never reads or writes
  them, because it does not open this database: the store holds triggers that name them,
  and a version with another schema refuses the file at startup with
  `purchase_state_schema_mismatch` and leaves it unchanged. There is no migration, in
  either direction.

Text shown to the buyer on the purchase page for an unknown outcome:

> It is not known whether your wallet signed or sent this payment. Do not start or pay it a second time. Keep your order number: `<id>`. This page shows the result once the server finds it on the chain.

Text shown to the buyer in chat status tools (`get_purchase_status`, `verify_deal`):

> It is not known whether your wallet signed or sent this payment. Do not start or pay it a second time. Keep your order number: `<id>`. The purchase page shows the result once the server finds it on the chain.
