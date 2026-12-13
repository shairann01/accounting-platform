/** Applies config/lumina-operating-models.json. Usage: npm run apply-models -w @lumina/engine -- --by "Name" */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, withTenant } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { applyOperatingModels, checkPropertySetup } from "../identity/operating-model.js";

const by = process.argv.includes("--by") ? process.argv[process.argv.indexOf("--by") + 1]! : "config file";
const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../config/lumina-operating-models.json");
const cfg = JSON.parse(await readFile(file, "utf8"));
const db = createPool();
await migrate(db);
const tenant = (await db.query("SELECT id FROM tenant WHERE name='Lumina'")).rows[0]?.id;
if (!tenant) throw new Error("Run the Guesty sync first");
const result = await withTenant(db, tenant, async (tx) => {
  const r = await applyOperatingModels(tx, tenant, cfg.homes, by);
  return { ...r, setupProblemsOpened: await checkPropertySetup(tx, tenant) };
});
console.log(JSON.stringify(result, null, 2));
await db.end();
