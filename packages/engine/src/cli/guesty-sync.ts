/** Read-only Guesty sync into the local/managed database. Usage: npm run guesty:sync -- [--since YYYY-MM-DD] */
import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { bootstrapTenant } from "../tenant/bootstrap.js";
import { syncGuesty } from "../guesty/sync.js";
import { liveGuestySource } from "../guesty/source.js";
import { GuestyClient } from "../guesty/client.js";

const sinceArg = process.argv.indexOf("--since");
const since = sinceArg > 0 ? process.argv[sinceArg + 1]! : "2025-01-01";
const db = createPool();
await migrate(db);
const t = await bootstrapTenant(db, { tenantName: "Lumina", entityName: "Lumina (entity to be confirmed)", fromMonth: "2025-01", toMonth: "2027-12" });
const client = new GuestyClient();
const stats = await syncGuesty(db, t, liveGuestySource(client, since));
console.log(JSON.stringify({ ...stats, guestyRequests: client.requests }, null, 2));
await db.end();
