/**
 * A person's answer for an Airbnb payout item the books couldn't place: split it like the stay, give it to (or take it
 * from) the owner, or Lumina. The answer is tied to the item as it was; if a newer Airbnb file changes the item, the
 * answer no longer applies and the question comes back. Posts nothing itself (ledger/trust-month.ts does).
 */
import type { Tx } from "../db/pool.js";

export type GoesTo = "SHARED" | "OWNER" | "LUMINA";
export const GOES_TO: Record<GoesTo, string> = { SHARED: "Split it like the stay", OWNER: "The owner", LUMINA: "Lumina" };

async function log(tx: Tx, tenantId: string, id: string, action: string, by: string, detail: unknown) {
  await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, detail, by_name) VALUES ($1,'ota_payout',$2,$3,$4,$5)`, [tenantId, id, action, JSON.stringify(detail), by]);
}

export async function decidePayoutLine(tx: Tx, tenantId: string, d: { payoutId: string; lineNo: number; goesTo: GoesTo; note?: string }, by: string) {
  if (!by.trim()) throw new Error("Add your name.");
  if (!GOES_TO[d.goesTo]) throw new Error("Pick who it belongs to.");
  const l = (await tx.query(
    `SELECT l.kind, l.confirmation_code, l.amount_minor, l.reservation_id, l.property_id, l.operating_model FROM ota_payout_line l WHERE l.tenant_id=$1 AND l.payout_id=$2 AND l.line_no=$3`,
    [tenantId, d.payoutId, d.lineNo])).rows[0];
  if (!l) throw new Error("That Airbnb item wasn't found.");
  if (d.goesTo === "SHARED" && !l.reservation_id) throw new Error("This item isn't tied to a booking, so it can't be split like one. Pick the owner or Lumina.");
  if (d.goesTo === "OWNER" && (!l.property_id || l.operating_model !== "CUSTODIAL")) throw new Error("This item isn't tied to a home whose money Lumina holds.");
  await tx.query(
    `INSERT INTO payout_line_decision (tenant_id, payout_id, line_no, line_kind, confirmation_code, amount_minor, goes_to, note, decided_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (tenant_id, payout_id, line_no) DO UPDATE SET line_kind=EXCLUDED.line_kind, confirmation_code=EXCLUDED.confirmation_code, amount_minor=EXCLUDED.amount_minor,
       goes_to=EXCLUDED.goes_to, note=EXCLUDED.note, decided_by=EXCLUDED.decided_by, decided_at=now()`,
    [tenantId, d.payoutId, d.lineNo, l.kind, l.confirmation_code, l.amount_minor, d.goesTo, d.note?.trim().slice(0, 300) || null, by]);
  await log(tx, tenantId, d.payoutId, "decided an item", by, { line: d.lineNo, kind: l.kind, amount: String(l.amount_minor), goesTo: d.goesTo, note: d.note ?? null });
}

export async function undoPayoutLineDecision(tx: Tx, tenantId: string, payoutId: string, lineNo: number, by: string) {
  if (!by.trim()) throw new Error("Add your name.");
  const r = await tx.query("DELETE FROM payout_line_decision WHERE tenant_id=$1 AND payout_id=$2 AND line_no=$3 RETURNING goes_to", [tenantId, payoutId, lineNo]);
  if (!r.rowCount) throw new Error("There was no decision to take back.");
  await log(tx, tenantId, payoutId, "took back a decision", by, { line: lineNo, was: r.rows[0].goes_to });
}
