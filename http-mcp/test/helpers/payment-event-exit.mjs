// The first event is durable. Exit with the next event still in its transaction.
import { openDatabase } from '../../src/store/database.mjs';

const db = openDatabase(process.argv[2]);
const save = db.prepare("INSERT INTO operation_events VALUES ('purchase',?,'now',?,'{}')");
save.run(3, 'payment_handout_ungranted');
db.exec('BEGIN IMMEDIATE');
save.run(4, 'payment_handout_closed');
process.kill(process.pid, 'SIGKILL');
