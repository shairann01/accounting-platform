/** Rebuilds ownership from already-landed Guesty data (no API calls). */
import { createPool, withTenant } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { reconcileOwnershipFromLanded } from "../identity/ownership.js";
import { checkPropertySetup } from "../identity/operating-model.js";

const db = createPool();
await migrate(db);
const tenant = (await db.query("SELECT id FROM tenant WHERE name='Lumina'")).rows[0]?.id;
const r = await withTenant(db, tenant, async (tx) => ({ ...(await reconcileOwnershipFromLanded(tx, tenant)), setupProblemsOpened: await checkPropertySetup(tx, tenant) }));
console.log(JSON.stringify(r));
await db.end();
