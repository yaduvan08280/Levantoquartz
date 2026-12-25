/**
 * Undo the newest database change: `npm run migrate:down`.
 *
 * Runs that migration's file in migrations/down and forgets it was applied.
 * Run it once per change to undo, newest first, with the app stopped; then
 * start the version of the app that goes with the schema that is left.
 */
import { migrateDown, pool } from '../db.js';

const done = await migrateDown();
console.log(done ? 'Undone: ' + done : 'Nothing to undo.');
await pool.end();
