/**
 * Bills and reimbursements: approved expenses Lumina still owes someone for. A vendor bill (paid_from BILL, Cr O2000)
 * or a teammate's own money (TEAM, Cr O2020). Marking one paid records how and when it was paid and posts
 * Dr O2000/O2020 · Cr O1000. This never sends a payment: the money goes out through the bank or Ramp as usual.
 */
import type { Tx } from "../db/pool.js";
import { postDesiredState, type LineSpec } from "../ledger/posting.js";
import { EXPENSE_COLS, statusOf } from "../expenses/expenses.js";
import { OWED_ACCOUNT } from "../expenses/charges.js";

export const SETTLE_RULE = "expense-settled@1";
const O = (account: string, amountMinor: bigint): LineSpec => ({ book: "OPERATING", account, amountMinor });
const day = /^\d{4}-\d{2}-\d{2}$/;

async function postSettlement(tx: Tx, tenantId: string, legalEntityId: string, id: string) {
  const e = (await tx.query(`SELECT paid_from, amount_minor, merchant, settled_on::text AS d, approved_at, voided_at FROM expense WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0];
  if (!e) return;
  const start = (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 AND id=$2", [tenantId, legalEntityId])).rows[0]?.d;
  const owed = OWED_ACCOUNT[e.paid_from];
  const lines: LineSpec[] = [];
  if (owed && e.d && e.approved_at && !e.voided_at && start && e.d >= start) {
    const a = BigInt(e.amount_minor);
    lines.push(O(owed, a), O("O1000", -a));
  }
  await postDesiredState(tx, tenantId, {
    legalEntityId, type: "E-3 ExpenseSettled", naturalDate: e.d ?? start ?? new Date().toISOString().slice(0, 10), subjectType: "expense", subjectId: id,
    inputs: { expense: id, settledOn: e.d }, originatingSource: "expenses", actor: { kind: "RULE", id: SETTLE_RULE }, postingRule: SETTLE_RULE,
    memo: `Paid: ${e.merchant}`, streamKey: `expense-settled:${id}`,
  }, lines);
}

/** Records that an approved bill was paid, or a teammate was paid back. */
export async function markPaid(tx: Tx, tenantId: string, legalEntityId: string, ids: string[], on: string, ref: string | null, by: string): Promise<number> {
  if (!day.test(on)) throw new Error("Add the date it was paid, like 2026-12-20.");
  if (on > new Date().toISOString().slice(0, 10)) throw new Error("The paid date can't be in the future. Mark it paid once it has gone out.");
  const start = (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 AND id=$2", [tenantId, legalEntityId])).rows[0]?.d;
  let n = 0;
  for (const id of ids) {
    const e = (await tx.query(`SELECT paid_from, approved_at, voided_at, settled_on, spent_on::text AS spent FROM expense WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0];
    if (!e || e.voided_at || e.settled_on) continue;
    if (!OWED_ACCOUNT[e.paid_from]) throw new Error("Only vendor bills and teammates' purchases get marked paid.");
    if (!e.approved_at) throw new Error("Approve it before marking it paid.");
    if (on < e.spent) throw new Error("The paid date is before the bill date.");
    if (start && e.spent >= start && on < start) throw new Error("The paid date is before the books start.");
    await tx.query(`UPDATE expense SET settled_on=$3, settled_ref=$4, settled_by=$5, settled_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, on, ref?.slice(0, 80) || null, by]);
    await postSettlement(tx, tenantId, legalEntityId, id);
    n++;
  }
  return n;
}

export async function undoPaid(tx: Tx, tenantId: string, legalEntityId: string, id: string) {
  await tx.query(`UPDATE expense SET settled_on=NULL, settled_ref=NULL, settled_by=NULL, settled_at=NULL WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
  await postSettlement(tx, tenantId, legalEntityId, id);
}

/** Vendor bills, newest first, each with whether it's overdue. */
export async function listBills(tx: Tx, tenantId: string, today: string) {
  const rows = (await tx.query(
    `SELECT ${EXPENSE_COLS} FROM expense e LEFT JOIN vendor v ON v.tenant_id=e.tenant_id AND v.id=e.vendor_id
      WHERE e.tenant_id=$1 AND e.paid_from='BILL' ORDER BY (e.settled_on IS NULL AND e.voided_at IS NULL) DESC, coalesce(e.due_on, e.spent_on), e.created_at LIMIT 1000`, [tenantId])).rows;
  return rows.map((r: any) => {
    const status = statusOf(r);
    const open = status === "APPROVED" && !r.settled_on;
    return { ...r, status, stage: r.voided_at ? "VOID" : r.settled_on ? "PAID" : open ? "TO_PAY" : "TO_APPROVE",
      overdue: open && !!r.due_on && r.due_on < today, dueSoon: open && !!r.due_on && r.due_on >= today && daysBetween(today, r.due_on) <= 7 };
  });
}

/** What each teammate is owed back for purchases they made with their own money. */
export async function listReimbursements(tx: Tx, tenantId: string) {
  const rows = (await tx.query(
    `SELECT ${EXPENSE_COLS} FROM expense e LEFT JOIN vendor v ON v.tenant_id=e.tenant_id AND v.id=e.vendor_id
      WHERE e.tenant_id=$1 AND e.paid_from='TEAM' AND e.voided_at IS NULL ORDER BY e.paid_for, e.spent_on DESC LIMIT 1000`, [tenantId])).rows.map((r: any) => ({ ...r, status: statusOf(r) }));
  const people = new Map<string, { name: string; owed: bigint; waiting: bigint; open: any[]; paid: any[] }>();
  for (const r of rows) {
    const k = String(r.paid_for).toLowerCase();
    const p = people.get(k) ?? { name: r.paid_for as string, owed: 0n, waiting: 0n, open: [] as any[], paid: [] as any[] };
    if (r.settled_on) p.paid.push(r);
    else { p.open.push(r); if (r.status === "APPROVED") p.owed += BigInt(r.amount_minor); else p.waiting += BigInt(r.amount_minor); }
    people.set(k, p);
  }
  return [...people.values()];
}

function daysBetween(a: string, b: string) { return Math.round((Date.parse(b) - Date.parse(a)) / 86400000); }
