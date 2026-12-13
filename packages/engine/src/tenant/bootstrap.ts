import type pg from "pg";
import { withTenant, type Tx } from "../db/pool.js";
import { newId } from "../db/ids.js";
import { ensureBook, ensureMonthlyPeriods, recordAudit } from "../ledger/setup.js";

export interface TenantHandles {
  tenantId: string;
  legalEntityId: string;
  systemActorId: string;
  trustBookId: string;
  operatingBookId: string;
}

/**
 * Creates (or finds) a tenant with one legal entity holding client funds, a system actor,
 * trust and operating books with the starter chart, and monthly periods.
 * Idempotent: running it twice returns the same handles.
 */
export async function bootstrapTenant(
  db: pg.Pool,
  opts: { tenantName: string; entityName: string; fromMonth: string; toMonth: string; tenantId?: string },
): Promise<TenantHandles> {
  // tenant table has no RLS (it is the root); create it outside the tenant role.
  const found = await db.query("SELECT id FROM tenant WHERE name = $1", [opts.tenantName]);
  const tenantId: string = found.rows[0]?.id ?? opts.tenantId ?? newId();
  if (!found.rows[0]) await db.query("INSERT INTO tenant (id, name) VALUES ($1, $2)", [tenantId, opts.tenantName]);

  return withTenant(db, tenantId, async (tx: Tx) => {
    let le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 AND name=$2", [tenantId, opts.entityName])).rows[0]?.id;
    if (!le) {
      le = newId();
      await tx.query("INSERT INTO legal_entity (tenant_id, id, name, holds_client_funds) VALUES ($1,$2,$3,true)", [tenantId, le, opts.entityName]);
      await recordAudit(tx, tenantId, { actorKind: "SYSTEM", actorId: "bootstrap", action: "legal_entity.create", objectType: "legal_entity", objectId: le });
    }
    let actor = (await tx.query("SELECT id FROM actor WHERE tenant_id=$1 AND kind='SYSTEM' AND name='system'", [tenantId])).rows[0]?.id;
    if (!actor) {
      actor = newId();
      await tx.query("INSERT INTO actor (tenant_id, id, kind, name) VALUES ($1,$2,'SYSTEM','system')", [tenantId, actor]);
    }
    const trust = await ensureBook(tx, tenantId, le, "TRUST");
    const op = await ensureBook(tx, tenantId, le, "OPERATING");
    await ensureMonthlyPeriods(tx, tenantId, trust, opts.fromMonth, opts.toMonth);
    await ensureMonthlyPeriods(tx, tenantId, op, opts.fromMonth, opts.toMonth);
    return { tenantId, legalEntityId: le, systemActorId: actor, trustBookId: trust, operatingBookId: op };
  });
}
