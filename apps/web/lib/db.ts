import "server-only";
import type pg from "pg";
import { createPool, withTenant, type Tx } from "@lumina/engine/db/pool";

const g = globalThis as unknown as { __luminaPool?: pg.Pool; __luminaTenant?: string };

/** The shared pool, without looking up the tenant (the daily job creates it on a new database). */
export function pool(): pg.Pool {
  if (!g.__luminaPool) g.__luminaPool = createPool();
  return g.__luminaPool;
}

async function tenantId(): Promise<string> {
  if (g.__luminaTenant) return g.__luminaTenant;
  const r = await pool().query("SELECT id FROM tenant WHERE name = $1", [process.env.TENANT_NAME ?? "Lumina"]);
  if (!r.rows[0]) throw new Error("Tenant not found. Run the Guesty sync first.");
  g.__luminaTenant = r.rows[0].id as string;
  return g.__luminaTenant;
}

/** The tenant id, or null before the first sync has created it (the app then shows "waiting for Guesty"). */
export async function maybeTenantId(): Promise<string | null> {
  try { return await tenantId(); } catch { return null; }
}

export async function inTenant<T>(fn: (tx: Tx, tenantId: string) => Promise<T>): Promise<T> {
  const t = await tenantId();
  return withTenant(pool(), t, (tx) => fn(tx, t));
}

/** For engine functions that manage their own tenant transactions. */
export async function tenantPool(): Promise<{ db: pg.Pool; tenantId: string }> {
  return { db: pool(), tenantId: await tenantId() };
}
