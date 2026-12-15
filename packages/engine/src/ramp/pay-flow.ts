/**
 * Where payments come from (approved payout runs, bills, reimbursements, cleaner pay), the send step across
 * transactions, and closing the loop when Ramp shows a bill paid. See pay.ts for the safety rules.
 */
import type pg from "pg";
import { withTenant, type Tx } from "../db/pool.js";
import { listBills, listReimbursements, markPaid } from "../payables/settle.js";
import { runDetail, markRunPaid } from "../payables/cleaning.js";
import { preparePayment, markSending, recordSendResult, applyBillStatus, type RampPayClient } from "./pay.js";

/** Owner payouts for a month: one payment per owner who is ready (the payout run's own checks already passed). */
export async function prepareOwnerPayouts(tx: Tx, tenantId: string, monthKey: string, owners: Array<{ partyId: string; name: string; sendMinor: bigint }>, by: string) {
  let n = 0;
  for (const o of owners) if (o.sendMinor > 0n) {
    await preparePayment(tx, tenantId, { kind: "OWNER_PAYOUT", sourceRef: monthKey, payeeKind: "PARTY", payeeKey: o.partyId, payeeName: o.name, amountMinor: o.sendMinor, memo: `Lumina owner distribution ${monthKey}` }, by);
    n++;
  }
  return n;
}

/** Approved, unpaid vendor bills and teammates' reimbursements, and approved unpaid cleaner pay runs. */
export async function preparePayables(tx: Tx, tenantId: string, today: string, by: string) {
  let bills = 0, team = 0, cleaners = 0, skipped = 0;
  for (const b of await listBills(tx, tenantId, today)) {
    if (b.stage !== "TO_PAY") continue;
    if (!b.vendor_id) { skipped++; continue; }
    await preparePayment(tx, tenantId, { kind: "BILL", sourceRef: b.id, payeeKind: "VENDOR", payeeKey: b.vendor_id, payeeName: b.vendor ?? b.merchant ?? "Vendor",
      amountMinor: BigInt(b.amount_minor), memo: `Bill ${b.bill_no ?? ""} ${b.merchant ?? ""}`.replace(/\s+/g, " ").trim() }, by);
    bills++;
  }
  for (const p of await listReimbursements(tx, tenantId)) for (const e of p.open) {
    if (e.status !== "APPROVED") continue;
    await preparePayment(tx, tenantId, { kind: "REIMBURSEMENT", sourceRef: e.id, payeeKind: "TEAM", payeeKey: String(p.name).toLowerCase(), payeeName: p.name,
      amountMinor: BigInt(e.amount_minor), memo: `Reimbursement: ${e.merchant ?? "purchase"} ${e.spent_on ?? ""}`.trim() }, by);
    team++;
  }
  const runs = (await tx.query(`SELECT id FROM cleaning_run WHERE tenant_id=$1 AND approved_at IS NOT NULL AND settled_on IS NULL AND voided_at IS NULL`, [tenantId])).rows;
  for (const r of runs) {
    const d = (await runDetail(tx, tenantId, r.id))!;
    const per = (await tx.query(`SELECT c.id, c.name, sum(l.amount_minor) AS total FROM cleaning_line l JOIN cleaner c ON c.tenant_id=l.tenant_id AND c.id=l.cleaner_id
       WHERE l.tenant_id=$1 AND l.run_id=$2 GROUP BY c.id, c.name`, [tenantId, r.id])).rows;
    for (const c of per) {
      await preparePayment(tx, tenantId, { kind: "CLEANER", sourceRef: r.id, payeeKind: "CLEANER", payeeKey: c.id, payeeName: c.name,
        amountMinor: BigInt(c.total), memo: `Cleaner pay run #${d.run.number}` }, by);
      cleaners++;
    }
  }
  return { bills, team, cleaners, skipped };
}

/** Sends one payment: SENT is committed first, then Ramp is called once, then the result is saved. */
export async function sendPayment(db: pg.Pool, tenantId: string, id: string, by: string, client: RampPayClient) {
  const body = await withTenant(db, tenantId, (tx) => markSending(tx, tenantId, id, by));
  let result: { billId?: string | null; status?: string | null; error?: string | null };
  try {
    const bill = await client.createBill(body);
    result = { billId: bill?.id ?? null, status: bill?.status ?? null };
  } catch (e: any) {
    result = { error: `Not sure it went through: ${String(e?.message ?? e)}. Check Ramp Bill Pay before doing anything else.` };
  }
  await withTenant(db, tenantId, (tx) => recordSendResult(tx, tenantId, id, result));
  return result;
}

/** Checks every sent payment's bill in Ramp; paid ones close their bill, reimbursement or cleaner run in the books. */
export async function refreshSentPayments(db: pg.Pool, tenantId: string, legalEntityId: string, client: RampPayClient, today: string) {
  const sent = await withTenant(db, tenantId, async (tx) => (await tx.query(`SELECT id, kind, source_ref, ramp_bill_id FROM payment WHERE tenant_id=$1 AND status='SENT' AND ramp_bill_id IS NOT NULL`, [tenantId])).rows);
  let paid = 0;
  for (const p of sent) {
    const bill = await client.bill(p.ramp_bill_id);
    await withTenant(db, tenantId, async (tx) => {
      const r = await applyBillStatus(tx, tenantId, p.id, bill);
      if (!r?.paid) return;
      paid++;
      await settleSource(tx, tenantId, legalEntityId, p, today);
    });
  }
  return { checked: sent.length, paid };
}

export async function settleSource(tx: Tx, tenantId: string, legalEntityId: string, p: { kind: string; source_ref: string; ramp_bill_id: string | null }, today: string) {
  const ref = p.ramp_bill_id ? `Ramp bill ${p.ramp_bill_id.slice(0, 8)}` : "Ramp";
  if (p.kind === "BILL" || p.kind === "REIMBURSEMENT") {
    const open = (await tx.query(`SELECT 1 FROM expense WHERE tenant_id=$1 AND id=$2 AND settled_on IS NULL`, [tenantId, p.source_ref])).rows.length;
    if (open) await markPaid(tx, tenantId, legalEntityId, [p.source_ref], today, ref, "Ramp");
  } else if (p.kind === "CLEANER") {
    const left = (await tx.query(`SELECT count(*)::int AS n FROM payment WHERE tenant_id=$1 AND kind='CLEANER' AND source_ref=$2 AND status NOT IN ('PAID','CANCELLED') AND NOT is_test`, [tenantId, p.source_ref])).rows[0].n;
    const d = await runDetail(tx, tenantId, p.source_ref);
    if (!left && d?.stage === "TO_PAY") await markRunPaid(tx, tenantId, legalEntityId, p.source_ref, today, ref, "Ramp");
  }
  // Owner payouts show up in the trust bank feed as owner payments; the trust book posts them from there.
}
