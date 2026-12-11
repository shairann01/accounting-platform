import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";

const db = createPool();
const applied = await migrate(db, console.log);
console.log(applied.length ? `Applied ${applied.length} migration(s).` : "Database is up to date.");
await db.end();
