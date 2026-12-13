/**
 * Imports Relay bank statements (PDF). Needs `pdftotext` (poppler-utils). Read-only; posts nothing.
 * Usage: npm run bank:relay -w @lumina/engine -- statement1.pdf [statement2.pdf ...]   (oldest first)
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { parseRelayStatement } from "../bank/relay-statement.js";
import { importRelayStatement } from "../bank/import.js";

const files = process.argv.slice(2);
if (!files.length) throw new Error("Give one or more Relay statement PDFs");
const statements = files.map((f) => {
  const text = f.endsWith(".txt") ? readFileSync(f, "utf8") : execFileSync("pdftotext", ["-layout", f, "-"], { encoding: "utf8" });
  return { file: path.basename(f), st: parseRelayStatement(text) };
}).sort((a, b) => a.st.periodStart.localeCompare(b.st.periodStart));

const db = createPool();
await migrate(db);
const tenant = (await db.query("SELECT id FROM tenant WHERE name='Lumina'")).rows[0]?.id;
for (const { file, st } of statements) {
  const stats = await importRelayStatement(db, tenant, st, { fileName: file });
  console.log(JSON.stringify({ file, account: st.accountLast4, period: `${st.periodStart}..${st.periodEnd}`, ...stats }));
}
await db.end();
