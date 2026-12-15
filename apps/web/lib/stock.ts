import "server-only";
import { inTenant, maybeTenantId } from "./db";
import { homesForPickers } from "./spend";
import { stock, locations, recentMoves } from "@lumina/engine/inventory/inventory";
import { listVendors, lookAlikes } from "@lumina/engine/expenses/vendors";

export async function inventoryPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => ({ items: await stock(tx, t), places: await locations(tx, t), moves: await recentMoves(tx, t), homes: await homesForPickers(tx, t) }));
}

export async function vendorsPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => ({ vendors: await listVendors(tx, t), groups: await lookAlikes(tx, t) }));
}

/** One search box over purchases, bills, charges, work orders, stays, homes, owners and vendors. */
export async function searchAll(q: string) {
  if (!(await maybeTenantId())) return null;
  const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const cents = /^\$?\d+(\.\d{1,2})?$/.test(q.replace(/,/g, "")) ? Math.round(Number(q.replace(/[$,]/g, "")) * 100) : null;
  return inTenant(async (tx, t) => {
    const run = async (sql: string) => (await tx.query(sql, sql.includes("$3") ? [t, like, cents] : [t, like])).rows;
    return {
      expenses: await run(`SELECT e.id, e.spent_on::text AS d, coalesce(v.name, e.merchant) AS name, e.amount_minor, e.paid_from, e.bill_no, e.note FROM expense e LEFT JOIN vendor v ON v.tenant_id=e.tenant_id AND v.id=e.vendor_id
        WHERE e.tenant_id=$1 AND (e.merchant ILIKE $2 OR v.name ILIKE $2 OR e.note ILIKE $2 OR e.bill_no ILIKE $2 OR e.paid_for ILIKE $2 OR ($3::bigint IS NOT NULL AND abs(e.amount_minor)=$3)) ORDER BY e.spent_on DESC LIMIT 25`),
      charges: await run(`SELECT c.id, c.charge_on::text AS d, c.description, p.display_name AS home, (c.cost_minor+c.markup_minor+c.labor_minor) AS total, c.source_type, c.source_id, c.voided_at FROM owner_charge c JOIN property p ON p.tenant_id=c.tenant_id AND p.id=c.property_id
        WHERE c.tenant_id=$1 AND (c.description ILIKE $2 OR p.display_name ILIKE $2 OR ($3::bigint IS NOT NULL AND c.cost_minor+c.markup_minor+c.labor_minor=$3)) ORDER BY c.charge_on DESC LIMIT 25`),
      workOrders: await run(`SELECT w.id, w.number, w.title, p.display_name AS home FROM work_order w JOIN property p ON p.tenant_id=w.tenant_id AND p.id=w.property_id
        WHERE w.tenant_id=$1 AND (w.title ILIKE $2 OR w.note ILIKE $2 OR w.number::text = replace(replace($2,'%',''),'#','')) ORDER BY w.number DESC LIMIT 25`),
      stays: await run(`SELECT r.id, r.confirmation_code, r.check_in::text AS ci, r.check_out::text AS co, r.channel, p.display_name AS home FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
        WHERE r.tenant_id=$1 AND r.confirmation_code ILIKE $2 ORDER BY r.check_in DESC LIMIT 25`),
      homes: await run(`SELECT id, display_name FROM property WHERE tenant_id=$1 AND display_name ILIKE $2 ORDER BY display_name LIMIT 25`),
      owners: await run(`SELECT id, display_name FROM party WHERE tenant_id=$1 AND kind='OWNER' AND display_name ILIKE $2 ORDER BY display_name LIMIT 25`),
      vendors: await run(`SELECT id, name FROM vendor WHERE tenant_id=$1 AND merged_into IS NULL AND name ILIKE $2 ORDER BY name LIMIT 25`),
      invoices: await run(`SELECT i.id, i.number, pa.display_name AS owner, i.total_minor FROM cohost_invoice i JOIN party pa ON pa.tenant_id=i.tenant_id AND pa.id=i.party_id
        WHERE i.tenant_id=$1 AND (pa.display_name ILIKE $2 OR i.number::text = replace(replace($2,'%',''),'#','') OR ($3::bigint IS NOT NULL AND i.total_minor=$3)) ORDER BY i.number DESC LIMIT 25`),
    };
  });
}
