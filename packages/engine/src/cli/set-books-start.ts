/** Sets the day the books begin. Usage: npm run books:start -w @lumina/engine -- 2027-01-01 */
import { createPool, withTenant } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { setBooksStart } from "../golive/opening.js";

const date = process.argv[2];
if (!date) throw new Error("Give the start date, e.g. 2027-01-01");
const db = createPool();
await migrate(db);
const tenant = (await db.query("SELECT id FROM tenant WHERE name='Lumina'")).rows[0]?.id;
await withTenant(db, tenant, async (tx) => {
  const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenant])).rows[0].id;
  await setBooksStart(tx, tenant, le, date);
});
console.log(`Books start on ${date}`);
await db.end();
