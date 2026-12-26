/**
 * Owner charges (what owners are billed for), work orders, markups, and the ledger postings for spending.
 *
 *   Expense approved (operating book)      Dr O6200 property/business cost (per line) · Cr O2010 card / O1000 bank / O3000 own money
 *                                           / O2000 vendor bill / O2020 owed back to a teammate
 *   Bill paid / teammate repaid            Dr O2000 or O2020 · Cr O1000 (stream expense-settled:<id>)
 *   Owner charge, managed home (CUSTODIAL)  trust:     Dr T2100 each owner by share, up to what they have in trust · Cr T2300 due to operating
 *                                           operating: Dr O1300 due from trust (+ Dr O1500 advance for any part beyond their trust money)
 *                                                      · Cr O6200 cost recovered · Cr O4200 markup · Cr O4210 labor
 *   Owner charge, co-hosted home            operating: Dr O1200 owner receivable (each owner by share) · Cr O6200 · Cr O4200 · Cr O4210
 *   Lumina's leased homes and excluded homes are never billed to an owner.
 * Each expense and each charge is its own desired-state stream, so a void posts the reversal. Nothing moves money.
 */
import type { Tx } from "../db/pool.js";
import { postDesiredState, postedStreamLines, type LineSpec } from "../ledger/posting.js";
import { allocate, applyBps, formatMinor } from "../money/money.js";
import { matchText } from "../bank/rules.js";
import { newId } from "../db/ids.js";
import { ownerAvailable } from "../ledger/owner-guard.js";

export const EXPENSE_RULE = "expense@1";
export const CHARGE_RULE = "owner-charge@1";
const T = (account: string, amountMinor: bigint, dims: Partial<LineSpec> = {}): LineSpec => ({ book: "TRUST", account, amountMinor, ...dims });
const O = (account: string, amountMinor: bigint, dims: Partial<LineSpec> = {}): LineSpec => ({ book: "OPERATING", account, amountMinor, ...dims });
const CREDIT_FOR: Record<string, string> = { LUMINA_CARD: "O2010", LUMINA_BANK: "O1000", PERSONAL: "O3000", BILL: "O2000", TEAM: "O2020" };
export const OWED_ACCOUNT: Record<string, string> = { BILL: "O2000", TEAM: "O2020" };

export async function booksStart(tx: Tx, tenantId: string, legalEntityId: string): Promise<string | null> {
  return (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 AND id=$2", [tenantId, legalEntityId])).rows[0]?.d ?? null;
}

/** Adds an operating-book account that a newer chart has but an older book was created without. */
export async function ensureOperatingAccount(tx: Tx, tenantId: string, legalEntityId: string, code: string, name: string, type: string) {
  const book = (await tx.query("SELECT id FROM book WHERE tenant_id=$1 AND legal_entity_id=$2 AND kind='OPERATING'", [tenantId, legalEntityId])).rows[0]?.id;
  if (!book) return;
  const has = (await tx.query("SELECT 1 FROM account WHERE tenant_id=$1 AND book_id=$2 AND code=$3", [tenantId, book, code])).rowCount;
  if (!has) await tx.query(`INSERT INTO account (tenant_id, id, book_id, code, name, type, system_role, requires_dims) VALUES ($1,$2,$3,$4,$5,$6,NULL,'{}')`, [tenantId, newId(), book, code, name, type]);
}

/** Posts (or un-posts, once voided) an expense in the operating book. Spending before the books start isn't posted. */
export async function postExpense(tx: Tx, tenantId: string, legalEntityId: string, expenseId: string) {
  const e = (await tx.query(`SELECT spent_on::text AS d, merchant, paid_from, approved_at, voided_at FROM expense WHERE tenant_id=$1 AND id=$2`, [tenantId, expenseId])).rows[0];
  const start = await booksStart(tx, tenantId, legalEntityId);
  if (!e || !start || e.d < start) return;
  const splits = (await tx.query(`SELECT property_id, amount_minor FROM expense_split WHERE tenant_id=$1 AND expense_id=$2 ORDER BY line_no`, [tenantId, expenseId])).rows;
  let lines: LineSpec[] = [];
  if (e.approved_at && !e.voided_at && splits.length) {
    let total = 0n;
    for (const s of splits) { const a = BigInt(s.amount_minor); total += a; lines.push(O("O6200", a, { propertyId: s.property_id })); }
    lines.push(O(CREDIT_FOR[e.paid_from] ?? "O2010", -total));
    if (e.paid_from === "TEAM") await ensureOperatingAccount(tx, tenantId, legalEntityId, "O2020", "Reimbursements Owed to Team", "LIABILITY");
  }
  await postDesiredState(tx, tenantId, {
    legalEntityId, type: "E-1 ExpenseRecorded", naturalDate: e.d, subjectType: "expense", subjectId: expenseId, inputs: { expense: expenseId, voided: !!e.voided_at },
    originatingSource: "expenses", actor: { kind: "RULE", id: EXPENSE_RULE }, postingRule: EXPENSE_RULE, memo: `${e.merchant}`, streamKey: `expense:${expenseId}`,
  }, lines);
}

/** Markup on materials for a home on a date: the home's own setting, else the default, else none. */
export async function markupFor(tx: Tx, tenantId: string, propertyId: string, on: string): Promise<number> {
  const r = (await tx.query(
    `SELECT markup_bps FROM markup_setting WHERE tenant_id=$1 AND (property_id=$2 OR property_id IS NULL) AND valid_from <= $3
      ORDER BY (property_id IS NULL), valid_from DESC, set_at DESC LIMIT 1`, [tenantId, propertyId, on])).rows[0];
  return r ? Number(r.markup_bps) : 0;
}

export async function setMarkup(tx: Tx, tenantId: string, propertyId: string | null, markupBps: number, validFrom: string, by: string) {
  if (!Number.isInteger(markupBps) || markupBps < 0 || markupBps > 10000) throw new Error("Markup is between 0% and 100%.");
  await tx.query(`INSERT INTO markup_setting (tenant_id, property_id, markup_bps, valid_from, set_by) VALUES ($1,$2,$3,$4,$5)`, [tenantId, propertyId, markupBps, validFrom, by]);
}

export async function listMarkups(tx: Tx, tenantId: string) {
  return (await tx.query(
    `SELECT DISTINCT ON (coalesce(m.property_id::text,'')) m.property_id, p.display_name AS home, m.markup_bps, m.valid_from::text AS valid_from, m.set_by
       FROM markup_setting m LEFT JOIN property p ON p.tenant_id=m.tenant_id AND p.id=m.property_id
      WHERE m.tenant_id=$1 AND m.valid_from <= current_date ORDER BY coalesce(m.property_id::text,''), m.valid_from DESC, m.set_at DESC`, [tenantId])).rows;
}

async function modelOn(tx: Tx, tenantId: string, propertyId: string, on: string): Promise<string | null> {
  return (await tx.query(`SELECT operating_model FROM management_agreement WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)`,
    [tenantId, propertyId, on])).rows[0]?.operating_model ?? null;
}
async function ownersOn(tx: Tx, tenantId: string, propertyId: string, on: string) {
  return (await tx.query(`SELECT owner_party_id, share_bps FROM ownership WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3) ORDER BY owner_party_id`,
    [tenantId, propertyId, on])).rows as Array<{ owner_party_id: string; share_bps: number }>;
}

/** Can this home's owner be billed on this date? A plain-English reason if not. */
export async function whyNotBillable(tx: Tx, tenantId: string, propertyId: string, on: string): Promise<string | null> {
  const model = await modelOn(tx, tenantId, propertyId, on);
  if (!model) return "This home isn't set up yet (no management agreement for that date).";
  if (model === "ARBITRAGE") return "Lumina leases this home, so there's no owner to bill.";
  if (model === "EXCLUDED") return "This home is outside Lumina's books.";
  if (!(await ownersOn(tx, tenantId, propertyId, on)).length) return "No owner is linked to this home yet.";
  return null;
}

/** Posts (or un-posts, once voided) one owner charge. */
export async function postCharge(tx: Tx, tenantId: string, legalEntityId: string, chargeId: string) {
  const c = (await tx.query(`SELECT * , charge_on::text AS d FROM owner_charge WHERE tenant_id=$1 AND id=$2`, [tenantId, chargeId])).rows[0];
  if (!c) return;
  let lines: LineSpec[] = [];
  if (!c.voided_at) {
    const cost = BigInt(c.cost_minor), markup = BigInt(c.markup_minor), labor = BigInt(c.labor_minor);
    const total = cost + markup + labor;
    const model = await modelOn(tx, tenantId, c.property_id, c.d);
    const owners = await ownersOn(tx, tenantId, c.property_id, c.d);
    if (!owners.length || !model || model === "ARBITRAGE" || model === "EXCLUDED") throw new Error((await whyNotBillable(tx, tenantId, c.property_id, c.d)) ?? "Can't bill this home.");
    if (labor) await ensureOperatingAccount(tx, tenantId, legalEntityId, "O4210", "Maintenance Labor Revenue", "REVENUE");
    const parts = allocate(total, owners.map((o) => ({ key: o.owner_party_id, weight: BigInt(o.share_bps) })));
    const income = [O("O6200", -cost, { propertyId: c.property_id }), O("O4200", -markup), O("O4210", -labor)].filter((l) => l.amountMinor !== 0n);
    if (model === "CUSTODIAL") {
      // Charged against the owner's money in trust, but never past what they have there (an owner may not borrow other
      // owners' money). Any remainder is Lumina covering it for them: an advance the owner owes Lumina (O1500).
      const mine = await postedStreamLines(tx, tenantId, `owner-charge:${chargeId}`);
      let toTrust = 0n;
      for (const p of parts) {
        const bal = BigInt((await tx.query(
          `SELECT coalesce(sum(l.amount_minor),0) AS b FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
            WHERE l.tenant_id=$1 AND a.code='T2100' AND l.party_id=$2 AND l.property_id=$3`, [tenantId, p.key, c.property_id])).rows[0].b);
        const own = mine.filter((l) => l.account === "T2100" && l.partyId === p.key).reduce((a, l) => a + l.amountMinor, 0n);
        const atHome = -(bal - own) > 0n ? -(bal - own) : 0n;
        const overall = await ownerAvailable(tx, tenantId, p.key, { streamKey: `owner-charge:${chargeId}` });
        const available = atHome < overall ? atHome : overall;
        const t = p.amountMinor < available ? p.amountMinor : available;
        if (t) lines.push(T("T2100", t, { partyId: p.key, propertyId: c.property_id }));
        if (p.amountMinor - t) lines.push(O("O1500", p.amountMinor - t, { partyId: p.key }));
        toTrust += t;
      }
      if (toTrust) lines.push(T("T2300", -toTrust), O("O1300", toTrust));
      lines.push(...income);
    } else {
      lines = [...parts.map((p) => O("O1200", p.amountMinor, { partyId: p.key })), ...income];
    }
  }
  await postDesiredState(tx, tenantId, {
    legalEntityId, type: "E-2 OwnerCharged", naturalDate: c.d, subjectType: "owner_charge", subjectId: chargeId,
    inputs: { charge: chargeId, voided: !!c.voided_at }, originatingSource: "expenses", actor: { kind: "RULE", id: CHARGE_RULE }, postingRule: CHARGE_RULE,
    memo: c.description, streamKey: `owner-charge:${chargeId}`,
  }, lines);
}

const today = () => new Date().toISOString().slice(0, 10);
export async function chargeDate(tx: Tx, tenantId: string, legalEntityId: string, wanted?: string | null): Promise<string> {
  const start = await booksStart(tx, tenantId, legalEntityId);
  if (!start) throw new Error("The books haven't started yet, so nothing can be billed to an owner. Set Starting balances first.");
  const d = wanted && /^\d{4}-\d{2}-\d{2}$/.test(wanted) ? wanted : today();
  return d < start ? start : d;
}

export async function insertCharge(tx: Tx, tenantId: string, legalEntityId: string, c: { propertyId: string; on: string; description: string; cost: bigint; markupBps: number; labor: bigint;
  sourceType: "EXPENSE_SPLIT" | "WORK_ORDER" | "MANUAL" | "INVENTORY"; sourceId: string | null; sourceLine: number | null }, by: string): Promise<string | null> {
  const why = await whyNotBillable(tx, tenantId, c.propertyId, c.on);
  if (why) throw new Error(why);
  const markup = applyBps(c.cost, c.markupBps);
  const r = await tx.query(
    `INSERT INTO owner_charge (tenant_id, property_id, charge_on, description, cost_minor, markup_minor, markup_bps, labor_minor, source_type, source_id, source_line, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,
    [tenantId, c.propertyId, c.on, c.description.slice(0, 200), c.cost.toString(), markup.toString(), c.markupBps, c.labor.toString(), c.sourceType, c.sourceId, c.sourceLine, by]);
  if (!r.rowCount) return null;
  await postCharge(tx, tenantId, legalEntityId, r.rows[0].id);
  return r.rows[0].id;
}

/** Bills an approved expense line to the home's owner(s) with the home's markup. Null if it was already billed. */
export async function chargeFromSplit(tx: Tx, tenantId: string, legalEntityId: string, expenseId: string, lineNo: number, by: string, on?: string | null): Promise<string | null> {
  const s = (await tx.query(
    `SELECT s.property_id, s.amount_minor, s.owner_billable, s.note, e.merchant, e.category, e.spent_on::text AS spent_on, e.approved_at, e.voided_at, v.name AS vendor
       FROM expense_split s JOIN expense e ON e.tenant_id=s.tenant_id AND e.id=s.expense_id LEFT JOIN vendor v ON v.tenant_id=e.tenant_id AND v.id=e.vendor_id
      WHERE s.tenant_id=$1 AND s.expense_id=$2 AND s.line_no=$3`, [tenantId, expenseId, lineNo])).rows[0];
  if (!s || !s.owner_billable || !s.property_id || !s.approved_at || s.voided_at) return null;
  const d = await chargeDate(tx, tenantId, legalEntityId, on);
  const bps = await markupFor(tx, tenantId, s.property_id, d);
  const { categoryLabel } = await import("./expenses.js");
  return insertCharge(tx, tenantId, legalEntityId, {
    propertyId: s.property_id, on: d, description: `${s.vendor ?? s.merchant} · ${categoryLabel(s.category)} (${s.spent_on})${s.note ? ` · ${s.note}` : ""}`,
    cost: BigInt(s.amount_minor), markupBps: bps, labor: 0n, sourceType: "EXPENSE_SPLIT", sourceId: expenseId, sourceLine: lineNo,
  }, by);
}

export async function addManualCharge(tx: Tx, tenantId: string, legalEntityId: string, i: { propertyId: string; description: string; amountMinor: bigint; on?: string | null }, by: string) {
  const desc = i.description.replace(/\s+/g, " ").trim();
  if (!desc) throw new Error("Say what the charge is for.");
  if (i.amountMinor <= 0n) throw new Error("Enter the amount, like 85.00.");
  const d = await chargeDate(tx, tenantId, legalEntityId, i.on);
  return insertCharge(tx, tenantId, legalEntityId, { propertyId: i.propertyId, on: d, description: desc, cost: i.amountMinor, markupBps: 0, labor: 0n, sourceType: "MANUAL", sourceId: null, sourceLine: null }, by);
}

export async function voidCharge(tx: Tx, tenantId: string, legalEntityId: string, chargeId: string, reason: string, by: string) {
  const r = await tx.query(`UPDATE owner_charge SET voided_at=now(), voided_by=$3, void_reason=$4 WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL RETURNING id`,
    [tenantId, chargeId, by, (reason || "Voided").slice(0, 200)]);
  if (r.rowCount) await postCharge(tx, tenantId, legalEntityId, chargeId);
}

export async function listCharges(tx: Tx, tenantId: string, opts: { propertyId?: string | null; from?: string; to?: string; includeVoid?: boolean } = {}) {
  return (await tx.query(
    `SELECT c.id, c.property_id, p.display_name AS home, c.charge_on::text AS charge_on, c.description, c.cost_minor, c.markup_minor, c.markup_bps, c.labor_minor,
            (c.cost_minor + c.markup_minor + c.labor_minor) AS total_minor, c.source_type, c.source_id, c.source_line, c.created_by, c.voided_at, c.voided_by, c.void_reason
       FROM owner_charge c JOIN property p ON p.tenant_id=c.tenant_id AND p.id=c.property_id
      WHERE c.tenant_id=$1 AND ($2::uuid IS NULL OR c.property_id=$2) AND ($3::date IS NULL OR c.charge_on >= $3) AND ($4::date IS NULL OR c.charge_on < $4)
        AND ($5 OR c.voided_at IS NULL)
      ORDER BY c.charge_on DESC, c.created_at DESC`, [tenantId, opts.propertyId ?? null, opts.from ?? null, opts.to ?? null, !!opts.includeVoid])).rows;
}

// ---------------------------------------------------------------- work orders

export interface WorkOrderIn { propertyId: string; title: string; doneOn?: string | null; doneBy?: string | null; laborMinutes: number; laborRateMinor: bigint; note?: string | null }

/** Opens a work order. Warns (doesn't block) when a similar one is already open for the same home. */
export async function createWorkOrder(tx: Tx, tenantId: string, w: WorkOrderIn, by: string): Promise<{ id: string; number: number; similar: { id: string; number: number; title: string } | null }> {
  const title = w.title.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!title) throw new Error("Say what the job was.");
  if (w.laborMinutes < 0 || w.laborMinutes > 100 * 60) throw new Error("Labor is between 0 and 100 hours.");
  const words = matchText(title).split(" ").filter((x) => x.length > 2).slice(0, 2);
  const similar = (await tx.query(
    `SELECT w.id, w.number, w.title FROM work_order w WHERE w.tenant_id=$1 AND w.property_id=$2 AND w.voided_at IS NULL AND w.created_at > now() - interval '14 days'
        AND NOT EXISTS (SELECT 1 FROM owner_charge c WHERE c.tenant_id=w.tenant_id AND c.source_type='WORK_ORDER' AND c.source_id=w.id AND c.voided_at IS NULL)
      ORDER BY w.created_at DESC`, [tenantId, w.propertyId])).rows.find((r) => words.length && words.every((x) => matchText(r.title).includes(x))) ?? null;
  const number = (await tx.query(`SELECT coalesce(max(number), 1000) + 1 AS n FROM work_order WHERE tenant_id=$1`, [tenantId])).rows[0].n as number;
  const id = (await tx.query(
    `INSERT INTO work_order (tenant_id, number, property_id, title, done_on, done_by, labor_minutes, labor_rate_minor, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [tenantId, number, w.propertyId, title, w.doneOn || null, w.doneBy?.slice(0, 60) || null, Math.round(w.laborMinutes), w.laborRateMinor.toString(), w.note?.slice(0, 500) || null, by])).rows[0].id;
  return { id, number, similar };
}

export async function updateWorkOrder(tx: Tx, tenantId: string, id: string, w: Omit<WorkOrderIn, "propertyId">) {
  await tx.query(`UPDATE work_order SET title=$3, done_on=$4, done_by=$5, labor_minutes=$6, labor_rate_minor=$7, note=$8 WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL`,
    [tenantId, id, w.title.replace(/\s+/g, " ").trim().slice(0, 120), w.doneOn || null, w.doneBy?.slice(0, 60) || null, Math.round(w.laborMinutes), w.laborRateMinor.toString(), w.note?.slice(0, 500) || null]);
}

export const laborMinor = (minutes: number, rateMinor: bigint) => (BigInt(Math.round(minutes)) * rateMinor + 30n) / 60n;

export async function workOrderDetail(tx: Tx, tenantId: string, id: string) {
  const w = (await tx.query(
    `SELECT w.*, w.done_on::text AS done_on, p.display_name AS home FROM work_order w JOIN property p ON p.tenant_id=w.tenant_id AND p.id=w.property_id WHERE w.tenant_id=$1 AND w.id=$2`,
    [tenantId, id])).rows[0];
  if (!w) return null;
  const materials = (await tx.query(
    `SELECT s.expense_id, s.line_no, s.amount_minor, s.owner_billable, e.merchant, e.spent_on::text AS spent_on, e.approved_at, e.voided_at, e.receipt_id, v.name AS vendor
       FROM expense_split s JOIN expense e ON e.tenant_id=s.tenant_id AND e.id=s.expense_id LEFT JOIN vendor v ON v.tenant_id=e.tenant_id AND v.id=e.vendor_id
      WHERE s.tenant_id=$1 AND s.work_order_id=$2 AND e.voided_at IS NULL ORDER BY e.spent_on`, [tenantId, id])).rows;
  const charge = (await listCharges(tx, tenantId, { propertyId: w.property_id })).find((c) => c.source_type === "WORK_ORDER" && c.source_id === id) ?? null;
  const approvedCost = materials.filter((m) => m.approved_at && m.owner_billable).reduce((a, m) => a + BigInt(m.amount_minor), 0n);
  const bps = await markupFor(tx, tenantId, w.property_id, today());
  const labor = laborMinor(w.labor_minutes, BigInt(w.labor_rate_minor));
  return { w, materials, charge, preview: { cost: approvedCost, markupBps: bps, markup: applyBps(approvedCost, bps), labor, total: approvedCost + applyBps(approvedCost, bps) + labor },
    pending: materials.filter((m) => !m.approved_at).length };
}

/**
 * Bills a finished work order to the owner: approved materials, the markup on them, and labor, as one charge on
 * their statement. Posting again after more materials were approved replaces the earlier charge.
 */
export async function postWorkOrder(tx: Tx, tenantId: string, legalEntityId: string, id: string, by: string): Promise<{ chargeId: string; replaced: boolean }> {
  const d = await workOrderDetail(tx, tenantId, id);
  if (!d || d.w.voided_at) throw new Error("Work order not found.");
  if (!d.w.done_on) throw new Error("Add the date the work was done first. Owners are only billed for finished work.");
  if (d.preview.total <= 0n) throw new Error("Nothing to bill yet: add labor or approve the materials for this job.");
  if (d.pending) throw new Error(`${d.pending} material purchase${d.pending > 1 ? "s are" : " is"} still waiting for approval on Expenses. Approve or remove ${d.pending > 1 ? "them" : "it"} first.`);
  let replaced = false;
  if (d.charge) {
    if (BigInt(d.charge.total_minor) === d.preview.total) return { chargeId: d.charge.id, replaced: false };
    await voidCharge(tx, tenantId, legalEntityId, d.charge.id, "Work order updated", by);
    replaced = true;
  }
  const on = await chargeDate(tx, tenantId, legalEntityId);
  const hours = d.w.labor_minutes ? ` · ${(d.w.labor_minutes / 60).toFixed(2).replace(/\.?0+$/, "")} h labor` : "";
  const chargeId = await insertCharge(tx, tenantId, legalEntityId, {
    propertyId: d.w.property_id, on, description: `Work order #${d.w.number}: ${d.w.title} (done ${d.w.done_on})${hours}`,
    cost: d.preview.cost, markupBps: d.preview.markupBps, labor: d.preview.labor, sourceType: "WORK_ORDER", sourceId: id, sourceLine: null,
  }, by);
  if (!chargeId) throw new Error("This work order was just billed by someone else. Refresh the page.");
  return { chargeId, replaced };
}

export async function voidWorkOrder(tx: Tx, tenantId: string, legalEntityId: string, id: string, by: string) {
  const c = (await tx.query(`SELECT id FROM owner_charge WHERE tenant_id=$1 AND source_type='WORK_ORDER' AND source_id=$2 AND voided_at IS NULL`, [tenantId, id])).rows[0];
  if (c) await voidCharge(tx, tenantId, legalEntityId, c.id, "Work order voided", by);
  await tx.query(`UPDATE work_order SET voided_at=now(), voided_by=$3 WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL`, [tenantId, id, by]);
}

export async function listWorkOrders(tx: Tx, tenantId: string) {
  return (await tx.query(
    `SELECT w.id, w.number, w.title, w.property_id, p.display_name AS home, w.done_on::text AS done_on, w.done_by, w.labor_minutes, w.labor_rate_minor, w.created_at, w.voided_at,
            (SELECT count(*)::int FROM expense_split s JOIN expense e ON e.tenant_id=s.tenant_id AND e.id=s.expense_id WHERE s.tenant_id=w.tenant_id AND s.work_order_id=w.id AND e.voided_at IS NULL) AS materials,
            (SELECT coalesce(sum(s.amount_minor),0) FROM expense_split s JOIN expense e ON e.tenant_id=s.tenant_id AND e.id=s.expense_id WHERE s.tenant_id=w.tenant_id AND s.work_order_id=w.id AND e.voided_at IS NULL) AS materials_minor,
            c.id AS charge_id, (c.cost_minor + c.markup_minor + c.labor_minor) AS charged_minor, c.charge_on::text AS charged_on
       FROM work_order w JOIN property p ON p.tenant_id=w.tenant_id AND p.id=w.property_id
       LEFT JOIN owner_charge c ON c.tenant_id=w.tenant_id AND c.source_type='WORK_ORDER' AND c.source_id=w.id AND c.voided_at IS NULL
      WHERE w.tenant_id=$1 ORDER BY w.voided_at IS NOT NULL, w.number DESC LIMIT 500`, [tenantId])).rows;
}

export const fmt = (m: bigint) => `$${formatMinor(m < 0n ? -m : m)}`;
