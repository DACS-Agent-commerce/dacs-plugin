# Historical tester package (vendored SDK snapshot, simulated fixtures)

This page describes the earlier tarball that bundled the vendored SDK. Its SDK
version and packaging steps below belong to that snapshot. Current dependencies
are pinned in `../package.json` and `../package-lock.json`; `CI.md` describes how
their candidate archives are built, checked and installed from a seeded cache.

This page explains how that tester tarball is made and checked, what that
check proves and what it does not. This partial-v2 build has **not** been accepted. Every
live wallet/testnet check and the ChatGPT connection are still outstanding.
The external security review is on hold. Nothing here is a real plugin transaction.

## Making the artifact

- The tarball is made with `npm pack --offline --ignore-scripts` in `http-mcp/`.
  It is named `dacs-agent-commerce-dacs-chatgpt-plugin-1.0.0.tgz`. With
  `--json`, npm prints a report of its integrity and file list; save that as
  `pack.json` next to the tarball to check it later.
- The tarball contains only the source it was packed from. A later fix is not in
  it until that source is packed again.
- A tarball is identified **only** by its SHA-256 and the source it was packed
  from. An older tarball is not this artifact, even if it has the same file name
  and version.
- npm records each file's mode from the packing filesystem. Pack from a checkout
  whose files others can read (0644 or 0755), or the installing user may not be
  able to read them. No check in this repository covers the modes.
- The package ships `bin/`, `src/`, `public/`, `skills/`, `docs/`,
  `plugin.json`, `mcp.json`, `../.env.example` (placeholders only),
  `../README.md` and `package.json`. It bundles no dependency: the SDK packages
  are installed at the exact versions `package.json` names. It does **not** ship
  `test/`, `scripts/`, `wallet-build/`, `.env`, databases, keys, seeds or
  reports.

## Checking the artifact (`test/current-package-smoke.test.mjs`)

Set `DACS_TEST_CHROME` to the Chrome executable for the installed wallet case.
Run the test from a source checkout.

```sh
node --test --test-concurrency=1 test/current-package-smoke.test.mjs
```

The test packs the checkout itself. To check a tarball you already have, set
`DACS_CURRENT_PACKAGE_TGZ` to its path, with `pack.json` next to it. The test
checks:

1. **Receipt:** npm's integrity, shasum, entry count and file list match the
   exact tarball bytes.
2. **Source binding:** every entry has the same bytes as the checkout. The entry
   set equals what the `files` allowlist selects. The current entry points ship
   (both bins, the offline launcher, `src/app.mjs`, the portal and the built-in
   wallet). Nothing private ships. The wallet runtime graph is closed.
3. **SDK packages:** none ships inside the package. The shipped manifest names one
   exact version of each, the lock file has its sha512, and the installed copy
   has that version.
4. **Staged tester project:** the tarball is extracted to
   `<project>/node_modules/@dacs-agent-commerce/dacs-chatgpt-plugin`. The other
   production dependencies are **linked** from the checkout's existing
   `node_modules`, and each one is checked against `package-lock.json`. No dev
   dependency is linked. The programs run with `--preserve-symlinks`, so a
   module the project lacks is not found in the checkout. The project is staged
   under a directory with no `node_modules` above it, because Node would
   otherwise load modules a tester's machine does not have.
5. **Normal server from the installed bin:** health, readiness, restart, a start
   on a copy of the stopped server's data folder, and exit 0 on SIGTERM each
   time. Every child gets only PATH, TMPDIR and the documented server settings.
6. **Documented tester startup:** the installed
   `bin/dacs-chatgpt-offline-test.mjs --json` starts. It serves the packaged
   wallet assets byte-for-byte, and a canary file proves it serves the installed
   copy rather than the source. It exposes the 11 MCP tools and the
   `simulated-loopback` profile. On SIGTERM it exits 0 and closes all four
   services.
7. **Installed import graph:** every module that installed code imports resolves
   inside the tester project.
8. **Installed wallet in Chrome** creates and links a wallet on the installed
   pages and opens a prepared purchase. Start returns HTTP 409 with
   `purchase_path_held`. The simulated chain records zero writes.

### What this does not prove

- **Not a clean-machine install.** The test project uses dependencies linked from
  the checkout. No `npm install` runs here. `test/overnight-package.test.mjs`
  installs the tarball from the registry and the pinned SDK archives.
- Linux x64 and the recorded Node runtime only.
- Everything is simulated on loopback. This is not testnet, settlement,
  Listing/Vet/revocation, finality, ChatGPT or security evidence.
- The browser case ends at the held Start. It covers neither Agreement
  signing nor payment approval.

## Local install by a tester (separate from ChatGPT)

Follow `TESTER-QUICKSTART.md` section 2 and `OFFLINE-TESTER.md`. Installing
needs network or cache access to the npm registry for the unbundled
dependencies, and the tester does it on their own machine. Then run
`node node_modules/@dacs-agent-commerce/dacs-chatgpt-plugin/bin/dacs-chatgpt-offline-test.mjs`.

## ChatGPT Developer-mode connection (still a human step)

A local install does **not** connect anything to ChatGPT. The connection
steps are in `CHATGPT-DEVELOPER-MODE.md`, and a human must do them with their
own account:

1. Deploy to a stable public HTTPS origin (`DEPLOYMENT-CHECKLIST.md`) with
   `DACS_PUBLIC_ORIGIN`, `DACS_ALLOWED_REDIRECT_ORIGINS=https://chatgpt.com`
   and fresh `DACS_OAUTH_COOKIE_KEYS`.
2. Turn on Developer mode, add `https://<origin>/mcp` with OAuth, and sign in
   through the portal.
3. Replace the placeholder URL in `mcp.json` only for a private package.

The loopback offline tester cannot be reached by ChatGPT. Real payments stay
held: no testnet chain identity is pinned.
