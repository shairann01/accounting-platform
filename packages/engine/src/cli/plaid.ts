/**
 * Plaid bank feed (read-only).
 *   npm run plaid -w @lumina/engine -- sync            pull new transactions for every connected bank
 *   npm run plaid -w @lumina/engine -- sandbox-test    sandbox only: connect Plaid's test bank and sync it
 * Needs PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV (sandbox|production) and LUMINA_SECRET_KEY in the environment.
 */
import { createPool, withTenant } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { PlaidClient, plaidConfigFromEnv } from "../plaid/client.js";
import { connectPlaidItem, syncPlaidItem } from "../plaid/sync.js";

const cmd = process.argv[2] ?? "sync";
const client = new PlaidClient(plaidConfigFromEnv());
const db = createPool();
await migrate(db);
const tenant = (await db.query("SELECT id FROM tenant WHERE name=$1", [process.env.TENANT_NAME ?? "Lumina"])).rows[0]?.id;
if (!tenant) throw new Error("Tenant not found");

if (cmd === "sandbox-test") {
  if (client.env !== "sandbox") throw new Error("sandbox-test only runs with PLAID_ENV=sandbox");
  const { public_token } = await client.sandboxPublicToken();
  const c = await connectPlaidItem(db, tenant, client, public_token, "sandbox test");
  console.log(JSON.stringify({ connected: c }));
}
const items = await withTenant(db, tenant, async (tx) => (await tx.query("SELECT id, institution_name FROM plaid_item WHERE tenant_id=$1 AND environment=$2", [tenant, client.env])).rows);
for (const it of items) {
  const stats = await syncPlaidItem(db, tenant, client, it.id);
  console.log(JSON.stringify({ bank: it.institution_name, ...stats }));
}
await db.end();
