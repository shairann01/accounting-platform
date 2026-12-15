import "server-only";
import { inTenant, maybeTenantId } from "./db";
import { listExpenses, getExpense, listExpenseRules, CATEGORIES, PAID_FROM_LABEL, categoryLabel } from "@lumina/engine/expenses/expenses";
import { listCharges, listWorkOrders, workOrderDetail, listMarkups } from "@lumina/engine/expenses/charges";
import { ownerBillingCheck } from "@lumina/engine/expenses/billing-check";
import { suggestCoding } from "@lumina/engine/expenses/suggest";

export { CATEGORIES, PAID_FROM_LABEL, categoryLabel };

/** Homes with their model today, for pickers. Lumina's leased homes can take spending but never owner charges. */
export async function homesForPickers(tx: any, t: string) {
  return (await tx.query(
    `SELECT p.id, p.display_name AS name, m.operating_model AS model FROM property p
       LEFT JOIN management_agreement m ON m.tenant_id=p.tenant_id AND m.property_id=p.id AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date)
      WHERE p.tenant_id=$1 AND coalesce(m.operating_model,'') <> 'EXCLUDED' ORDER BY p.display_name`, [t])).rows as Array<{ id: string; name: string; model: string | null }>;
}

export async function expensesPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const rows = await listExpenses(tx, t);
    const rules = await listExpenseRules(tx, t);
    const homes = await homesForPickers(tx, t);
    const start = (await tx.query("SELECT books_start::text AS s FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0]?.s ?? null;
    return { rows, rules, homes, start };
  });
}

export async function expensePage(id: string) {
  return inTenant(async (tx, t) => {
    const e = await getExpense(tx, t, id);
    if (!e) return null;
    const homes = await homesForPickers(tx, t);
    const wos = (await listWorkOrders(tx, t)).filter((w: any) => !w.voided_at && !w.charge_id);
    const dup = e.duplicate_of ? (await tx.query("SELECT id, merchant, spent_on::text AS d, amount_minor FROM expense WHERE tenant_id=$1 AND id=$2", [t, e.duplicate_of])).rows[0] : null;
    const suggestion = e.status === "NEEDS_CODING" ? await suggestCoding(tx, t, id) : null;
    return { e, homes, wos, dup, suggestion };
  });
}

export async function workOrdersPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => ({ rows: await listWorkOrders(tx, t), homes: (await homesForPickers(tx, t)).filter((h) => h.model && h.model !== "ARBITRAGE") }));
}
export async function workOrderPage(id: string) {
  return inTenant(async (tx, t) => workOrderDetail(tx, t, id));
}

export async function chargesPage(home: string | null) {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => ({
    rows: await listCharges(tx, t, { propertyId: home, includeVoid: true }),
    homes: (await homesForPickers(tx, t)).filter((h) => h.model && h.model !== "ARBITRAGE"),
    markups: await listMarkups(tx, t),
  }));
}

export async function ownerCheckPage(from: string, to: string) {
  if (!(await maybeTenantId())) return null;
  return inTenant((tx, t) => ownerBillingCheck(tx, t, from, to));
}

/** Owner charges for a home in [from, to), for its statement. */
export async function statementCharges(propertyId: string, from: string, to: string) {
  return inTenant((tx, t) => listCharges(tx, t, { propertyId, from, to }));
}

export async function spendCounts(): Promise<{ toDo: number; check: number }> {
  if (!(await maybeTenantId())) return { toDo: 0, check: 0 };
  return inTenant(async (tx, t) => {
    const r = (await tx.query(
      `SELECT count(*)::int AS n FROM expense e WHERE e.tenant_id=$1 AND e.approved_at IS NULL AND e.voided_at IS NULL`, [t])).rows[0];
    return { toDo: r.n, check: 0 };
  });
}

/** The Ramp feed box on Expenses: are keys set, when it last pulled, and how many purchases came from Ramp. */
export async function rampPanel() {
  const { rampConfigFromEnv } = await import("@lumina/engine/ramp/client");
  const { rampStatus } = await import("@lumina/engine/ramp/sync");
  const configured = !!rampConfigFromEnv();
  if (!(await maybeTenantId())) return { configured, status: null, linked: 0 };
  return { configured, ...(await inTenant((tx, t) => rampStatus(tx, t))) };
}
