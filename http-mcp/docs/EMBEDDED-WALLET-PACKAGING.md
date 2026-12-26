# Embedded wallet: packaging and container checks

The embedded wallet is **experimental and default-off**. These checks prove that
its files ship in the npm package and the container image byte-for-byte and are
served over HTTP with the right MIME types. They do **not** prove that the wallet
works. SDK/WASM initialisation, signing, vault behaviour and real browser behaviour
are covered by separate tests (`EMBEDDED-WALLET-SDK.md`, `EMBEDDED-WALLET-TESTER.md`),
and some of them are still open.

## What ships

`package.json` `files` includes `public/`, so these files ship and are served under
`/portal/assets/`:

| File | Served as |
| --- | --- |
| `public/portal/embedded-wallet/index.html` | `text/html` |
| `main.mjs`, `ui.mjs`, `stores.mjs`, `vault.mjs`, `approval.mjs`, `dom.mjs`, `sdk-provider.mjs`, `tx-signature.mjs` (the rule that picks a transaction's signature form from the node's network answer; the wallet loads it in the browser) | `text/javascript` |
| `demos-runtime.mjs` (generated stable entry of the code-split browser build of upstream `@kynesyslabs/demosdk` 4.0.35) | `text/javascript` |
| `runtime-chunks/*.mjs` (15 generated files including the built entry chunk. Nine load on import and six through the SDK's own `import()` calls.) | `text/javascript` |
| `runtime-manifest.json` (generated, public: file list, bytes, SHA-256, local import edges, SDK/esbuild identity; no wallet state) | `application/json` |
| `embedded-wallet.css`, `../portal.css` | `text/css` |

The portal router sets `x-content-type-options: nosniff`, so a wrong MIME type stops
the module from loading. The checks therefore require the exact media type.

### Runtime module graph contract

The checkers do not rely on file size or on the absence of imports, as the old
single-file proxy did. They check the exact graph declared by
`runtime-manifest.json`, using `scripts/embedded-wallet-runtime.mjs`, in the
source, the tarball, the installed package and the HTTP downloads:
- every declared file is present, with exact bytes and SHA-256;
- `runtime-chunks/` contains no undeclared file;
- every declared path is `demos-runtime.mjs` or `runtime-chunks/<name>.mjs`;
- every module specifier is re-derived from the bytes. Static imports come from
  the module prologue, where esbuild places them, and `import("…")` calls are
  read from the whole text. Each specifier must be relative and resolve to a
  declared file. Bare names, URLs, computed `import()` and paths escaping the
  directory fail;
- the re-derived edges must equal the declared edges;
- the static+dynamic closure from `demos-runtime.mjs` must equal the declared
  set. Lazily imported chunks are therefore required too, and orphans fail;
- the manifest names `@kynesyslabs/demosdk` 4.0.35, esbuild 0.25.12 and the
  runtime label, and the entry carries the generated banner.

Any change to the wallet's `@kynesyslabs/demosdk` version must run `http-mcp/test/embedded-wallet-sign-preimage.test.mjs`, which fixes the exact bytes the SDK signs for a message.

`wallet-build/` (the esbuild 0.25.12 build tooling, its lockfile and its `node_modules`)
is **not** in `files` or in the image build context. It must never ship. The checkers
also reject `.env*` (except the root .env.example template), SQLite/state files, keys, wallet-named
JSON files (`*wallet*.json`, matched on the file name), tests, working-notes files of a source checkout (`AGENTS.md`, `STATUS.md`, `ACCEPTANCE.md`)
and any `node_modules` path that is not in npm's own `bundled` list. That list is the
vendored `@kynesyslabs/dacs` and its hoisted dependencies. The wallet-JSON rule matches the
file name, not the directory. So `embedded-wallet/runtime-manifest.json`, a public
non-secret file, is allowed, while for example `embedded-wallet/wallet.json` or
`runtime-chunks/wallet-state.json` is still refused. The source repository's image
staging, which this repository does not carry, also matches on the file name.

The legacy `npm run check:package` release gate keeps its existing broader
wallet-JSON path exclusion, with one exact exemption:
`public/portal/embedded-wallet/runtime-manifest.json`. No other wallet-directory
JSON is allowed by that exemption. The embedded-wallet checker above separately
checks that this public manifest describes the exact complete module graph.
`test/package-paths.test.mjs` retains accepting and excluded-file controls for
the legacy gate.

## Package check

    node scripts/check-embedded-wallet-package.mjs [--candidate-manifest FILE] [--keep] \
      [--overall-timeout-ms N]

For a local install check, export `DACS_SDK_CANDIDATE_DIR` as described in
[CI.md](CI.md#install-checks-from-the-sdk-candidate). The optional
`--candidate-manifest` compares source asset sizes and digests before packing.
It supplies no install archives.

1. Runs `npm pack --ignore-scripts` into a new task directory. Records the tarball
   SHA-256 and confirms npm's reported sha512 integrity matches the file.
2. Reads the tarball itself (gzip + tar, header checksums verified). The
   embedded-wallet file set and bytes must equal the source, including every
   declared runtime chunk. The packed runtime graph must satisfy the contract
   above, and none of the excluded files above may ship.
3. Installs the tarball offline into a new project with lifecycle scripts off, TLS
   verification on, two empty npm configs and a cache seeded from the candidate and
   the locked production archives. It leaves `HOME` unchanged. It verifies the
   installed package's lockfile integrity against the tarball, compares the
   installed files with the tarball and checks the installed runtime graph.
4. Starts the **installed** bin on `127.0.0.1` with purchases off, a fresh cookie
   key and a private data directory. It leaves the directory service, RPC and
   external issuer unconfigured and checks the following results.
   - `/health` reports `directory`, `chain` and `externalIssuer` all `configured: false`.
   - MCP initialization succeeds and `tools/list` matches `EXPECTED_TOOLS` exactly.
   - The plugin version matches the installed package. The reported SDK entry and
     the digest of all installed SDK lock entries match the candidate.
   - The server returns 200 for every disabled portal asset and every declared
     runtime chunk (eager and lazy), with the exact MIME, `nosniff` and a SHA-256
     equal to the packed artifact.
   - The downloaded runtime graph satisfies the contract above. Undeclared extra
     files cannot be listed over HTTP; the tarball and installed listings cover them.
5. Sends SIGTERM and requires exit 0 within 15 s. Checks that the cookie key never
   appears in server output, then removes the task directory and verifies it is gone.

Exit 0 means every check passed. Exit 1 means at least one failed or the run did not
finish within its overall deadline.

## Timeouts and output

Both checkers bound every step. Each npm run is limited to 300 s, each HTTP request to
20 s (10 s for `/health`), and each MCP request to 15 s, with `connect`, `tools/list` and
`close` also capped as a whole. Each run has an overall deadline:
`--overall-timeout-ms`, default 480 s for the package check and 240 s for the container
check. The container check also requires at least the startup wait plus 30 s. Once the
deadline passes, outstanding work is aborted, a failed `run finished within ... overall
deadline` result is recorded and the final JSON is still printed. If the run is still
stuck 30 s later, a backstop stops any server child it started, prints a final JSON with
`"status": "timeout"` and exits 1.

Each result line is printed as soon as it is known. A run stopped from outside, for
example by a caller's own timeout, therefore still leaves partial evidence. Callers
should allow more time than the checker's overall deadline. Otherwise the caller stops
first and no final JSON is written.

## Container check

    node scripts/check-embedded-wallet-container.mjs --origin http://127.0.0.1:<port> \
      --package-root <checkout>/chatgpt [--restart-cycle] [--startup-timeout-ms N] \
      [--overall-timeout-ms N]

This is an HTTP client only and makes no Docker calls. The operator builds the image
from the package-root `Dockerfile` and runs it; the test helper that did this in the
original source tree is not carried in this repository. The container
should run read-only, as the image's non-root `node` user, with a fresh data volume,
on an internal network, with no restart policy and with only a `127.0.0.1` port
published. It must have no directory, RPC or external issuer configured.

The image prepares `/data` for `node` with mode 0700 before declaring the volume.
A mounted directory supplies its own permissions. For an existing volume, stop
the server, confirm the owner and contents, then run `chown node:node /data` and
`chmod 0700 /data` as an administrator inside the image with that volume mounted.
Check ownership of the app database and its side files separately. If
`DACS_DATABASE_PATH` points outside the volume, give the database its own
directory as described in the [deployment checklist](DEPLOYMENT-CHECKLIST.md).

The script:

- accepts only `http://127.0.0.1:<port>` and waits for `/health` for a bounded time
  (default 60 s, maximum 180 s);
- requires the `--package-root` source to have every wallet asset and a closed
  runtime graph;
- runs the same health, MCP, asset and downloaded-graph checks as the package
  check against a private snapshot made before the first request. The report lists
  each disabled asset's packed path, byte count and SHA-256 from the snapshot.
  The checker removes the snapshot when the run ends;
- labels each result `[cold-start]`, or `[restart]` when `--restart-cycle` is given.
  The two phases are separate runs and reports. A restart pass shows that the same
  image restarts on its existing volume. It is not a clean-install or persistence-of-user-data claim.

It sends no authenticated requests and takes no wallet, account, transaction or live
network actions.

## Image file permissions

The package-root `Dockerfile` copies `bin/`, `src/`, `public/`, `skills/`, `plugin.json`
and `mcp.json` straight from the build context and runs them as the non-root `node`
user. It sets no file modes, so whether `node` can read the app code, and whether it
can change it, depends on the modes in the build context. No image has been built
from it here.

Historical, not part of this build: the original source tree's deploy bundle, which is
not carried in this repository, copied a staged runtime as `root:root`. Its
`stage-runtime.mjs` reset every staged directory to 0755 and every regular file to 0644
(0755 with an exec bit), after a private checkout (0600 files, 0700 directories) had
produced a container that exited with `EACCES` opening `/app/bin/dacs-chatgpt-plugin.mjs`.
Neither that script nor its private-mode test is carried here.

## Unit tests

`test/embedded-wallet-package.test.mjs` tests the checker logic with labelled
synthetic fixtures (`SOURCE_FIXTURE` / `ARTIFACT_FIXTURE`, a synthetic split
runtime, synthetic tarballs). Each case starts from a passing control and changes
one thing:
- one byte of an asset;
- a missing or extra wallet file;
- a declared lazy chunk missing from the artifact, or from both source and
  artifact;
- an unlabelled entry;
- a wrong or missing MIME, including JSON for the manifest;
- missing `nosniff`;
- a configured dependency or an extra tool;
- a forbidden shipped path, plus the allowed runtime manifest beside a refused
  wallet-named JSON;
- a non-loopback origin;
- a hung request past its bound, an aborted overall deadline or an
  out-of-range timeout argument.

`test/embedded-wallet-runtime.test.mjs` covers each graph rule with hand-written
fixture manifests, which are independent of the build's serializer: a missing
lazy chunk, changed bytes, an undeclared file, bare/URL/computed/escaping
imports, an undeclared local import, declared edges that differ from the bytes,
an unreachable declared file, identity pins and a missing or unreadable
manifest. It also checks the real shipped graph. These are source-aware
functional tests, not a security review.

## Installed and served assets

`test/served-assets-installed.test.mjs` and
`test/served-assets-binding-installed.test.mjs` each require the complete
candidate directory. Each file packs and installs once and checks separate
copies against the same frozen tarball. The installed asset test also starts
the testnet profile with a reserved `.invalid` RPC origin. It checks health,
the refused startup binding, the wallet profile and the served intent graph.
The expected hook output comes from the frozen package's own hook definitions
and portal files. This additional start runs only in the test.

## Scope of the evidence

Evidence from these checks is bound to the exact source, tarball and image it ran
against. A pass for one candidate says nothing about later portal integration edits,
v0.1 acceptance or deployment readiness. Re-run the checks after any change to
shipped files.
