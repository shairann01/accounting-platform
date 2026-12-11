import type { Tx } from "../db/pool.js";
import { newId } from "../db/ids.js";
import { OPERATING_ACCOUNTS, TRUST_ACCOUNTS, type BookKind } from "./chart.js";

/** Creates a book with the starter chart. Idempotent per (entity, kind). */
export async function ensureBook(
  tx: Tx,
  tenantId: string,
  legalEntityId: string,
  kind: BookKind,
  currency = "USD",
): Promise<string> {
  const existing = await tx.query(
    "SELECT id FROM book WHERE tenant_id = $1 AND legal_entity_id = $2 AND kind = $3",
    [tenantId, legalEntityId, kind],
  );
  if (existing.rows[0]) return existing.rows[0].id;
  const bookId = newId();
  await tx.query(
    "INSERT INTO book (tenant_id, id, legal_entity_id, kind, functional_currency, name) VALUES ($1,$2,$3,$4,$5,$6)",
    [tenantId, bookId, legalEntityId, kind, currency, kind === "TRUST" ? "Trust" : "Operating"],
  );
  for (const a of kind === "TRUST" ? TRUST_ACCOUNTS : OPERATING_ACCOUNTS) {
    await tx.query(
      `INSERT INTO account (tenant_id, id, book_id, code, name, type, system_role, requires_dims)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [tenantId, newId(), bookId, a.code, a.name, a.type, a.systemRole ?? null, a.requiresDims ?? []],
    );
  }
  return bookId;
}

/** Creates monthly OPEN periods covering [fromMonth, toMonth] (YYYY-MM) for a book; skips existing ones. */
export async function ensureMonthlyPeriods(
  tx: Tx,
  tenantId: string,
  bookId: string,
  fromMonth: string,
  toMonth: string,
): Promise<void> {
  let [y, m] = fromMonth.split("-").map(Number) as [number, number];
  const [ty, tm] = toMonth.split("-").map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    const start = `${y}-${String(m).padStart(2, "0")}-01`;
    const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    await tx.query(
      `INSERT INTO period (tenant_id, id, book_id, starts_on, ends_on, state)
       SELECT $1,$2,$3,$4,$5,'OPEN'
       WHERE NOT EXISTS (SELECT 1 FROM period WHERE tenant_id=$1 AND book_id=$3 AND starts_on=$4)`,
      [tenantId, newId(), bookId, start, end],
    );
    m++;
    if (m > 12) { m = 1; y++; }
  }
}

export async function setPeriodState(
  tx: Tx, tenantId: string, bookId: string, monthStart: string, state: "OPEN" | "SOFT_CLOSED" | "CLOSED",
): Promise<void> {
  const r = await tx.query(
    "UPDATE period SET state = $4 WHERE tenant_id=$1 AND book_id=$2 AND starts_on=$3",
    [tenantId, bookId, monthStart, state],
  );
  if (r.rowCount !== 1) throw new Error(`No period starting ${monthStart}`);
}

export async function recordAudit(
  tx: Tx, tenantId: string,
  a: { actorKind: string; actorId: string; action: string; objectType: string; objectId: string; detail?: unknown },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_event (tenant_id, seq, actor_kind, actor_id, action, object_type, object_id, detail, hash)
     VALUES ($1, 0, $2, $3, $4, $5, $6, $7, '\\x00')`,
    [tenantId, a.actorKind, a.actorId, a.action, a.objectType, a.objectId, JSON.stringify(a.detail ?? {})],
  );
}
