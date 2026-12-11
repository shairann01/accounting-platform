import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");

/** Applies migrations/*.sql in order, once each, recording a checksum so edits to applied files are caught. */
export async function migrate(db: pg.Pool, log: (s: string) => void = () => {}): Promise<string[]> {
  const client = await db.connect();
  const applied: string[] = [];
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migration (
      name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    await client.query("SELECT pg_advisory_lock(727272)");
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const done = new Map<string, string>(
      (await client.query("SELECT name, sha256 FROM schema_migration")).rows.map((r) => [r.name, r.sha256]),
    );
    for (const f of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, f), "utf8");
      const sha = createHash("sha256").update(sql).digest("hex");
      const prior = done.get(f);
      if (prior) {
        if (prior !== sha) throw new Error(`Migration ${f} was changed after it was applied`);
        continue;
      }
      log(`applying ${f}`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migration (name, sha256) VALUES ($1, $2)", [f, sha]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
      applied.push(f);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(727272)").catch(() => {});
    client.release();
  }
  return applied;
}
