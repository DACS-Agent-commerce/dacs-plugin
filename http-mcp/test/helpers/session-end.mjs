/**
 * Saves when the seller session of the purchase `id` ends, which a payment needs before its hand-out. A real start saves it with the
 * session. Without `endsAt` the session ends together with the link of the purchase page.
 */
export function saveSessionEnd(db, id, endsAt = Date.parse(db.prepare('SELECT handoff_expires_at FROM operations WHERE id=?').get(id).handoff_expires_at)) {
  const { state } = db.prepare('SELECT state FROM operations WHERE id=?').get(id), saved = JSON.parse(state ?? '{}');
  db.prepare('UPDATE operations SET state=? WHERE id=?')
    .run(JSON.stringify({ ...saved, protocol: { ...saved.protocol, sessionCommandCapability: { ...saved.protocol?.sessionCommandCapability, expiresAt: endsAt } } }), id);
}
