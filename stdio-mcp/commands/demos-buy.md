---
description: Send DEM (human-confirmed) or inspect buyer purchase status
argument-hint: "<amount DEM> to <0x address>  |  buy <listing>"
allowed-tools: Read, mcp__plugin_demos_demos__demos_network_info, mcp__plugin_demos_demos__demos_balance
---

Purchase request: `$ARGUMENTS`

Follow the `demos-safe-flow` skill exactly.

1. Call `demos_network_info`; if writes are disabled, explain how to enable them and stop. Note the daily cap remaining.
2. For a plain DEM transfer, call `demos_tx_prepare` with `to` and `amount_dem`, tell the user in one line what is waiting (the card headline), ask them to approve or deny it off-chat, then call `demos_tx_submit` with `prepared_id` and `wait_seconds: 120` (passing `confirmation_code` only if they typed a fallback code). Show the receipt (tx hash, state, block); if `pending`, tell the user to check later with `demos_tx_get` and NOT to resubmit.
3. For a DACS listing purchase, use the buyer tools (`dacs_search`, `dacs_get_listing`, `dacs_buy`, `dacs_purchase_status`), which are registered only when both `DEMOS_WALLET_MODE=purchase-only` and `DACS_BUYER_WALLET_MODE=keystore` are set. Funded purchases remain held in this release.
