import pg from "pg";

// bigint columns come back as strings by default; parse to BigInt so money never touches floats.
pg.types.setTypeParser(20, (v) => BigInt(v)); // int8

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return url;
}

export function createPool(url = databaseUrl()): pg.Pool {
  return new pg.Pool({ connectionString: url, max: 5 });
}

/**
 * Run `fn` in one SERIALIZABLE transaction scoped to a tenant. Inside, the session runs as the
 * restricted `lumina_app` role, so row-level security applies and immutable tables cannot be
 * updated even by a bug in application code.
 */
export async function withTenant<T>(
  db: pg.Pool,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
  opts: { allowSoftClosed?: boolean } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await db.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await client.query("SET LOCAL ROLE lumina_app");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      if (opts.allowSoftClosed) await client.query("SELECT set_config('app.allow_soft_closed', 'on', true)");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      // 40001 serialization_failure / 40P01 deadlock: safe to retry, all writes are idempotent.
      // The same goes for two writers racing to post the same event: the second one finds it posted on the next try.
      const raced = err?.code === "23505" && err?.constraint === "business_event_tenant_id_idempotency_key_key";
      if ((err?.code === "40001" || err?.code === "40P01" || raced) && attempt < 5) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}
