/** Counts the saved purchases of a fixture. It creates and changes nothing. */
export default async function inspect({ db }) {
  return { operations: db.prepare('SELECT count(*) AS n FROM operations').get().n };
}
