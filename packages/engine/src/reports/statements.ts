/**
 * Owner statements as editable drafts.
 *
 * The numbers start from the bookings (stayMoney) and the owner charges already billed. While a statement is a draft,
 * people can add lines in the sections owners see (property care & supplies, cleaning, guest upsells, credits,
 * charges, amounts held back) and a note. Every line carries who added it, and removing one keeps it (voided).
 * A line that bills the owner, in a month the books cover, at a home whose money Lumina holds, becomes a real owner
 * charge, so the statement and the books agree. Lines that give the owner money, and anything in a month before the
 * books start, stay on the statement only and are marked that way. Marking a statement final locks it; reopening
 * needs a reason and is recorded.
 */
import type { Tx } from "../db/pool.js";
import { addManualCharge, voidCharge, booksStart } from "../expenses/charges.js";

export type Section = "CARE" | "CLEANING" | "UPSELL" | "CREDIT" | "CHARGE" | "HELD";
export const SECTIONS: Record<Section, { label: string; owner: "pays" | "gets" }> = {
  CARE: { label: "Property care & supplies", owner: "pays" },
  CLEANING: { label: "Cleaning", owner: "pays" },
  CHARGE: { label: "Other charge to the owner", owner: "pays" },
  HELD: { label: "Held back (pending)", owner: "pays" },
  UPSELL: { label: "Guest upsell (to the owner)", owner: "gets" },
  CREDIT: { label: "Credit to the owner", owner: "gets" },
};
const BILLS_OWNER: Section[] = ["CARE", "CLEANING", "CHARGE"];

const monthStart = (key: string) => {
  if (!/^\d{4}-\d{2}$/.test(key)) throw new Error("Pick a month.");
  return `${key}-01`;
};
const nextMonth = (first: string) => { const d = new Date(`${first}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 10); };

async function log(tx: Tx, tenantId: string, id: string, action: string, by: string, detail?: unknown) {
  await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, detail, by_name) VALUES ($1,'owner_statement',$2,$3,$4,$5)`,
    [tenantId, id, action, detail == null ? null : JSON.stringify(detail), by]);
}

export async function getStatement(tx: Tx, tenantId: string, propertyId: string, monthKey: string) {
  const first = monthStart(monthKey);
  const s = (await tx.query(`SELECT *, month::text AS m FROM owner_statement WHERE tenant_id=$1 AND property_id=$2 AND month=$3`, [tenantId, propertyId, first])).rows[0] ?? null;
  const lines = s ? (await tx.query(
    `SELECT l.id, l.section, l.label, l.amount_minor, l.line_on::text AS line_on, l.charge_id, l.created_by, l.created_at
       FROM statement_line l WHERE l.tenant_id=$1 AND l.statement_id=$2 AND l.voided_at IS NULL ORDER BY l.created_at`, [tenantId, s.id])).rows : [];
  const history = s ? (await tx.query(`SELECT action, detail, by_name, at FROM change_log WHERE tenant_id=$1 AND subject_type='owner_statement' AND subject_id=$2 ORDER BY at DESC LIMIT 30`,
    [tenantId, s.id])).rows : [];
  return { statement: s, lines, history };
}

async function ensure(tx: Tx, tenantId: string, propertyId: string, monthKey: string, by: string) {
  const first = monthStart(monthKey);
  await tx.query(`INSERT INTO owner_statement (tenant_id, property_id, month, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [tenantId, propertyId, first, by]);
  const s = (await tx.query(`SELECT id, status FROM owner_statement WHERE tenant_id=$1 AND property_id=$2 AND month=$3 FOR UPDATE`, [tenantId, propertyId, first])).rows[0];
  if (s.status === "FINAL") throw new Error("This statement is final. Reopen it to change it.");
  return s.id as string;
}

async function homeModel(tx: Tx, tenantId: string, propertyId: string, on: string) {
  return (await tx.query(`SELECT operating_model FROM management_agreement WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)`,
    [tenantId, propertyId, on])).rows[0]?.operating_model ?? null;
}

export interface LineIn { propertyId: string; monthKey: string; section: Section; label: string; amountMinor: bigint; on?: string | null }

export async function addStatementLine(tx: Tx, tenantId: string, legalEntityId: string, i: LineIn, by: string): Promise<{ id: string; posted: boolean }> {
  if (!SECTIONS[i.section]) throw new Error("Pick what kind of line it is.");
  const label = i.label.replace(/\s+/g, " ").trim().slice(0, 160);
  if (!label) throw new Error("Say what the line is for.");
  if (i.amountMinor <= 0n) throw new Error("Enter the amount, like 125.00.");
  const first = monthStart(i.monthKey), end = nextMonth(first);
  const on = i.on && i.on >= first && i.on < end ? i.on : null;
  const sid = await ensure(tx, tenantId, i.propertyId, i.monthKey, by);
  const start = await booksStart(tx, tenantId, legalEntityId);
  let chargeId: string | null = null;
  if (BILLS_OWNER.includes(i.section) && start && end > start && (await homeModel(tx, tenantId, i.propertyId, on ?? (first < start ? start : first))) === "CUSTODIAL") {
    const d = on ?? (first < start ? start : first);
    chargeId = await addManualCharge(tx, tenantId, legalEntityId, { propertyId: i.propertyId, description: `${SECTIONS[i.section].label}: ${label}`, amountMinor: i.amountMinor, on: d < start ? start : d }, by);
  }
  const id = (await tx.query(
    `INSERT INTO statement_line (tenant_id, statement_id, section, label, amount_minor, line_on, charge_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [tenantId, sid, i.section, label, i.amountMinor.toString(), on, chargeId, by])).rows[0].id as string;
  await log(tx, tenantId, sid, "added a line", by, { section: i.section, label, amount: i.amountMinor.toString(), charged: !!chargeId });
  return { id, posted: !!chargeId };
}

export async function removeStatementLine(tx: Tx, tenantId: string, legalEntityId: string, lineId: string, by: string) {
  const l = (await tx.query(`SELECT l.id, l.statement_id, l.charge_id, l.label, s.status FROM statement_line l JOIN owner_statement s ON s.tenant_id=l.tenant_id AND s.id=l.statement_id
     WHERE l.tenant_id=$1 AND l.id=$2 AND l.voided_at IS NULL`, [tenantId, lineId])).rows[0];
  if (!l) throw new Error("That line wasn't found.");
  if (l.status === "FINAL") throw new Error("This statement is final. Reopen it to change it.");
  if (l.charge_id) await voidCharge(tx, tenantId, legalEntityId, l.charge_id, "Removed from the owner statement", by);
  await tx.query(`UPDATE statement_line SET voided_at=now(), voided_by=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, lineId, by]);
  await log(tx, tenantId, l.statement_id, "removed a line", by, { label: l.label });
}

export async function setStatementNote(tx: Tx, tenantId: string, propertyId: string, monthKey: string, note: string, by: string) {
  const sid = await ensure(tx, tenantId, propertyId, monthKey, by);
  await tx.query(`UPDATE owner_statement SET note=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, sid, note.trim().slice(0, 1500) || null]);
  await log(tx, tenantId, sid, "changed the note", by);
}

export async function finalizeStatement(tx: Tx, tenantId: string, propertyId: string, monthKey: string, totalMinor: bigint, by: string) {
  const sid = await ensure(tx, tenantId, propertyId, monthKey, by);
  await tx.query(`UPDATE owner_statement SET status='FINAL', finalized_by=$3, finalized_at=now(), final_total_minor=$4 WHERE tenant_id=$1 AND id=$2`, [tenantId, sid, by, totalMinor.toString()]);
  await log(tx, tenantId, sid, "marked final", by, { total: totalMinor.toString() });
}

export async function reopenStatement(tx: Tx, tenantId: string, propertyId: string, monthKey: string, reason: string, by: string) {
  const why = reason.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!why) throw new Error("Say why it's being reopened.");
  const s = (await tx.query(`SELECT id, status FROM owner_statement WHERE tenant_id=$1 AND property_id=$2 AND month=$3`, [tenantId, propertyId, monthStart(monthKey)])).rows[0];
  if (!s || s.status !== "FINAL") return;
  await tx.query(`UPDATE owner_statement SET status='DRAFT', reopened_by=$3, reopened_at=now(), reopen_reason=$4 WHERE tenant_id=$1 AND id=$2`, [tenantId, s.id, by, why]);
  await log(tx, tenantId, s.id, "reopened", by, { reason: why });
}

export async function statementSettings(tx: Tx, tenantId: string) {
  return (await tx.query(`SELECT footer, tagline FROM statement_setting WHERE tenant_id=$1`, [tenantId])).rows[0] ?? { footer: null, tagline: null };
}
export async function saveStatementSettings(tx: Tx, tenantId: string, s: { footer: string; tagline: string }, by: string) {
  await tx.query(`INSERT INTO statement_setting (tenant_id, footer, tagline, updated_by) VALUES ($1,$2,$3,$4)
    ON CONFLICT (tenant_id) DO UPDATE SET footer=EXCLUDED.footer, tagline=EXCLUDED.tagline, updated_by=EXCLUDED.updated_by, updated_at=now()`,
    [tenantId, s.footer.trim().slice(0, 300) || null, s.tagline.trim().slice(0, 120) || null, by]);
}
