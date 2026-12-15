import "server-only";
import { inTenant, maybeTenantId } from "./db";
import { homesForPickers } from "./spend";
import { listBills, listReimbursements } from "@lumina/engine/payables/settle";
import { twoPeopleOver } from "@lumina/engine/payables/approvals";
import { cleaningSetup, listRuns, runDetail, turnovers } from "@lumina/engine/payables/cleaning";
import { listInvoices, getInvoice, uninvoiced } from "@lumina/engine/payables/cohost";

const today = () => new Date().toISOString().slice(0, 10);
const start = async (tx: any, t: string) => (await tx.query("SELECT books_start::text AS s FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0]?.s ?? null;

export async function billsPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => ({ bills: await listBills(tx, t, today()), over: await twoPeopleOver(tx, t), start: await start(tx, t), today: today() }));
}

export async function reimbursementsPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => ({ people: await listReimbursements(tx, t), today: today() }));
}

export async function cleaningPage(from: string, to: string) {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => ({ setup: await cleaningSetup(tx, t, today()), runs: await listRuns(tx, t), open: await turnovers(tx, t, from, to),
    homes: await homesForPickers(tx, t), start: await start(tx, t), over: await twoPeopleOver(tx, t), today: today() }));
}

export async function cleaningRunPage(id: string) {
  return inTenant(async (tx, t) => {
    const d = await runDetail(tx, t, id);
    return d ? { ...d, homes: await homesForPickers(tx, t), today: today() } : null;
  });
}

export async function cohostPage(month: string) {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => ({ invoices: await listInvoices(tx, t), ...(await uninvoiced(tx, t, month)), start: await start(tx, t), today: today() }));
}

export async function cohostInvoicePage(id: string) {
  return inTenant(async (tx, t) => {
    const i = await getInvoice(tx, t, id);
    if (!i) return null;
    const le = (await tx.query("SELECT name FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0];
    return { i, from: le?.name ?? "Lumina", today: today() };
  });
}

export async function payablesCounts() {
  if (!(await maybeTenantId())) return { bills: 0 };
  return inTenant(async (tx, t) => {
    const r = (await tx.query(
      `SELECT count(*) FILTER (WHERE paid_from='BILL' AND approved_at IS NOT NULL AND settled_on IS NULL AND due_on IS NOT NULL AND due_on <= current_date + 7)::int AS bills
         FROM expense WHERE tenant_id=$1 AND voided_at IS NULL`, [t])).rows[0];
    return { bills: r.bills as number };
  });
}
