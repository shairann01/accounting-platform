/** Runs the daily job once (what the hosted scheduler calls). Usage: npm run daily -w @lumina/engine */
import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { runDailyJob } from "../jobs/daily.js";

const db = createPool();
await migrate(db);
console.log(JSON.stringify(await runDailyJob(db), (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
await db.end();
