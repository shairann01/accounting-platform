/**
 * Owner billing check: for a month, did every cost that should reach an owner reach them once, at the right amount,
 * and did nothing reach them that shouldn't? Read-only: it lists findings; a person fixes or marks each one OK.
 *
 *   Money missing    approved owner-billable line not billed · finished work order not billed after 7 days ·
 *                    spending at a managed home marked "company cost" in a usually-billed category (check) ·
 *                    expense still not approved after 30 days
 *   Wrong amount     markup differs from the home's markup for that date · work order billed before newer materials were approved
 *   Shouldn't bill   same cost billed twice (two charges, same home, same amount within 7 days) ·
 *                    a trust bank bill charged to the owners AND the same purchase billed from Expenses ·
 *                    a charge at a home Lumina leases or that is outside the books · charged before the work was done
 */
import type { Tx } from "../db/pool.js";
import { applyBps, formatMinor } from "../money/money.js";
import { CATEGORIES } from "./expenses.js";
import { markupFor, workOrderDetail } from "./charges.js";

export type FindingKind = "MISSING" | "WRONG_AMOUNT" | "SHOULD_NOT_BILL";
export interface Finding {
  key: string; kind: FindingKind; title: string; why: string; amountMinor: bigint; home: string | null;
  link: string; action: "BILL" | "OPEN" | "VOID_CHARGE" | "REVIEW"; ref: { expenseId?: string; line?: number; chargeId?: string; workOrderId?: string };
}

const $ = (m: bigint) => `$${formatMinor(m < 0n ? -m : m)}`;

export async function ownerBillingCheck(tx: Tx, tenantId: string, from: string, to: string, today = new Date().toISOString().slice(0, 10)) {
  const out: Finding[] = [];
  const billableCats = CATEGORIES.filter((c) => c.ownerBillable).map((c) => c.key);

  // 1. Approved owner-billable lines (outside work orders) with no live charge.
  for (const r of (await tx.query(
    `SELECT s.expense_id, s.line_no, s.amount_minor, p.display_name AS home, e.merchant, e.spent_on::text AS d
       FROM expense_split s JOIN expense e ON e.tenant_id=s.tenant_id AND e.id=s.expense_id JOIN property p ON p.tenant_id=s.tenant_id AND p.id=s.property_id
      WHERE s.tenant_id=$1 AND s.owner_billable AND s.work_order_id IS NULL AND e.approved_at IS NOT NULL AND e.voided_at IS NULL AND e.spent_on >= $2 AND e.spent_on < $3
        AND NOT EXISTS (SELECT 1 FROM owner_charge c WHERE c.tenant_id=s.tenant_id AND c.source_type='EXPENSE_SPLIT' AND c.source_id=s.expense_id AND c.source_line=s.line_no AND c.voided_at IS NULL)`,
    [tenantId, from, to])).rows) {
    out.push({ key: `unbilled:${r.expense_id}:${r.line_no}`, kind: "MISSING", home: r.home, amountMinor: BigInt(r.amount_minor), action: "BILL",
      title: `${$(BigInt(r.amount_minor))} at ${r.merchant} (${r.d}) never reached ${r.home}'s owner`, why: "It's marked \"bill the owner\" and approved, but no charge is on their statement.",
      link: `/expenses/${r.expense_id}`, ref: { expenseId: r.expense_id, line: r.line_no } });
  }

  // 2. Managed or co-hosted home, usually-billed category, marked company cost.
  for (const r of (await tx.query(
    `SELECT s.expense_id, s.line_no, s.amount_minor, p.display_name AS home, e.merchant, e.category, e.spent_on::text AS d
       FROM expense_split s JOIN expense e ON e.tenant_id=s.tenant_id AND e.id=s.expense_id JOIN property p ON p.tenant_id=s.tenant_id AND p.id=s.property_id
       JOIN management_agreement m ON m.tenant_id=s.tenant_id AND m.property_id=s.property_id AND m.valid_from <= e.spent_on AND (m.valid_to IS NULL OR m.valid_to > e.spent_on)
      WHERE s.tenant_id=$1 AND NOT s.owner_billable AND s.work_order_id IS NULL AND e.voided_at IS NULL AND e.spent_on >= $2 AND e.spent_on < $3
        AND m.operating_model IN ('CUSTODIAL','NON_CUSTODIAL_SPLIT','NON_CUSTODIAL_INVOICE') AND e.category = ANY($4::text[])`,
    [tenantId, from, to, billableCats])).rows) {
    out.push({ key: `company-cost:${r.expense_id}:${r.line_no}`, kind: "MISSING", home: r.home, amountMinor: BigInt(r.amount_minor), action: "REVIEW",
      title: `${$(BigInt(r.amount_minor))} at ${r.merchant} for ${r.home} (${r.d}) is set as Lumina's own cost`,
      why: "This kind of spending is usually billed to the owner. If Lumina is covering it on purpose, mark it OK.", link: `/expenses/${r.expense_id}`, ref: { expenseId: r.expense_id, line: r.line_no } });
  }

  // 3. Finished work orders not billed after 7 days; billed work orders whose materials changed; billed before done.
  const wos = (await tx.query(
    `SELECT w.id, w.number, w.title, w.done_on::text AS done_on, p.display_name AS home FROM work_order w JOIN property p ON p.tenant_id=w.tenant_id AND p.id=w.property_id
      WHERE w.tenant_id=$1 AND w.voided_at IS NULL AND (w.done_on IS NULL OR (w.done_on >= $2 AND w.done_on < $3) OR w.created_at >= $2::date)`, [tenantId, from, to])).rows;
  for (const w of wos) {
    const d = await workOrderDetail(tx, tenantId, w.id);
    if (!d) continue;
    if (!d.charge && w.done_on && w.done_on <= addDays(today, -7) && d.preview.total > 0n) {
      out.push({ key: `wo-unbilled:${w.id}`, kind: "MISSING", home: w.home, amountMinor: d.preview.total, action: "OPEN", link: `/work-orders/${w.id}`, ref: { workOrderId: w.id },
        title: `Work order #${w.number} (${w.title}) at ${w.home} was finished ${w.done_on} but isn't billed`, why: "Labor and materials for finished work should be on the owner's statement." });
    }
    if (d.charge && !d.pending && BigInt(d.charge.total_minor) !== d.preview.total) {
      out.push({ key: `wo-changed:${w.id}:${d.preview.total}`, kind: "WRONG_AMOUNT", home: w.home, amountMinor: d.preview.total - BigInt(d.charge.total_minor), action: "OPEN",
        link: `/work-orders/${w.id}`, ref: { workOrderId: w.id },
        title: `Work order #${w.number} at ${w.home} was billed ${$(BigInt(d.charge.total_minor))} but now comes to ${$(d.preview.total)}`, why: "Materials or labor changed after it was billed. Bill it again to replace the old charge." });
    }
    if (d.charge && w.done_on && d.charge.charge_on < w.done_on) {
      out.push({ key: `wo-early:${w.id}`, kind: "SHOULD_NOT_BILL", home: w.home, amountMinor: BigInt(d.charge.total_minor), action: "REVIEW", link: `/work-orders/${w.id}`, ref: { workOrderId: w.id },
        title: `Work order #${w.number} at ${w.home} was billed on ${d.charge.charge_on}, before the work was done (${w.done_on})`, why: "Owners should only be billed for finished work." });
    }
  }

  // 4. Charges in the month: wrong markup, duplicates, homes that can't be billed.
  const charges = (await tx.query(
    `SELECT c.id, c.property_id, p.display_name AS home, c.charge_on::text AS d, c.description, c.cost_minor, c.markup_minor, c.markup_bps, c.labor_minor, c.source_type,
            (c.cost_minor + c.markup_minor + c.labor_minor) AS total,
            (SELECT operating_model FROM management_agreement m WHERE m.tenant_id=c.tenant_id AND m.property_id=c.property_id AND m.valid_from <= c.charge_on AND (m.valid_to IS NULL OR m.valid_to > c.charge_on)) AS model
       FROM owner_charge c JOIN property p ON p.tenant_id=c.tenant_id AND p.id=c.property_id
      WHERE c.tenant_id=$1 AND c.voided_at IS NULL AND c.charge_on >= $2 AND c.charge_on < $3 ORDER BY c.charge_on, c.id`, [tenantId, from, to])).rows;
  for (const c of charges) {
    if (c.source_type !== "MANUAL") {
      const bps = await markupFor(tx, tenantId, c.property_id, c.d);
      const want = applyBps(BigInt(c.cost_minor), bps);
      if (want !== BigInt(c.markup_minor)) {
        out.push({ key: `markup:${c.id}:${bps}`, kind: "WRONG_AMOUNT", home: c.home, amountMinor: want - BigInt(c.markup_minor), action: "REVIEW", link: `/charges?home=${c.property_id}`, ref: { chargeId: c.id },
          title: `Markup on "${c.description}" is ${c.markup_bps / 100}% (${$(BigInt(c.markup_minor))}); ${c.home}'s markup for ${c.d} is ${bps / 100}% (${$(want)})`,
          why: bps === 0 ? "This home has no markup set for that date, so none should be added." : "The markup changed, or this charge was made under another setting." });
      }
    }
    if (c.model === "ARBITRAGE" || c.model === "EXCLUDED") {
      out.push({ key: `no-owner:${c.id}`, kind: "SHOULD_NOT_BILL", home: c.home, amountMinor: BigInt(c.total), action: "VOID_CHARGE", link: `/charges?home=${c.property_id}`, ref: { chargeId: c.id },
        title: `${c.home} was billed ${$(BigInt(c.total))} (${c.description})`, why: c.model === "ARBITRAGE" ? "Lumina leases this home, so there's no owner to bill." : "This home is outside Lumina's books." });
    }
  }
  for (let i = 0; i < charges.length; i++) for (let j = i + 1; j < charges.length; j++) {
    const a = charges[i]!, b = charges[j]!;
    if (a.property_id === b.property_id && a.cost_minor === b.cost_minor && BigInt(a.cost_minor) > 0n && Math.abs(daysBetween(a.d, b.d)) <= 7) {
      out.push({ key: `dup:${a.id}:${b.id}`, kind: "SHOULD_NOT_BILL", home: a.home, amountMinor: BigInt(b.total), action: "VOID_CHARGE", link: `/charges?home=${a.property_id}`, ref: { chargeId: b.id },
        title: `${a.home} may be billed twice for ${$(BigInt(a.cost_minor))}: "${a.description}" and "${b.description}"`, why: "Two charges, same home, same cost, within a week. Void one if it's the same purchase." });
    }
  }

  // 5. A bill paid from trust and charged to the owners on the Ledger page, and the same purchase billed again from Expenses.
  for (const r of (await tx.query(
    `SELECT b.id AS bank_id, b.description, b.posted_on::text AS d, -b.amount_minor AS amt, c.id AS charge_id, c.description AS cdesc, p.display_name AS home, c.property_id
       FROM bank_line_decision dd JOIN bank_transaction b ON b.tenant_id=dd.tenant_id AND b.id=dd.bank_transaction_id
       JOIN owner_charge c ON c.tenant_id=dd.tenant_id AND c.property_id=dd.property_id AND c.voided_at IS NULL AND c.cost_minor = -b.amount_minor AND abs(c.charge_on - b.posted_on) <= 10
       JOIN property p ON p.tenant_id=c.tenant_id AND p.id=c.property_id
      WHERE dd.tenant_id=$1 AND dd.treatment='HOME_EXPENSE' AND b.posted_on >= $2 AND b.posted_on < $3`, [tenantId, addDays(from, -10), to])).rows) {
    out.push({ key: `trust-and-expense:${r.bank_id}:${r.charge_id}`, kind: "SHOULD_NOT_BILL", home: r.home, amountMinor: BigInt(r.amt), action: "VOID_CHARGE", link: `/charges?home=${r.property_id}`, ref: { chargeId: r.charge_id },
      title: `${$(BigInt(r.amt))} for ${r.home} was paid from trust and charged to the owners (${r.description}, ${r.d}), and also billed as "${r.cdesc}"`,
      why: "The owners would pay for it twice. Void the charge if it's the same bill." });
  }

  // 6. Expenses waiting more than 30 days.
  for (const r of (await tx.query(
    `SELECT e.id, e.merchant, e.amount_minor, e.spent_on::text AS d FROM expense e
      WHERE e.tenant_id=$1 AND e.approved_at IS NULL AND e.voided_at IS NULL AND e.spent_on < $2::date - 30 AND e.spent_on >= $3::date - 120`, [tenantId, today, from])).rows) {
    out.push({ key: `stale:${r.id}`, kind: "MISSING", home: null, amountMinor: BigInt(r.amount_minor), action: "OPEN", link: `/expenses/${r.id}`, ref: { expenseId: r.id },
      title: `${$(BigInt(r.amount_minor))} at ${r.merchant} (${r.d}) has waited over 30 days`, why: "If it was for a home, the owner hasn't been billed yet." });
  }

  const dismissed = new Map((await tx.query(`SELECT finding_key, dismissed_by, note FROM owner_check_dismissal WHERE tenant_id=$1`, [tenantId])).rows.map((r) => [r.finding_key, r]));
  const open = out.filter((f) => !dismissed.has(f.key));
  const okayed = out.filter((f) => dismissed.has(f.key)).map((f) => ({ ...f, dismissedBy: dismissed.get(f.key)!.dismissed_by as string, note: dismissed.get(f.key)!.note as string | null }));

  const totals = (await tx.query(
    `SELECT
       (SELECT coalesce(sum(s.amount_minor),0) FROM expense_split s JOIN expense e ON e.tenant_id=s.tenant_id AND e.id=s.expense_id
         WHERE s.tenant_id=$1 AND s.owner_billable AND e.voided_at IS NULL AND e.spent_on >= $2 AND e.spent_on < $3) AS billable,
       (SELECT coalesce(sum(c.cost_minor),0) FROM owner_charge c WHERE c.tenant_id=$1 AND c.voided_at IS NULL AND c.charge_on >= $2 AND c.charge_on < $3 AND c.source_type <> 'MANUAL') AS billed_cost,
       (SELECT coalesce(sum(c.cost_minor + c.markup_minor + c.labor_minor),0) FROM owner_charge c WHERE c.tenant_id=$1 AND c.voided_at IS NULL AND c.charge_on >= $2 AND c.charge_on < $3) AS billed_total,
       (SELECT coalesce(sum(c.markup_minor + c.labor_minor),0) FROM owner_charge c WHERE c.tenant_id=$1 AND c.voided_at IS NULL AND c.charge_on >= $2 AND c.charge_on < $3) AS earned`,
    [tenantId, from, to])).rows[0];
  return {
    open, okayed,
    totals: { billable: BigInt(totals.billable), billedCost: BigInt(totals.billed_cost), billedTotal: BigInt(totals.billed_total), earned: BigInt(totals.earned),
      atRisk: open.reduce((a, f) => a + (f.amountMinor < 0n ? -f.amountMinor : f.amountMinor), 0n) },
  };
}

export async function dismissFinding(tx: Tx, tenantId: string, key: string, note: string | null, by: string) {
  await tx.query(`INSERT INTO owner_check_dismissal (tenant_id, finding_key, note, dismissed_by) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, finding_key) DO NOTHING`,
    [tenantId, key.slice(0, 200), note?.slice(0, 200) || null, by]);
}
export async function undismissFinding(tx: Tx, tenantId: string, key: string) {
  await tx.query(`DELETE FROM owner_check_dismissal WHERE tenant_id=$1 AND finding_key=$2`, [tenantId, key]);
}

function addDays(d: string, n: number): string { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
function daysBetween(a: string, b: string): number { return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400_000); }
