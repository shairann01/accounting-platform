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
import { stayMoney, type StayMoney } from "./owner-money.js";
import { allocate, applyBps } from "../money/money.js";
import { postDesiredState, postedStreamLines, type LineSpec } from "../ledger/posting.js";
import { ADVANCE, ownerAvailable } from "../ledger/owner-guard.js";
import { openException } from "../identity/registry.js";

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
  await postStatementCommission(tx, tenantId, legalEntityId, i.propertyId, i.monthKey);
  return { id, posted: !!chargeId };
}

export async function removeStatementLine(tx: Tx, tenantId: string, legalEntityId: string, lineId: string, by: string) {
  const l = (await tx.query(`SELECT l.id, l.statement_id, l.charge_id, l.label, s.status, s.property_id, to_char(s.month,'YYYY-MM') AS mk FROM statement_line l JOIN owner_statement s ON s.tenant_id=l.tenant_id AND s.id=l.statement_id
     WHERE l.tenant_id=$1 AND l.id=$2 AND l.voided_at IS NULL`, [tenantId, lineId])).rows[0];
  if (!l) throw new Error("That line wasn't found.");
  if (l.status === "FINAL") throw new Error("This statement is final. Reopen it to change it.");
  if (l.charge_id) await voidCharge(tx, tenantId, legalEntityId, l.charge_id, "Removed from the owner statement", by);
  await tx.query(`UPDATE statement_line SET voided_at=now(), voided_by=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, lineId, by]);
  await log(tx, tenantId, l.statement_id, "removed a line", by, { label: l.label });
  await postStatementCommission(tx, tenantId, legalEntityId, l.property_id, l.mk);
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

/** Stays that count on a month's statement: those that check in during the month (same rule as the PDFs). */
export async function staysForStatement(tx: Tx, tenantId: string, propertyId: string, monthKey: string): Promise<StayMoney[]> {
  const first = monthStart(monthKey), end = nextMonth(first);
  const after = nextMonth(end);
  return (await stayMoney(tx, tenantId, first, nextMonth(after), { propertyId })).filter((x) => x.checkIn >= first && x.checkIn < end);
}

export interface CommissionAdjustment { reductionMinor: bigint; rateBps: number; sections: string[]; chargesMinor: bigint; baseMinor: bigint; commissionMinor: bigint }

/**
 * Where a home's terms take owner-paid statement lines off the commission base (224 2nd St: "20% of net rental revenue
 * less maintenance and supplies"), the commission comes down by the difference, worked out once on the month's total so
 * it matches the statement: stays' commission − rate × (stays' base − those lines), never below zero commission.
 */
export function commissionAdjustment(stays: StayMoney[], lines: Array<{ section: string; amount_minor: string | bigint }>): CommissionAdjustment | null {
  const using = stays.filter((s) => !s.issue && s.lessChargeSections.length && s.rateBps != null);
  if (!using.length) return null;
  const rateBps = using[using.length - 1]!.rateBps!;
  const sections = using[using.length - 1]!.lessChargeSections;
  const chargesMinor = lines.filter((l) => sections.includes(l.section)).reduce((a, l) => a + BigInt(l.amount_minor), 0n);
  if (!chargesMinor) return null;
  const baseMinor = using.reduce((a, s) => a + s.commissionBase, 0n);
  const commissionMinor = using.reduce((a, s) => a + s.commission, 0n);
  const after = baseMinor - chargesMinor > 0n ? applyBps(baseMinor - chargesMinor, rateBps) : 0n;
  const reductionMinor = commissionMinor - after > 0n ? commissionMinor - after : 0n;
  return { reductionMinor, rateBps, sections, chargesMinor, baseMinor, commissionMinor };
}

export const STATEMENT_COMMISSION_RULE = "statement-commission@1";

/**
 * Lowering an earlier reduction takes money back from owners who may have been paid since. What they no longer have is
 * covered by Lumina as an advance (ledger/owner-guard.ts), not by other owners.
 */
async function keepOwnersWhole(tx: Tx, tenantId: string, streamKey: string, desired: LineSpec[]): Promise<LineSpec[]> {
  const net = new Map<string, LineSpec>();
  for (const l of await postedStreamLines(tx, tenantId, streamKey)) {
    if (l.account !== "T2100") continue;
    const now = desired.filter((d) => d.account === "T2100" && d.partyId === l.partyId).reduce((a, d) => a + d.amountMinor, 0n);
    const back = now - l.amountMinor; // positive: taken back from this owner
    if (back > 0n) net.set(l.partyId!, { ...l, amountMinor: back });
  }
  const out = [...desired];
  for (const l of net.values()) {
    const has = await ownerAvailable(tx, tenantId, l.partyId!, { streamKey: "" });
    const gap = l.amountMinor - has;
    if (gap <= 0n) continue;
    out.push({ book: "TRUST", account: "T2100", amountMinor: -gap, partyId: l.partyId, propertyId: l.propertyId, component: "commission" }, { book: "TRUST", account: "T2300", amountMinor: gap },
      { book: "OPERATING", account: "O1300", amountMinor: -gap }, { book: "OPERATING", account: "O1500", amountMinor: gap, partyId: l.partyId, component: ADVANCE });
  }
  return out;
}

/**
 * Books the commission reduction for a month the books cover, at a home whose money Lumina holds: the owners are owed
 * more (T2100) and Lumina's share comes down (T2300 / O1300, O4000). Re-running posts only the change.
 */
export async function postStatementCommission(tx: Tx, tenantId: string, legalEntityId: string, propertyId: string, monthKey: string) {
  const first = monthStart(monthKey), end = nextMonth(first);
  const start = await booksStart(tx, tenantId, legalEntityId);
  if (!start || end <= start) return { status: "before the books start" };
  const on = first < start ? start : first;
  if ((await homeModel(tx, tenantId, propertyId, on)) !== "CUSTODIAL") return { status: "not a home whose money Lumina holds" };
  const { lines: stLines } = await getStatement(tx, tenantId, propertyId, monthKey);
  const adj = commissionAdjustment(await staysForStatement(tx, tenantId, propertyId, monthKey), stLines);
  const amount = adj?.reductionMinor ?? 0n;
  const desired: LineSpec[] = [];
  if (amount) {
    const owners = (await tx.query(`SELECT owner_party_id, share_bps FROM ownership WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3) ORDER BY owner_party_id`,
      [tenantId, propertyId, on])).rows;
    if (!owners.length) throw new Error("This home has no owner on file.");
    for (const p of allocate(amount, owners.map((o: any) => ({ key: String(o.owner_party_id), weight: BigInt(o.share_bps) })))) {
      desired.push({ book: "TRUST", account: "T2100", amountMinor: -p.amountMinor, partyId: p.key, propertyId, component: "commission" });
    }
    desired.push({ book: "TRUST", account: "T2300", amountMinor: amount },
      { book: "OPERATING", account: "O1300", amountMinor: -amount },
      { book: "OPERATING", account: "O4000", amountMinor: amount, propertyId });
  }
  const streamKey = `statement-commission:${propertyId}:${monthKey}`;
  return postDesiredState(tx, tenantId, {
    legalEntityId, type: "S-1 StatementCommissionAdjusted", naturalDate: on, subjectType: "property", subjectId: propertyId,
    inputs: { month: monthKey, adjustment: adj ? { ...adj, reductionMinor: adj.reductionMinor.toString(), chargesMinor: adj.chargesMinor.toString(), baseMinor: adj.baseMinor.toString(), commissionMinor: adj.commissionMinor.toString() } : null },
    originatingSource: "statements", actor: { kind: "RULE", id: STATEMENT_COMMISSION_RULE }, postingRule: STATEMENT_COMMISSION_RULE,
    memo: `Commission less owner-paid lines, ${monthKey}`, streamKey,
  }, await keepOwnersWhole(tx, tenantId, streamKey, desired));
}

/** Re-books every statement's commission adjustment from the books start on (stays can change after a line is added). */
export async function postAllStatementCommissions(tx: Tx, tenantId: string, legalEntityId: string) {
  const start = await booksStart(tx, tenantId, legalEntityId);
  if (!start) return { skipped: "books not started" };
  const rows = (await tx.query(`SELECT DISTINCT s.property_id, to_char(s.month,'YYYY-MM') AS mk FROM owner_statement s
     WHERE s.tenant_id=$1 AND s.month >= date_trunc('month', $2::date)`, [tenantId, start])).rows;
  let changed = 0, failed = 0;
  for (const r of rows) {
    // One home's problem must not stop the others.
    await tx.query("SAVEPOINT one_statement");
    try {
      if ((await postStatementCommission(tx, tenantId, legalEntityId, r.property_id, r.mk) as any).status !== "no_change") changed++;
      await tx.query("RELEASE SAVEPOINT one_statement");
    } catch (e) {
      if (/^(40001|40P01)$/.test(String((e as any)?.code))) throw e; // a conflict: the whole run is tried again
      await tx.query("ROLLBACK TO SAVEPOINT one_statement");
      failed++;
      await openException(tx, tenantId, { kind: "statement_commission_failed", severity: "HIGH", subjectType: "property", subjectId: r.property_id, propertyId: r.property_id,
        dedupeKey: `statement-commission:${r.property_id}:${r.mk}`, title: `The ${r.mk} commission adjustment couldn't be posted: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  return { statements: rows.length, changed, failed };
}

/** Records who the guest paid for a stay (OWNER = paid the owner directly, LUMINA = came to Lumina), logged on the month's statement. */
export async function setStayCollection(tx: Tx, tenantId: string, reservationId: string, collectedBy: "OWNER" | "LUMINA", by: string, note?: string | null) {
  if (collectedBy !== "OWNER" && collectedBy !== "LUMINA") throw new Error("Pick who the guest paid.");
  const r = (await tx.query(`SELECT id, property_id, channel, confirmation_code, check_in::text AS ci FROM reservation WHERE tenant_id=$1 AND id=$2`, [tenantId, reservationId])).rows[0];
  if (!r) throw new Error("That stay wasn't found.");
  if (/^airbnb/i.test(r.channel)) throw new Error("Airbnb stays are always paid to Lumina.");
  await tx.query(`INSERT INTO stay_collection (tenant_id, reservation_id, collected_by, note, set_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, reservation_id) DO UPDATE SET collected_by=EXCLUDED.collected_by, note=EXCLUDED.note, set_by=EXCLUDED.set_by, set_at=now()`,
    [tenantId, reservationId, collectedBy, note?.trim().slice(0, 300) || null, by]);
  const mk = String(r.ci).slice(0, 7);
  await tx.query(`INSERT INTO owner_statement (tenant_id, property_id, month, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [tenantId, r.property_id, `${mk}-01`, by]);
  const sid = (await tx.query(`SELECT id FROM owner_statement WHERE tenant_id=$1 AND property_id=$2 AND month=$3`, [tenantId, r.property_id, `${mk}-01`])).rows[0].id;
  await log(tx, tenantId, sid, collectedBy === "OWNER" ? "marked a stay as paid to the owner directly" : "marked a stay as paid to Lumina", by,
    { stay: r.confirmation_code ?? r.id, checkIn: r.ci, note: note ?? null });
}
