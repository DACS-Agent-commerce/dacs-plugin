# Offline test replay

The replay instructions (runtime, short `TMPDIR`, browser launcher, commands, fixture cleanup and the purchase mouse-click acceptance) live in [`../docs/TESTING.md`](../docs/TESTING.md), which also ships in the package. Every check here runs against SIMULATED local fixtures; the widget-click acceptance uses recorded testnet captures over a simulated chain with the simulation response marker stripped only in the test adapter, and passing them is not ChatGPT, wallet, testnet or deployment evidence.
