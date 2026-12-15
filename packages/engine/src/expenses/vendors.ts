/**
 * Vendor cleanup: every vendor with how often and how much Lumina spends there, names that look like the same
 * business ("ABC Plumbing LLC" and "A.B.C. Plumbing"), and merging them. A merge moves the purchases and rules to the
 * vendor kept, and the merged name keeps pointing there. Nothing is deleted.
 */
import type { Tx } from "../db/pool.js";

const SUFFIX = /\b(LLC|L L C|INC|INCORPORATED|CO|CORP|CORPORATION|COMPANY|LTD|THE|AND|OF)\b/g;
export const looseKey = (name: string) => name.toUpperCase().replace(/&/g, " AND ").replace(/[^A-Z0-9 ]+/g, "").replace(SUFFIX, " ").replace(/\s+/g, "").replace(/\d+$/, "");

export async function listVendors(tx: Tx, tenantId: string) {
  return (await tx.query(
    `SELECT v.id, v.name, v.merged_into, m.name AS merged_name, v.created_at,
            count(e.id) FILTER (WHERE e.voided_at IS NULL)::int AS uses,
            coalesce(sum(e.amount_minor) FILTER (WHERE e.voided_at IS NULL AND e.approved_at IS NOT NULL), 0) AS spent,
            max(e.spent_on)::text AS last_used,
            (SELECT count(*)::int FROM expense_rule r WHERE r.tenant_id=v.tenant_id AND r.vendor_id=v.id AND r.retired_at IS NULL) AS rules
       FROM vendor v LEFT JOIN vendor m ON m.tenant_id=v.tenant_id AND m.id=v.merged_into
       LEFT JOIN expense e ON e.tenant_id=v.tenant_id AND e.vendor_id=v.id
      WHERE v.tenant_id=$1 GROUP BY v.tenant_id, v.id, m.tenant_id, m.id ORDER BY v.merged_into IS NOT NULL, spent DESC, v.name`, [tenantId])).rows;
}

/** Groups of active vendors whose names look like the same business. */
export async function lookAlikes(tx: Tx, tenantId: string) {
  const vs = (await listVendors(tx, tenantId)).filter((v: any) => !v.merged_into);
  const groups = new Map<string, any[]>();
  for (const v of vs) { const k = looseKey(v.name); if (k.length < 3) continue; groups.set(k, [...(groups.get(k) ?? []), v]); }
  return [...groups.values()].filter((g) => g.length > 1);
}

export async function mergeVendors(tx: Tx, tenantId: string, keepId: string, mergeIds: string[], by: string): Promise<number> {
  const keep = (await tx.query(`SELECT id, merged_into FROM vendor WHERE tenant_id=$1 AND id=$2`, [tenantId, keepId])).rows[0];
  if (!keep || keep.merged_into) throw new Error("Pick a vendor to keep that hasn't been merged itself.");
  let n = 0;
  for (const id of mergeIds) {
    if (id === keepId) continue;
    const r = await tx.query(`UPDATE vendor SET merged_into=$3, merged_by=$4, merged_at=now() WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL RETURNING id`, [tenantId, id, keepId, by]);
    if (!r.rowCount) continue;
    await tx.query(`UPDATE vendor SET merged_into=$3 WHERE tenant_id=$1 AND merged_into=$2`, [tenantId, id, keepId]);
    await tx.query(`UPDATE expense SET vendor_id=$3 WHERE tenant_id=$1 AND vendor_id=$2`, [tenantId, id, keepId]);
    await tx.query(`UPDATE expense_rule SET vendor_id=$3 WHERE tenant_id=$1 AND vendor_id=$2`, [tenantId, id, keepId]);
    n++;
  }
  return n;
}
