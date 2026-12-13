/**
 * Imports an Airbnb transaction history CSV. Read-only toward Airbnb; writes evidence and problems only.
 * Usage: npm run airbnb:import -w @lumina/engine -- path/to/export.csv
 * Without a file it only applies config/lumina-financial-accounts.json and config/lumina-listing-aliases.json.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, withTenant } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { sha256 } from "../db/ids.js";
import { parseAirbnbExport } from "../airbnb/csv.js";
import { identifyAirbnbListings, importAirbnbExport, recordFinancialAccounts } from "../airbnb/import.js";

const file = process.argv[2];
const configDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../config");
const cfg = JSON.parse(await readFile(path.join(configDir, "lumina-financial-accounts.json"), "utf8"));
const aliases = JSON.parse(await readFile(path.join(configDir, "lumina-listing-aliases.json"), "utf8"));

const db = createPool();
await migrate(db);
const tenant = (await db.query("SELECT id FROM tenant WHERE name='Lumina'")).rows[0]?.id;
if (!tenant) throw new Error("Run the Guesty sync first");
await withTenant(db, tenant, async (tx) => {
  const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenant])).rows[0].id;
  await recordFinancialAccounts(tx, tenant, le, cfg.accounts);
  console.log(JSON.stringify({ listings: await identifyAirbnbListings(tx, tenant, aliases.airbnbTitles, "config file") }));
});
if (file) {
  const text = await readFile(file, "utf8");
  const parsed = parseAirbnbExport(text);
  const stats = await importAirbnbExport(db, tenant, parsed, { fileName: path.basename(file), fileSha256: sha256(text).toString("hex") });
  console.log(JSON.stringify({ rows: parsed.rowCount, from: parsed.firstDate, to: parsed.lastDate, unpaidItems: parsed.unpaidItems.length, ...stats }, null, 2));
}
await db.end();
