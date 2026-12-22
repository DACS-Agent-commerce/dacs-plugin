# Offline buyer for terminal-attached hosts only

Install the stdio and buyer dependencies from source, then build with
`npm run build` in `stdio-mcp`. Replace the placeholder in the adjacent
[example](claude_desktop_config.buyer.json) with the absolute server path.
Claude Desktop without a controlling terminal refuses every approval.
For an interactive shell, run `npm run start:buyer` from `stdio-mcp`.
Run `node buyer/scripts/demo-offline.mjs` there for a simulated purchase.
