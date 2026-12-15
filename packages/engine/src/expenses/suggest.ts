/**
 * Coding suggestions: what past approved purchases from the same vendor (or the same merchant text) were coded as.
 * Shown to a person as a one-click suggestion; never applied on its own, so an ambiguous purchase is never assigned.
 * Only suggested when at least two past purchases agree and they make up most of that vendor's history.
 */
import type { Tx } from "../db/pool.js";
import { merchantKey } from "./expenses.js";

export interface Suggestion { category: string; propertyId: string | null; home: string | null; ownerBillable: boolean; agree: number; of: number }

export async function suggestCoding(tx: Tx, tenantId: string, expenseId: string): Promise<Suggestion | null> {
  const e = (await tx.query(`SELECT merchant, vendor_id FROM expense WHERE tenant_id=$1 AND id=$2`, [tenantId, expenseId])).rows[0];
  if (!e) return null;
  const words = merchantKey(e.merchant).split(" ").filter((w) => w.length > 1).slice(0, 2).join(" ");
  const rows = (await tx.query(
    `SELECT e.category, s.property_id, p.display_name AS home, s.owner_billable
       FROM expense e JOIN expense_split s ON s.tenant_id=e.tenant_id AND s.expense_id=e.id
       LEFT JOIN property p ON p.tenant_id=s.tenant_id AND p.id=s.property_id
      WHERE e.tenant_id=$1 AND e.id <> $2 AND e.approved_at IS NOT NULL AND e.voided_at IS NULL
        AND ((e.vendor_id IS NOT NULL AND e.vendor_id=$3) OR ($4 <> '' AND upper(e.merchant) LIKE $4 || '%'))
        AND (SELECT count(*) FROM expense_split x WHERE x.tenant_id=e.tenant_id AND x.expense_id=e.id) = 1
      ORDER BY e.spent_on DESC LIMIT 50`, [tenantId, expenseId, e.vendor_id, words])).rows;
  if (rows.length < 2) return null;
  const tally = new Map<string, Suggestion>();
  for (const r of rows) {
    const k = `${r.category}|${r.property_id ?? ""}|${r.owner_billable}`;
    const t = tally.get(k) ?? { category: r.category, propertyId: r.property_id, home: r.home, ownerBillable: r.owner_billable, agree: 0, of: rows.length };
    t.agree++; tally.set(k, t);
  }
  const best = [...tally.values()].sort((a, b) => b.agree - a.agree)[0]!;
  return best.agree >= 2 && best.agree * 3 >= rows.length * 2 ? best : null;
}
