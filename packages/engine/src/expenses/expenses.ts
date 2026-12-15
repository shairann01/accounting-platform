/**
 * Spending Lumina made (card, Lumina bank, someone's own money): receipts, coding, splits across homes, rules, approval.
 * Approving an expense posts it to the operating book and turns the owner-billable lines into owner charges
 * (see charges.ts). Nothing here pays anyone, and Guesty is never written to.
 *
 * Status, worked out from the record (never stored):
 *   VOID · APPROVED · NEEDS_2ND (one of two approvals given) · NEEDS_CODING (no category, or splits don't add up)
 *   · NEEDS_RECEIPT (over $75, no receipt or reason) · READY
 */
import { createHash, randomBytes } from "node:crypto";
import type { Tx } from "../db/pool.js";
import { matchText } from "../bank/rules.js";
import { parseCsv, plainNumber, usDate } from "../airbnb/csv.js";
import { parseDecimalToMinor } from "../money/money.js";
import cats from "../../../../config/lumina-expense-categories.json" with { type: "json" };
import { chargeFromSplit, postExpense } from "./charges.js";
import { needsTwoPeople } from "../payables/approvals.js";

export type PaidFrom = "LUMINA_CARD" | "LUMINA_BANK" | "PERSONAL" | "BILL" | "TEAM";
export type Allocation = "BUSINESS" | "PROPERTY" | "MIXED";
export type ExpenseStatus = "VOID" | "APPROVED" | "NEEDS_CODING" | "NEEDS_RECEIPT" | "READY" | "NEEDS_2ND";
export const CATEGORIES: { key: string; label: string; ownerBillable: boolean }[] = cats.categories;
export const categoryLabel = (k: string | null) => CATEGORIES.find((c) => c.key === k)?.label ?? k ?? "";
/** Receipts are required above this (the IRS keeps $75 as the usual line for documented business expenses). */
export const RECEIPT_REQUIRED_OVER = 7500n;
export const RECEIPT_LINK_DAYS = 14;

export const PAID_FROM_LABEL: Record<PaidFrom, string> = {
  LUMINA_CARD: "Lumina card (Ramp or other)", LUMINA_BANK: "Lumina bank account", PERSONAL: "Lumina owner's own money",
  BILL: "Vendor bill (not paid yet)", TEAM: "A teammate's own money (pay them back)",
};

/** "HOMEDEPOT #4471 SAN JOSE" → "HOMEDEPOT SAN JOSE"; rules match on the start of this. */
export function merchantKey(merchant: string): string {
  return matchText(merchant).replace(/#/g, " ").replace(/\s+/g, " ").trim();
}

/** A tidy vendor name from a card statement name: "SQ *BLUE WAVE POOLS" → "Blue Wave Pools". */
export function suggestVendorName(merchant: string): string {
  const s = merchant.replace(/^(SQ|TST|SP|PAYPAL|PP|IN|DD|DOORDASH|UBER)\s*\*\s*/i, "").replace(/[#*]\s*\d+.*$/, "").replace(/\s{2,}.*/, "")
    .replace(/\b(\d{3,}|[A-Z]{2}\s*\d{5})\b.*$/i, "").replace(/[^A-Za-z0-9&' .-]/g, " ").replace(/\s+/g, " ").trim();
  const base = s || merchant.trim();
  return base.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\bLlc\b/g, "LLC").slice(0, 80);
}
const vendorKey = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]+/g, "");

export async function ensureVendor(tx: Tx, tenantId: string, name: string, by: string): Promise<string> {
  const clean = name.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!clean) throw new Error("Add the vendor's name.");
  const key = vendorKey(clean);
  await tx.query(`INSERT INTO vendor (tenant_id, name, name_key, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, name_key) DO NOTHING`, [tenantId, clean, key, by]);
  const v = (await tx.query(`SELECT id, merged_into FROM vendor WHERE tenant_id=$1 AND name_key=$2`, [tenantId, key])).rows[0];
  return v.merged_into ?? v.id; // a name merged into another vendor keeps pointing there
}

type Rule = { id: string; match_text: string; vendor_id: string | null; category: string | null; property_id: string | null; owner_billable: boolean | null; card_last4: string | null };
async function activeRules(tx: Tx, tenantId: string): Promise<Rule[]> {
  return (await tx.query(`SELECT id, match_text, vendor_id, category, property_id, owner_billable, card_last4 FROM expense_rule WHERE tenant_id=$1 AND retired_at IS NULL`, [tenantId])).rows;
}
/** The longest merchant rule whose text starts the merchant; a card's default home fills in a home if the rule has none. */
export function pickRule(rules: Rule[], merchant: string, cardLast4: string | null): { merchant: Rule | null; card: Rule | null } {
  const key = merchantKey(merchant);
  const m = rules.filter((r) => !r.card_last4 && (key === r.match_text || key.startsWith(r.match_text + " "))).sort((a, b) => b.match_text.length - a.match_text.length)[0] ?? null;
  const c = cardLast4 ? rules.find((r) => r.card_last4 === cardLast4) ?? null : null;
  return { merchant: m, card: c };
}

export interface NewExpense { spentOn: string; merchant: string; amountMinor: bigint; paidFrom: PaidFrom; cardLast4?: string | null; note?: string | null;
  source?: "MANUAL" | "CARD_FILE" | "RECEIPT_LINK" | "BILL" | "RAMP"; sourceRef?: string | null;
  /** Bills: the vendor's name and invoice number, and when it's due. TEAM: who paid. */
  vendorName?: string | null; billNo?: string | null; dueOn?: string | null; paidFor?: string | null }

/** Records a purchase and fills in what the rules know. Returns null if that card-file line was already added. */
export async function addExpense(tx: Tx, tenantId: string, e: NewExpense, by: string): Promise<{ id: string; ruled: boolean; duplicateOf: string | null } | null> {
  const merchant = e.merchant.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!merchant) throw new Error("Add where the money was spent.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.spentOn)) throw new Error("Add the date, like 2026-12-05.");
  if (!e.amountMinor) throw new Error("Add the amount.");
  if (e.cardLast4 && !/^\d{4}$/.test(e.cardLast4)) throw new Error("Card last 4 is four digits.");
  if (e.dueOn && !/^\d{4}-\d{2}-\d{2}$/.test(e.dueOn)) throw new Error("Add the due date, like 2026-12-20.");
  const paidFor = e.paidFor?.replace(/\s+/g, " ").trim().slice(0, 80) || null;
  if (e.paidFrom === "TEAM" && !paidFor) throw new Error("Say who paid, so they can be paid back.");
  const billNo = e.billNo?.trim().slice(0, 60) || null;
  const namedVendor = e.vendorName?.trim() ? await ensureVendor(tx, tenantId, e.vendorName, by) : null;
  if (billNo && namedVendor) {
    const same = (await tx.query(`SELECT id FROM expense WHERE tenant_id=$1 AND vendor_id=$2 AND bill_no=$3 AND voided_at IS NULL`, [tenantId, namedVendor, billNo])).rows[0];
    if (same) throw new Error(`Bill ${billNo} from this vendor is already in. Open it from Bills instead of adding it again.`);
  }
  const { merchant: rule, card } = pickRule(await activeRules(tx, tenantId), merchant, e.cardLast4 ?? null);
  const property = rule?.property_id ?? card?.property_id ?? null;
  const category = rule?.category ?? card?.category ?? null;
  const dup = (await tx.query(
    `SELECT id FROM expense WHERE tenant_id=$1 AND voided_at IS NULL AND amount_minor=$2 AND abs(spent_on - $3::date) <= 1 AND upper(merchant)=upper($4) LIMIT 1`,
    [tenantId, e.amountMinor.toString(), e.spentOn, merchant])).rows[0]?.id ?? null;
  const r = await tx.query(
    `INSERT INTO expense (tenant_id, source, source_ref, spent_on, merchant, amount_minor, paid_from, card_last4, vendor_id, category, allocation, note, rule_id, duplicate_of, created_by,
                          bill_no, due_on, paid_for)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING RETURNING id`,
    [tenantId, e.source ?? "MANUAL", e.sourceRef ?? null, e.spentOn, merchant, e.amountMinor.toString(), e.paidFrom, e.cardLast4 ?? null,
      namedVendor ?? rule?.vendor_id ?? null, category, property ? "PROPERTY" : category ? "BUSINESS" : null, e.note?.slice(0, 300) ?? null,
      rule?.id ?? card?.id ?? null, dup, by, billNo, e.dueOn || null, e.paidFrom === "TEAM" ? paidFor : null]);
  if (!r.rowCount) return null;
  const id = r.rows[0].id as string;
  if (property || category) {
    const billable = rule?.owner_billable ?? card?.owner_billable ?? (property ? CATEGORIES.find((c) => c.key === category)?.ownerBillable ?? false : false);
    await tx.query(`INSERT INTO expense_split (tenant_id, expense_id, line_no, property_id, amount_minor, owner_billable) VALUES ($1,$2,1,$3,$4,$5)`,
      [tenantId, id, property, e.amountMinor.toString(), !!(property && billable)]);
  }
  return { id, ruled: !!(rule || card), duplicateOf: dup };
}

export interface SplitIn { propertyId: string | null; amountMinor: bigint; ownerBillable: boolean; workOrderId?: string | null; note?: string | null }
export interface CodeIn { vendorName: string; category: string; splits: SplitIn[]; note?: string | null; paidFrom?: PaidFrom; remember?: boolean; paidFor?: string | null }

/** Says what an expense was and how it splits across homes. Optionally learns a rule for this merchant. */
export async function codeExpense(tx: Tx, tenantId: string, expenseId: string, c: CodeIn, by: string): Promise<{ ruleId: string | null; matchText: string }> {
  const e = (await tx.query(`SELECT merchant, amount_minor, approved_at, voided_at FROM expense WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, expenseId])).rows[0];
  if (!e) throw new Error("Expense not found.");
  if (e.approved_at || e.voided_at) throw new Error("This expense is already approved or voided. Void it and add it again to change it.");
  if (!CATEGORIES.some((x) => x.key === c.category)) throw new Error("Pick a category.");
  const splits = c.splits.filter((s) => s.amountMinor !== 0n);
  if (!splits.length) throw new Error("Add at least one line.");
  if (splits.length > 20) throw new Error("At most 20 lines.");
  const total = splits.reduce((a, s) => a + s.amountMinor, 0n);
  if (total !== BigInt(e.amount_minor)) throw new Error(`The lines add up to $${(Number(total) / 100).toFixed(2)} but the expense is $${(Number(e.amount_minor) / 100).toFixed(2)}.`);
  for (const s of splits) if (s.ownerBillable && !s.propertyId) throw new Error("A line billed to an owner needs a home.");
  for (const s of splits.filter((x) => x.propertyId && x.ownerBillable)) {
    const model = (await tx.query(
      `SELECT operating_model FROM management_agreement WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= current_date AND (valid_to IS NULL OR valid_to > current_date)`,
      [tenantId, s.propertyId])).rows[0]?.operating_model;
    if (model === "ARBITRAGE" || model === "EXCLUDED") throw new Error("One line bills an owner for a home Lumina leases (or a home outside the books). Untick \"bill the owner\" for it.");
  }
  const vendorId = await ensureVendor(tx, tenantId, c.vendorName, by);
  const withHome = splits.filter((s) => s.propertyId).length;
  const allocation: Allocation = withHome === 0 ? "BUSINESS" : withHome === splits.length ? "PROPERTY" : "MIXED";
  await tx.query(`DELETE FROM expense_split WHERE tenant_id=$1 AND expense_id=$2`, [tenantId, expenseId]);
  let n = 0;
  for (const s of splits) {
    await tx.query(`INSERT INTO expense_split (tenant_id, expense_id, line_no, property_id, amount_minor, owner_billable, work_order_id, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [tenantId, expenseId, ++n, s.propertyId, s.amountMinor.toString(), s.ownerBillable, s.workOrderId ?? null, s.note?.slice(0, 200) ?? null]);
  }
  const paidFor = c.paidFor?.replace(/\s+/g, " ").trim().slice(0, 80) || null;
  if (c.paidFrom === "TEAM" && !paidFor && !(await tx.query(`SELECT paid_for FROM expense WHERE tenant_id=$1 AND id=$2`, [tenantId, expenseId])).rows[0]?.paid_for)
    throw new Error("Say which teammate paid, so they can be paid back.");
  // Any change to the coding takes back a first approval: the second person must see what is actually being approved.
  await tx.query(`UPDATE expense SET vendor_id=$3, category=$4, allocation=$5, note=coalesce($6, note), paid_from=coalesce($7, paid_from),
                    paid_for=CASE WHEN coalesce($7, paid_from)='TEAM' THEN coalesce($8, paid_for) ELSE NULL END, first_approved_by=NULL, first_approved_at=NULL
                  WHERE tenant_id=$1 AND id=$2`,
    [tenantId, expenseId, vendorId, c.category, allocation, c.note?.slice(0, 300) || null, c.paidFrom ?? null, paidFor]);
  const key = merchantKey(e.merchant);
  let ruleId: string | null = null;
  if (c.remember && key) {
    const one = splits.length === 1 ? splits[0]! : null;
    await tx.query(`UPDATE expense_rule SET retired_at=now(), retired_by=$3 WHERE tenant_id=$1 AND match_text=$2 AND card_last4 IS NULL AND retired_at IS NULL`, [tenantId, key, by]);
    ruleId = (await tx.query(
      `INSERT INTO expense_rule (tenant_id, match_text, vendor_id, category, property_id, owner_billable, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [tenantId, key, vendorId, c.category, one?.propertyId ?? null, one ? one.ownerBillable : null, by])).rows[0].id;
    await tx.query(`UPDATE expense SET rule_id=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, expenseId, ruleId]);
  }
  return { ruleId, matchText: key };
}

/** A card's charges usually belong to one home (a cleaner's card, a home's own card). */
export async function setCardDefault(tx: Tx, tenantId: string, cardLast4: string, propertyId: string | null, by: string): Promise<void> {
  if (!/^\d{4}$/.test(cardLast4)) throw new Error("Card last 4 is four digits.");
  await tx.query(`UPDATE expense_rule SET retired_at=now(), retired_by=$3 WHERE tenant_id=$1 AND card_last4=$2 AND retired_at IS NULL`, [tenantId, cardLast4, by]);
  if (propertyId) await tx.query(`INSERT INTO expense_rule (tenant_id, match_text, card_last4, property_id, created_by) VALUES ($1,$2,$2,$3,$4)`, [tenantId, cardLast4, propertyId, by]);
}

export async function retireExpenseRule(tx: Tx, tenantId: string, ruleId: string, by: string) {
  await tx.query(`UPDATE expense_rule SET retired_at=now(), retired_by=$3 WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL`, [tenantId, ruleId, by]);
}

export interface ExpenseRuleInput { id?: string | null; merchantText: string; vendorName?: string | null; category?: string | null; propertyId?: string | null; ownerBillable?: boolean | null; name?: string | null }

/** Creates a card purchase rule from scratch, or saves an edit as a new version (the old one is kept, turned off). */
export async function saveExpenseRule(tx: Tx, tenantId: string, i: ExpenseRuleInput, by: string): Promise<{ id: string; waiting: number }> {
  const key = merchantKey(i.merchantText);
  if (key.length < 3) throw new Error("Type at least 3 letters of the merchant name, the way it shows on the card.");
  if (i.category && !CATEGORIES.some((c) => c.key === i.category)) throw new Error("Pick a category.");
  if (!i.category && !i.propertyId && !i.vendorName?.trim()) throw new Error("Say what the rule fills in: a vendor, a category or a home.");
  const vendorId = i.vendorName?.trim() ? await ensureVendor(tx, tenantId, i.vendorName, by) : null;
  if (i.id) {
    const old = (await tx.query(`SELECT id, card_last4 FROM expense_rule WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [tenantId, i.id])).rows[0];
    if (!old || old.card_last4) throw new Error("That rule wasn't found.");
  }
  // Only one rule per merchant text is on at a time: this one replaces any other.
  const others = (await tx.query(`SELECT id FROM expense_rule WHERE tenant_id=$1 AND card_last4 IS NULL AND retired_at IS NULL AND (match_text=$2 OR id=$3)`,
    [tenantId, key, i.id ?? null])).rows;
  for (const o of others) await tx.query(`UPDATE expense_rule SET retired_at=now(), retired_by=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, o.id, by]);
  const id = (await tx.query(
    `INSERT INTO expense_rule (tenant_id, match_text, vendor_id, category, property_id, owner_billable, created_by, replaces, name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [tenantId, key, vendorId, i.category || null, i.propertyId || null, i.propertyId ? !!i.ownerBillable : null, by, i.id ?? null, i.name?.trim().slice(0, 80) || null])).rows[0].id as string;
  await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, detail, by_name) VALUES ($1,'expense_rule',$2,$3,$4,$5)`,
    [tenantId, id, i.id ? "edited" : "created", JSON.stringify({ replaces: i.id ?? null }), by]);
  return { id, waiting: (await waitingFor(tx, tenantId, id)).length };
}

/** Purchases still waiting to be coded (no category, not approved) that a rule fits. */
async function waitingFor(tx: Tx, tenantId: string, ruleId: string) {
  const rule = (await tx.query(`SELECT id, match_text, vendor_id, category, property_id, owner_billable, card_last4 FROM expense_rule WHERE tenant_id=$1 AND id=$2`, [tenantId, ruleId])).rows[0] as Rule;
  const rows = (await tx.query(`SELECT id, merchant, amount_minor FROM expense WHERE tenant_id=$1 AND category IS NULL AND approved_at IS NULL AND voided_at IS NULL`, [tenantId])).rows;
  return rows.filter((e) => pickRule([rule], e.merchant, null).merchant);
}

/** Fills in waiting purchases from a rule (only ones nobody has coded yet). */
export async function applyExpenseRule(tx: Tx, tenantId: string, ruleId: string, by: string): Promise<number> {
  const rule = (await tx.query(`SELECT id, vendor_id, category, property_id, owner_billable FROM expense_rule WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL`, [tenantId, ruleId])).rows[0];
  if (!rule) throw new Error("That rule is off.");
  const hits = await waitingFor(tx, tenantId, ruleId);
  for (const e of hits) {
    await tx.query(`UPDATE expense SET vendor_id=coalesce($3, vendor_id), category=$4, allocation=$5, rule_id=$6 WHERE tenant_id=$1 AND id=$2`,
      [tenantId, e.id, rule.vendor_id, rule.category, rule.property_id ? "PROPERTY" : rule.category ? "BUSINESS" : null, rule.id]);
    if (rule.property_id) {
      await tx.query(`DELETE FROM expense_split WHERE tenant_id=$1 AND expense_id=$2`, [tenantId, e.id]);
      await tx.query(`INSERT INTO expense_split (tenant_id, expense_id, line_no, property_id, amount_minor, owner_billable) VALUES ($1,$2,1,$3,$4,$5)`,
        [tenantId, e.id, rule.property_id, e.amount_minor, !!rule.owner_billable]);
    }
  }
  if (hits.length) await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, detail, by_name) VALUES ($1,'expense_rule',$2,'applied',$3,$4)`,
    [tenantId, ruleId, JSON.stringify({ purchases: hits.length }), by]);
  return hits.length;
}

export async function deleteExpenseRule(tx: Tx, tenantId: string, ruleId: string, by: string) {
  await tx.query(`UPDATE expense_rule SET retired_at=coalesce(retired_at, now()), retired_by=coalesce(retired_by,$3), deleted_at=now(), deleted_by=$3 WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [tenantId, ruleId, by]);
  await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, by_name) VALUES ($1,'expense_rule',$2,'deleted',$3)`, [tenantId, ruleId, by]);
}

export async function listExpenseRules(tx: Tx, tenantId: string) {
  return (await tx.query(
    `SELECT r.id, r.name, r.match_text, r.card_last4, r.category, r.owner_billable, r.property_id, v.name AS vendor, p.display_name AS home, r.created_by, r.created_at,
            (SELECT count(*)::int FROM expense e WHERE e.tenant_id=r.tenant_id AND e.rule_id=r.id) AS uses
       FROM expense_rule r LEFT JOIN vendor v ON v.tenant_id=r.tenant_id AND v.id=r.vendor_id LEFT JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
      WHERE r.tenant_id=$1 AND r.retired_at IS NULL ORDER BY r.card_last4 NULLS FIRST, r.match_text`, [tenantId])).rows;
}

const MIMES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", heif: "image/heif", pdf: "application/pdf" };
export function receiptMime(fileName: string, declared: string): string | null {
  if (Object.values(MIMES).includes(declared)) return declared;
  return MIMES[fileName.split(".").pop()?.toLowerCase() ?? ""] ?? null;
}

/** Stores a receipt file and attaches it to the expense (replacing an earlier one; the old file is kept). */
export async function attachReceipt(tx: Tx, tenantId: string, expenseId: string, file: { name: string; mime: string; bytes: Buffer }, by: string): Promise<string> {
  const mime = receiptMime(file.name, file.mime);
  if (!mime) throw new Error("Receipts can be a photo (JPG, PNG, HEIC) or a PDF.");
  if (file.bytes.length > 4.4 * 1024 * 1024) throw new Error("That file is over 4 MB. Take the photo at a lower size (or a screenshot of it) and try again.");
  if (!file.bytes.length) throw new Error("That file is empty.");
  const e = (await tx.query(`SELECT voided_at FROM expense WHERE tenant_id=$1 AND id=$2`, [tenantId, expenseId])).rows[0];
  if (!e || e.voided_at) throw new Error("Expense not found.");
  const id = (await tx.query(
    `INSERT INTO receipt (tenant_id, file_name, mime, bytes, sha256, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [tenantId, file.name.slice(0, 120), mime, file.bytes, createHash("sha256").update(file.bytes).digest("hex"), by])).rows[0].id;
  await tx.query(`UPDATE expense SET receipt_id=$3, no_receipt_reason=NULL WHERE tenant_id=$1 AND id=$2`, [tenantId, expenseId, id]);
  return id;
}

export async function setNoReceiptReason(tx: Tx, tenantId: string, expenseId: string, reason: string) {
  const r = reason.replace(/\s+/g, " ").trim().slice(0, 200);
  if (r.length < 4) throw new Error("Say why there's no receipt (for example: lost, vendor didn't give one).");
  await tx.query(`UPDATE expense SET no_receipt_reason=$3 WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL`, [tenantId, expenseId, r]);
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** A link someone can open on their phone, without signing in, to add the receipt and the home. Works 14 days, until used. */
export async function makeReceiptLink(tx: Tx, tenantId: string, expenseId: string, now = new Date()): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  const r = await tx.query(`UPDATE expense SET receipt_token_hash=$3, receipt_token_expires_at=$4 WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL AND approved_at IS NULL`,
    [tenantId, expenseId, sha(token), new Date(now.getTime() + RECEIPT_LINK_DAYS * 86400_000)]);
  if (!r.rowCount) throw new Error("That expense is already approved or voided.");
  return token;
}
export async function expenseForReceiptToken(tx: Tx, tenantId: string, token: string, now = new Date()) {
  if (!/^[A-Za-z0-9_-]{20,60}$/.test(token)) return null;
  return (await tx.query(
    `SELECT e.id, e.merchant, e.amount_minor, e.spent_on::text AS spent_on, e.receipt_id IS NOT NULL AS has_receipt, s.property_id
       FROM expense e LEFT JOIN expense_split s ON s.tenant_id=e.tenant_id AND s.expense_id=e.id AND s.line_no=1
      WHERE e.tenant_id=$1 AND e.receipt_token_hash=$2 AND e.receipt_token_expires_at > $3 AND e.voided_at IS NULL AND e.approved_at IS NULL`,
    [tenantId, sha(token), now])).rows[0] ?? null;
}
/** What the person with the phone link sends back: the receipt, which home, and a note. Uses the link up. */
export async function submitReceiptLink(tx: Tx, tenantId: string, token: string, input: { file: { name: string; mime: string; bytes: Buffer } | null; propertyId: string | null; note: string | null; name: string }) {
  const e = await expenseForReceiptToken(tx, tenantId, token);
  if (!e) throw new Error("This link has expired or was already used.");
  const who = input.name.replace(/\s+/g, " ").trim().slice(0, 60) || "Phone link";
  if (input.file) await attachReceipt(tx, tenantId, e.id, input.file, who);
  if (input.propertyId) {
    const cur = (await tx.query(`SELECT count(*)::int AS n FROM expense_split WHERE tenant_id=$1 AND expense_id=$2`, [tenantId, e.id])).rows[0].n;
    if (cur <= 1) {
      await tx.query(`DELETE FROM expense_split WHERE tenant_id=$1 AND expense_id=$2`, [tenantId, e.id]);
      await tx.query(`INSERT INTO expense_split (tenant_id, expense_id, line_no, property_id, amount_minor, owner_billable) VALUES ($1,$2,1,$3,$4,false)`,
        [tenantId, e.id, input.propertyId, e.amount_minor]);
      await tx.query(`UPDATE expense SET allocation='PROPERTY' WHERE tenant_id=$1 AND id=$2`, [tenantId, e.id]);
    }
  }
  const note = input.note?.replace(/\s+/g, " ").trim().slice(0, 200);
  await tx.query(`UPDATE expense SET receipt_token_hash=NULL, receipt_token_expires_at=NULL, note=CASE WHEN $3::text IS NULL THEN note ELSE concat_ws(' · ', note, $3::text) END
    WHERE tenant_id=$1 AND id=$2`, [tenantId, e.id, note ? `${who}: ${note}` : null]);
}

export function statusOf(e: { voided_at: unknown; approved_at: unknown; first_approved_at?: unknown; category: string | null; split_total: string | bigint | null; amount_minor: string | bigint; has_receipt: boolean; no_receipt_reason: string | null }): ExpenseStatus {
  if (e.voided_at) return "VOID";
  if (e.approved_at) return "APPROVED";
  if (e.first_approved_at) return "NEEDS_2ND";
  if (!e.category || e.split_total == null || BigInt(e.split_total) !== BigInt(e.amount_minor)) return "NEEDS_CODING";
  const amt = BigInt(e.amount_minor);
  if ((amt < 0n ? -amt : amt) > RECEIPT_REQUIRED_OVER && !e.has_receipt && !e.no_receipt_reason) return "NEEDS_RECEIPT";
  return "READY";
}

export const EXPENSE_COLS = `e.id, e.source, e.spent_on::text AS spent_on, e.merchant, e.amount_minor, e.paid_from, e.card_last4, e.category, e.allocation, e.note, e.ramp_link,
  e.receipt_id, e.receipt_id IS NOT NULL AS has_receipt, e.no_receipt_reason, e.duplicate_of, e.rule_id, e.created_by, e.created_at, e.approved_by, e.approved_at,
  e.voided_by, e.voided_at, v.name AS vendor, e.bill_no, e.due_on::text AS due_on, e.paid_for, e.first_approved_by, e.first_approved_at,
  e.settled_on::text AS settled_on, e.settled_ref, e.settled_by,
  (SELECT sum(s.amount_minor) FROM expense_split s WHERE s.tenant_id=e.tenant_id AND s.expense_id=e.id) AS split_total,
  (SELECT string_agg(DISTINCT p.display_name, ', ') FROM expense_split s JOIN property p ON p.tenant_id=s.tenant_id AND p.id=s.property_id WHERE s.tenant_id=e.tenant_id AND s.expense_id=e.id) AS homes,
  (SELECT coalesce(sum(s.amount_minor) FILTER (WHERE s.owner_billable), 0) FROM expense_split s WHERE s.tenant_id=e.tenant_id AND s.expense_id=e.id) AS billable_minor`;

export async function listExpenses(tx: Tx, tenantId: string, opts: { from?: string; to?: string } = {}) {
  const rows = (await tx.query(
    `SELECT ${EXPENSE_COLS} FROM expense e LEFT JOIN vendor v ON v.tenant_id=e.tenant_id AND v.id=e.vendor_id
      WHERE e.tenant_id=$1 AND ($2::date IS NULL OR e.spent_on >= $2) AND ($3::date IS NULL OR e.spent_on < $3)
      ORDER BY e.spent_on DESC, e.created_at DESC LIMIT 1000`, [tenantId, opts.from ?? null, opts.to ?? null])).rows;
  return rows.map((r) => ({ ...r, status: statusOf(r) }));
}

export async function getExpense(tx: Tx, tenantId: string, id: string) {
  const e = (await tx.query(`SELECT ${EXPENSE_COLS} FROM expense e LEFT JOIN vendor v ON v.tenant_id=e.tenant_id AND v.id=e.vendor_id WHERE e.tenant_id=$1 AND e.id=$2`, [tenantId, id])).rows[0];
  if (!e) return null;
  const splits = (await tx.query(
    `SELECT s.line_no, s.property_id, p.display_name AS home, s.amount_minor, s.owner_billable, s.work_order_id, w.number AS wo_number, s.note,
            c.id AS charge_id, c.markup_minor, c.voided_at AS charge_voided
       FROM expense_split s LEFT JOIN property p ON p.tenant_id=s.tenant_id AND p.id=s.property_id
       LEFT JOIN work_order w ON w.tenant_id=s.tenant_id AND w.id=s.work_order_id
       LEFT JOIN owner_charge c ON c.tenant_id=s.tenant_id AND c.source_type='EXPENSE_SPLIT' AND c.source_id=s.expense_id AND c.source_line=s.line_no AND c.voided_at IS NULL
      WHERE s.tenant_id=$1 AND s.expense_id=$2 ORDER BY s.line_no`, [tenantId, id])).rows;
  return { ...e, status: statusOf(e), splits };
}

/**
 * Approves a fully coded expense: posts it to the operating book, and bills each owner-billable line that isn't part
 * of a work order (work orders bill their materials when the work order is posted).
 */
export async function approveExpense(tx: Tx, tenantId: string, legalEntityId: string, id: string, by: string): Promise<{ charges: number; waiting?: boolean }> {
  const e = await getExpense(tx, tenantId, id);
  if (!e) throw new Error("Expense not found.");
  if (e.status === "APPROVED") return { charges: 0 };
  if (e.status === "NEEDS_2ND") {
    if (e.first_approved_by === by) throw new Error("A different person has to give the second approval.");
  } else if (e.status === "READY" && (await needsTwoPeople(tx, tenantId, BigInt(e.amount_minor)))) {
    await tx.query(`UPDATE expense SET first_approved_by=$3, first_approved_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, by]);
    return { charges: 0, waiting: true };
  }
  if (e.status === "VOID") throw new Error("This expense was voided.");
  if (e.status === "NEEDS_CODING") throw new Error("Pick a category and make the lines add up first.");
  if (e.status === "NEEDS_RECEIPT") throw new Error("Add the receipt, or say why there isn't one, first.");
  await tx.query(`UPDATE expense SET approved_by=$3, approved_at=now(), receipt_token_hash=NULL WHERE tenant_id=$1 AND id=$2`, [tenantId, id, by]);
  await postExpense(tx, tenantId, legalEntityId, id);
  let charges = 0;
  for (const s of e.splits) if (s.owner_billable && !s.work_order_id) { if (await chargeFromSplit(tx, tenantId, legalEntityId, id, s.line_no, by)) charges++; }
  return { charges };
}

/** Voids an expense and every owner charge it made (their postings are reversed). */
export async function voidExpense(tx: Tx, tenantId: string, legalEntityId: string, id: string, reason: string, by: string) {
  const { voidCharge } = await import("./charges.js");
  const paid = (await tx.query(`SELECT settled_on FROM expense WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0]?.settled_on;
  if (paid) throw new Error("This was already marked paid. Undo the payment first, then void it.");
  const r = await tx.query(`UPDATE expense SET voided_at=now(), voided_by=$3, receipt_token_hash=NULL, first_approved_by=NULL, first_approved_at=NULL WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL RETURNING id`, [tenantId, id, by]);
  if (!r.rowCount) return;
  const ch = (await tx.query(`SELECT id FROM owner_charge WHERE tenant_id=$1 AND source_type='EXPENSE_SPLIT' AND source_id=$2 AND voided_at IS NULL`, [tenantId, id])).rows;
  for (const c of ch) await voidCharge(tx, tenantId, legalEntityId, c.id, reason || "Expense voided", by);
  await postExpense(tx, tenantId, legalEntityId, id);
}

/**
 * Card statement files (Ramp, Amex, Chase, Capital One, most banks): one purchase per row. Payments to the card are
 * skipped. Purchases come out positive whichever sign the file uses; refunds negative.
 */
export function parseCardFile(text: string): { rows: Array<{ date: string; merchant: string; amountMinor: bigint; cardLast4: string | null; ref: string }>; skipped: number } {
  const all = parseCsv(text.replace(/^﻿/, "")).filter((r) => r.some((c) => c.trim()));
  if (all.length < 2) throw new Error("That file has no rows.");
  const head = all[0]!.map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => head.findIndex((h) => names.some((n) => h === n || h.includes(n)));
  const iDate = col("transaction date", "trans. date", "date");
  const iMerch = col("merchant name", "merchant", "description", "payee", "name");
  const iAmt = col("amount (usd)", "amount");
  const iDebit = col("debit"), iCredit = col("credit");
  const iCard = col("card last 4", "last 4", "card number", "card", "account");
  const iType = col("type", "category");
  const iId = col("transaction id", "id", "reference");
  if (iDate < 0 || iMerch < 0 || (iAmt < 0 && iDebit < 0)) throw new Error("Couldn't find the date, merchant and amount columns. Export the card's transactions as CSV and try again.");
  const toMinor = (s: string | undefined) => { const n = plainNumber((s ?? "").replace(/[$()]/g, (m) => (m === "(" ? "-" : ""))); return n ? parseDecimalToMinor(n, "USD").amountMinor : 0n; };
  const parsed = all.slice(1).map((r, i) => {
    let amt = iAmt >= 0 ? toMinor(r[iAmt]) : toMinor(r[iDebit]) - toMinor(r[iCredit]);
    if (iAmt < 0) amt = -amt; // debit/credit files: debit = purchase; normalise to "purchases negative" before the sign check below
    const d = r[iDate]?.trim() ?? "";
    const date = /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : usDate(d.split(" ")[0]);
    return { i, date, merchant: (r[iMerch] ?? "").trim(), amt, card: iCard >= 0 ? ((r[iCard] ?? "").match(/(\d{4})\D*$/)?.[1] ?? null) : null,
      type: iType >= 0 ? (r[iType] ?? "").toLowerCase() : "", id: iId >= 0 ? (r[iId] ?? "").trim() : "" };
  });
  const isPayment = (p: (typeof parsed)[number]) => /\bpayment\b|autopay|thank you/.test(`${p.type} ${p.merchant.toLowerCase()}`);
  const usable = parsed.filter((p) => p.date && p.merchant && p.amt && !isPayment(p));
  // Most rows in a card file are purchases: if most are negative, the file shows purchases as negative.
  const negatives = usable.filter((p) => p.amt < 0n).length;
  const flip = negatives > usable.length / 2;
  let skipped = parsed.length - usable.length;
  const rows: Array<{ date: string; merchant: string; amountMinor: bigint; cardLast4: string | null; ref: string }> = [];
  const seen = new Map<string, number>();
  for (const p of usable) {
    const amount = flip ? -p.amt : p.amt;
    const base = `${p.date}|${p.merchant.toUpperCase()}|${amount}|${p.card ?? ""}`;
    const nth = (seen.get(base) ?? 0) + 1; seen.set(base, nth); // two identical purchases the same day are both kept
    const ref = p.id || createHash("sha256").update(`${base}|${nth}`).digest("hex").slice(0, 24);
    rows.push({ date: p.date!, merchant: p.merchant.slice(0, 120), amountMinor: amount, cardLast4: p.card, ref });
  }
  return { rows, skipped };
}

export async function importCardFile(tx: Tx, tenantId: string, text: string, paidFrom: PaidFrom, by: string, booksStart: string | null) {
  const { rows, skipped } = parseCardFile(text);
  let added = 0, already = 0, ruled = 0, before = 0, dups = 0;
  for (const r of rows) {
    if (booksStart && r.date < booksStart) { before++; continue; }
    const got = await addExpense(tx, tenantId, { spentOn: r.date, merchant: r.merchant, amountMinor: r.amountMinor, paidFrom, cardLast4: r.cardLast4, source: "CARD_FILE", sourceRef: r.ref }, by);
    if (!got) { already++; continue; }
    added++; if (got.ruled) ruled++; if (got.duplicateOf) dups++;
  }
  return { added, already, ruled, before, skipped, dups };
}
