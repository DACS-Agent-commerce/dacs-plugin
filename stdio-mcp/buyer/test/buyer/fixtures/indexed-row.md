# Directory Listing fixture

`indexed-row.json` contains the first and only Listing summary returned by
`indexRegistration` for the deterministic signed Listing in `listing.mjs`, beside it.
The storage and identity reads use local doubles. The JSON is written directly
from the indexer result, with two-space indentation and a final newline.

| Input or output | Revision or SHA-256 |
| --- | --- |
| Community on `phase0-completion` | `12811dce50b3c81a073754a103e876046a6fb335` |
| `reference-implementations/dacs-directory/src/catalog/indexer.ts` | `88c651396249d6061544a153892997f5c77b7a5568fd640f1e1ae516411a2666` |
| `indexed-row.json` | `405a77842df56b76338aee75121b5aba7b70327fccbaef3f29d151da4b633fb3` |

## Reproduce

Use the Community checkout above. Set `BUYER_TEST` to the absolute path of
`stdio-mcp/buyer/test/buyer` in this repository. Run these commands from
`reference-implementations/dacs-directory`. The script takes just the signing
imports and the fixture builder from `fixtures/listing.mjs`, leaving the reader
and the Directory client out.

```sh
bash scripts/setup-sdk.sh
set -eu
# Run in the Directory with BUYER_TEST pointing to the buyer test folder.
export DACS_DIRECTORY_DATA="$(mktemp -d)"
export DEMOS_RPC=https://node.invalid
script="$(mktemp ./index-offline-XXXXXXXX.mts)"
trap 'rm -f "$script"' EXIT
{
  sed -n -e '/^import .*node:crypto/p' -e '/^import .*@kynesyslabs\/dacs\//p' \
    -e '/^const SEED = /,/^function row(/ { /^function row(/!p; }' "$BUYER_TEST/fixtures/listing.mjs"
  cat <<'TS'
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
const listing = signedListing();
Date.now = () => NOW;
globalThis.fetch = async input => {
  const url = new URL(String(input));
  if (url.pathname !== '/storage-program/' + LOCATOR) return new Response(null, {status: 404});
  return Response.json({success: true, owner: '0x' + PUB, programName: 'fixture', data: listing});
};
const {indexRegistration} = await import('./src/catalog/indexer.ts');
const seller = await indexRegistration(
  {primaryClaim: CLAIM, displayName: listing.seller.displayName, listingAnchors: [LOCATOR]},
  undefined, async () => ({response: {}}),
);
assert.equal(seller.listings.length, 1);
writeFileSync(process.env.BUYER_TEST + '/fixtures/indexed-row.json',
  JSON.stringify(seller.listings[0], null, 2) + '\n');
TS
} > "$script"
node --import tsx "$script"
```
