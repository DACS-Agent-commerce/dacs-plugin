import { contentHash } from '@kynesyslabs/dacs';

/** Saves the hash of the terms that the purchase `id` has in `db`, as the client's prepare does. Call it before its request is stored. */
export function saveTermsHash(db, id) {
  const { terms } = db.prepare('SELECT terms FROM operations WHERE id = ?').get(id);
  db.prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run(contentHash(JSON.parse(terms)), id);
}
