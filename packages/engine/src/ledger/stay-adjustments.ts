/**
 * Refunds, chargebacks and kept cancellation fees on stays paid outside Airbnb (Stripe, Vrbo, direct). Airbnb's own come
 * as lines of its payouts and are handled there.
 *
 * The bank line only says that money left trust (Dr T2900 · Cr T1010, "guest refund or chargeback"). The record here says
 * which stay it was and who bears it, and clears suspense (Cr T2900):
 *   REFUND, or a CHARGEBACK that was LOST
 *       SHARED   everyone gives back in proportion to the stay's split, commission and tax included (matrix A-9)
 *       OWNER    Dr T2100 by ownership share
 *       LUMINA   Dr T2300 · Cr O1300 · Dr O6300 refunds (O6900 for a chargeback)
 *   CHARGEBACK, OPEN   Lumina covers it while it is disputed: Dr T2300 · Cr O1300 · Dr O1350 (matrix A-12)
 *   CHARGEBACK, WON    nothing: the money comes back as another bank line
 *   CANCELLATION_FEE   what was kept of a cancelled booking, credited the same three ways (matrix A-8)
 * An owner is never taken below zero (ledger/owner-guard.ts). Each record is its own stream; voiding it posts the reverse.
 */
import type { Tx } from "../db/pool.js";
import { allocate, formatMinor } from "../money/money.js";
import { openException } from "../identity/registry.js";
import { stayMoney, type StayMoney } from "../reports/owner-money.js";
import { postDesiredState, type LineSpec, type PostResult } from "./posting.js";
import { entitlement, sharesAt, sharesBetween, type Shares } from "./stay-cash.js";
import { protectOwners } from "./owner-guard.js";
import { shareLines } from "./trust-month.js";

export type AdjustmentKind = "REFUND" | "CHARGEBACK" | "CANCELLATION_FEE";
export type BorneBy = "SHARED" | "OWNER" | "LUMINA";
export const ADJUSTMENT_RULE = "stay-adjustment@1";
const T = (account: string, amountMinor: bigint, dims: Partial<LineSpec> = {}): LineSpec => ({ book: "TRUST", account, amountMinor, ...dims });
const O = (account: string, amountMinor: bigint, dims: Partial<LineSpec> = {}): LineSpec => ({ book: "OPERATING", account, amountMinor, ...dims });
const day = /^\d{4}-\d{2}-\d{2}$/;

async function log(tx: Tx, tenantId: string, id: string, action: string, by: string, detail?: unknown) {
  await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, detail, by_name) VALUES ($1,'stay_adjustment',$2,$3,$4,$5)`,
    [tenantId, id, action, detail == null ? null : JSON.stringify(detail), by]);
}

async function oneStay(tx: Tx, tenantId: string, reservationId: string): Promise<StayMoney | null> {
  return (await stayMoney(tx, tenantId, "2000-01-01", "2100-01-01", { reservationIds: [reservationId], includeCanceled: true }))[0] ?? null;
}

const takesBack = (a: { kind: string; state: string }) => a.kind === "REFUND" || (a.kind === "CHARGEBACK" && a.state !== "WON");

export interface NewAdjustment { reservationId: string; kind: AdjustmentKind; amountMinor: bigint; borneBy: BorneBy; on: string; note: string }

/** Records a refund, an opened chargeback or a kept cancellation fee. Records only; no money moves. */
export async function addStayAdjustment(tx: Tx, tenantId: string, a: NewAdjustment, by: string): Promise<string> {
  if (!by.trim()) throw new Error("Add your name.");
  if (!["REFUND", "CHARGEBACK", "CANCELLATION_FEE"].includes(a.kind)) throw new Error("Pick refund, chargeback or kept cancellation fee.");
  if (!["SHARED", "OWNER", "LUMINA"].includes(a.borneBy)) throw new Error("Pick who it belongs to.");
  if (a.amountMinor <= 0n) throw new Error("Enter the amount, like 125.00.");
  if (!day.test(a.on)) throw new Error("Add the date, like 2026-12-20.");
  const note = a.note.replace(/\s+/g, " ").trim().slice(0, 300);
  if (note.length < 3) throw new Error("Say why, so the owner's statement can explain it.");
  await tx.query("SELECT id FROM reservation WHERE tenant_id=$1 AND id=$2", [tenantId, a.reservationId]);
  const s = await oneStay(tx, tenantId, a.reservationId);
  if (!s) throw new Error("That stay wasn't found, or it isn't confirmed or cancelled.");
  if (/^airbnb/i.test(s.channel)) throw new Error("Airbnb refunds arrive in Airbnb's own file. Decide them on the Refunds page's held lines instead.");
  if (s.model !== "CUSTODIAL") throw new Error("Only homes whose money Lumina holds in trust use this.");
  if (s.ownerCollected) throw new Error("The guest paid the owner directly, so there's no trust money to give back.");
  if (!s.owners.length) throw new Error("This home has no owner on file.");
  const total = s.issue ? 0n : entitlement(s).total;
  if (a.borneBy === "SHARED" && total <= 0n) throw new Error("This stay's split can't be worked out, so pick the owner or Lumina.");
  if (a.kind === "CANCELLATION_FEE" && !s.canceled) throw new Error("This stay isn't cancelled in Guesty.");
  if (a.kind === "REFUND" && s.canceled) throw new Error("This stay is cancelled, so nothing is credited for it. Record only what was kept, as a cancellation fee.");
  if (a.kind !== "CANCELLATION_FEE" && total > 0n) {
    const before = (await tx.query("SELECT kind, state, amount_minor FROM stay_adjustment WHERE tenant_id=$1 AND reservation_id=$2 AND voided_at IS NULL", [tenantId, a.reservationId])).rows
      .filter(takesBack).reduce((x, r) => x + BigInt(r.amount_minor), 0n);
    if (before + a.amountMinor > total) throw new Error(`That's more than is left of this stay ($${formatMinor(total - before)}).`);
  }
  const id = (await tx.query(
    `INSERT INTO stay_adjustment (tenant_id, reservation_id, kind, state, amount_minor, borne_by, on_date, guesty_payout_minor, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [tenantId, a.reservationId, a.kind, a.kind === "CHARGEBACK" ? "OPEN" : "FINAL", a.amountMinor.toString(), a.borneBy, a.on, (s.payout + s.deposit).toString(), note, by])).rows[0].id as string;
  await log(tx, tenantId, id, "recorded", by, { kind: a.kind, amount: a.amountMinor.toString(), borneBy: a.borneBy, on: a.on, note });
  return id;
}

/** Closes a chargeback: won (the money came back) or lost (then who bears it). */
export async function settleChargeback(tx: Tx, tenantId: string, id: string, outcome: "WON" | "LOST", borneBy: BorneBy, on: string, by: string) {
  if (!by.trim()) throw new Error("Add your name.");
  if (!day.test(on)) throw new Error("Add the date, like 2026-12-20.");
  if (outcome !== "WON" && outcome !== "LOST") throw new Error("Pick won or lost.");
  const a = (await tx.query("SELECT reservation_id, state, borne_by, on_date::text AS d FROM stay_adjustment WHERE tenant_id=$1 AND id=$2 AND kind='CHARGEBACK' AND voided_at IS NULL FOR UPDATE", [tenantId, id])).rows[0];
  if (!a) throw new Error("That chargeback wasn't found.");
  if (a.state !== "OPEN") throw new Error("That chargeback is already closed.");
  if (on < a.d) throw new Error("It can't be closed before it was opened.");
  if (!["SHARED", "OWNER", "LUMINA"].includes(borneBy)) throw new Error("Pick who bears it.");
  await tx.query("UPDATE stay_adjustment SET state=$3, borne_by=$4, settled_on=$5 WHERE tenant_id=$1 AND id=$2", [tenantId, id, outcome, borneBy, on]);
  await log(tx, tenantId, id, outcome === "WON" ? "won" : "lost", by, { from: { state: a.state, borneBy: a.borne_by }, borneBy, on });
}

/** Takes a record back. The books post the reverse on the next run; the record stays. */
export async function voidStayAdjustment(tx: Tx, tenantId: string, id: string, reason: string, by: string) {
  if (!by.trim()) throw new Error("Add your name.");
  if (!reason.trim()) throw new Error("Say why it's being taken back.");
  const r = await tx.query("UPDATE stay_adjustment SET voided_at=now(), voided_by=$3 WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL", [tenantId, id, by]);
  if (!r.rowCount) throw new Error("That record wasn't found.");
  await log(tx, tenantId, id, "taken back", by, { reason: reason.trim().slice(0, 200) });
}

const negate = (x: Shares): Shares => ({ owners: x.owners.map((v) => -v), taxes: -x.taxes, deposit: -x.deposit, lumina: -x.lumina, excess: -x.excess });

export async function postStayAdjustments(tx: Tx, tenantId: string, legalEntityId: string, o: {
  start: string; today: string; credited: Set<string>;
  raise: (e: Parameters<typeof openException>[2]) => Promise<void>; count: (r: PostResult["status"]) => void;
}): Promise<number> {
  const rows = (await tx.query(
    `SELECT a.*, a.on_date::text AS d, a.settled_on::text AS closed, r.confirmation_code AS code FROM stay_adjustment a JOIN reservation r ON r.tenant_id=a.tenant_id AND r.id=a.reservation_id
      WHERE a.tenant_id=$1 AND a.on_date <= $2 ORDER BY a.on_date, a.created_at, a.id`, [tenantId, o.today])).rows;
  const back = new Map<string, bigint>(); // shared money already given back, per stay
  for (const a of rows) {
    const amt = BigInt(a.amount_minor);
    const streamKey = `stay-adjustment:${a.id}`;
    const s = await oneStay(tx, tenantId, a.reservation_id);
    let lines: LineSpec[] = [];
    const check = async (title: string) => o.raise({ kind: "stay_adjustment_check", severity: "HIGH", subjectType: "stay_adjustment", subjectId: a.id, propertyId: s?.propertyId ?? null,
      dedupeKey: `stay-adjustment:${a.id}:check`, amountAtRiskMinor: amt, title });
    if (!a.voided_at && a.d >= o.start) {
      const dims = { propertyId: s?.propertyId ?? null, reservationId: a.reservation_id as string };
      const lumina = (x: bigint, account: string) => [T("T2300", x, dims), O("O1300", -x), O(account, x, { propertyId: dims.propertyId })];
      const what = `${s?.home ?? "A stay"} ${a.code ?? ""}`.trim();
      if (a.kind === "CHARGEBACK" && a.state === "OPEN") lines = [T("T2900", -amt, dims), ...lumina(amt, "O1350")];
      else if (a.kind === "CHARGEBACK" && a.state === "WON") lines = [];
      else {
        const gives = a.kind === "CANCELLATION_FEE";
        // Owners can only give back what the stay credited them: on this run, or in the starting balances.
        const counted = !!s && (o.credited.has(a.reservation_id) || s.checkIn < o.start);
        const total = s && !s.issue && s.owners.length ? entitlement(s).total : 0n;
        if (a.borne_by === "LUMINA") {
          lines = gives ? [T("T2900", amt, dims), T("T2300", -amt, dims), O("O1300", amt), O("O4000", -amt, { propertyId: dims.propertyId })]
            : [T("T2900", -amt, dims), ...lumina(amt, a.kind === "REFUND" ? "O6300" : "O6900")];
        } else if (!s || !s.owners.length || (a.borne_by === "SHARED" && total <= 0n) || (gives ? !s.canceled : !counted)) {
          await check(`The ${gives ? "cancellation fee" : "refund"} of $${formatMinor(amt)} recorded for ${what} no longer fits the booking (${s?.canceled ? "it's now cancelled" : s?.issue ?? "it isn't credited in the books"}). It isn't posted until you check it.`);
        } else if (a.borne_by === "OWNER") {
          const sign = gives ? -1n : 1n;
          lines = [T("T2900", -sign * amt, dims), ...allocate(amt, s.owners.map((x) => ({ key: x.partyId, weight: BigInt(x.shareBps) })))
            .filter((p) => p.amountMinor !== 0n).map((p) => T("T2100", sign * p.amountMinor, { partyId: p.key, ...dims }))];
        } else {
          const e = entitlement(s), before = back.get(a.reservation_id) ?? 0n;
          const x = gives ? sharesAt(e, amt) : negate(sharesBetween(sharesAt(e, e.total - before - amt), sharesAt(e, e.total - before)));
          if (!gives) back.set(a.reservation_id, before + amt);
          lines = [T("T2900", gives ? amt : -amt, dims), ...shareLines(s, x)];
        }
        if (s && !s.canceled && a.guesty_payout_minor != null && BigInt(a.guesty_payout_minor) !== s.payout + s.deposit) {
          await check(`Guesty's total for ${what} changed after a $${formatMinor(amt)} refund was recorded here (from $${formatMinor(BigInt(a.guesty_payout_minor))} to $${formatMinor(s.payout + s.deposit)}). Make sure the refund isn't counted twice; take the record back if Guesty already includes it.`);
        }
      }
    }
    const posted = (await tx.query("SELECT 1 FROM journal_entry WHERE tenant_id=$1 AND stream_key=$2 LIMIT 1", [tenantId, streamKey])).rowCount;
    if (!lines.length && !posted) continue;
    const on = a.closed && a.closed <= o.today ? a.closed : a.d;
    const natural = on < o.start ? o.start : on;
    lines = await protectOwners(tx, tenantId, lines, { streamKey, asOf: natural, ignoreRecovery: true });
    const r = await postDesiredState(tx, tenantId, {
      legalEntityId, type: `A-9 Stay${a.kind === "CHARGEBACK" ? "Chargeback" : a.kind === "REFUND" ? "Refund" : "CancellationFee"}`, naturalDate: natural,
      subjectType: "reservation", subjectId: a.reservation_id, inputs: { adjustment: a.id, kind: a.kind, state: a.state, borneBy: a.borne_by, amount: amt, voided: !!a.voided_at, by: a.created_by },
      originatingSource: "refunds", actor: { kind: "RULE", id: ADJUSTMENT_RULE }, postingRule: ADJUSTMENT_RULE,
      memo: `${a.kind === "CHARGEBACK" ? `Chargeback (${String(a.state).toLowerCase()})` : a.kind === "REFUND" ? "Guest refund" : "Cancellation fee kept"}: ${a.note}`.slice(0, 200), streamKey,
    }, lines);
    o.count(r.status);
  }
  return rows.length;
}
