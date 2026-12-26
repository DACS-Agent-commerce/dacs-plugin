// The wallet journal of a world that keeps none: the server's limits and no rows.
import { JOURNAL_LIMITS } from '../../src/wallet/relay-journal-room.mjs';

/** The `journalOf` of a signed admission in such a world. */
export const emptyJournalOf = () => ({ usage: () => ({ maxRecords: JOURNAL_LIMITS.maxRecords, maxTotalBytes: JOURNAL_LIMITS.maxTotalBytes, rows: [] }) });
