"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant } from "./db";
import { whoDid } from "./me";
import { parseDecimalToMinor } from "@lumina/engine/money/money";
import { postTrustFromBank } from "@lumina/engine/ledger/trust-month";
import { addStayAdjustment, settleChargeback, voidStayAdjustment, type AdjustmentKind, type BorneBy } from "@lumina/engine/ledger/stay-adjustments";
import { decidePayoutLine, undoPayoutLineDecision, type GoesTo } from "@lumina/engine/airbnb/decisions";
import { addArrangement, endArrangement } from "@lumina/engine/identity/arrangements";

/** Refunds, chargebacks, held Airbnb money and co-owner arrangements. Records and books only: nothing here moves money. */

const id = (v: unknown) => { const s = String(v ?? ""); if (!/^[0-9a-f-]{36}$/i.test(s)) throw new Error("Something on the page was out of date. Refresh and try again."); return s; };
const text = (v: FormDataEntryValue | null) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
const amount = (v: FormDataEntryValue | null) => {
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error("Enter the amount in dollars, like 125.00.");
  return parseDecimalToMinor(s, "USD").amountMinor;
};

/** Saves the record and posts it in one step, so a refusal leaves nothing behind. */
async function run(path: string, fd: FormData, ok: string, work: (tx: any, t: string, by: string) => Promise<unknown>): Promise<never> {
  let msg = `ok:${ok}`;
  try {
    const by = await whoDid(fd);
    if (!by) throw new Error("Add your name so we know who recorded this.");
    await inTenant(async (tx, t) => {
      await work(tx, t, by);
      const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id;
      await postTrustFromBank(tx, t, le);
    });
    revalidatePath("/", "layout");
  } catch (e: any) { msg = `err:${String(e?.message ?? e).replace(/^Error: /, "").slice(0, 220)}`; }
  return redirect(`${path}?msg=${encodeURIComponent(msg)}`);
}

export async function addAdjustmentAction(fd: FormData) {
  await run("/refunds", fd, "Recorded, and the books are updated. The money itself is still sent from Guesty, Stripe or Vrbo.", (tx, t, by) => addStayAdjustment(tx, t, {
    reservationId: id(fd.get("stay")), kind: String(fd.get("kind")) as AdjustmentKind, amountMinor: amount(fd.get("amount")), borneBy: String(fd.get("borne")) as BorneBy,
    on: String(fd.get("on") ?? ""), note: text(fd.get("note")) }, by));
}
export async function settleChargebackAction(fd: FormData) {
  await run("/refunds", fd, "Chargeback closed.", (tx, t, by) =>
    settleChargeback(tx, t, id(fd.get("record")), String(fd.get("outcome")) as "WON" | "LOST", String(fd.get("borne") || "SHARED") as BorneBy, String(fd.get("on") ?? ""), by));
}
export async function voidAdjustmentAction(fd: FormData) {
  await run("/refunds", fd, "Taken back. The books are reversed and the record is kept.", (tx, t, by) => voidStayAdjustment(tx, t, id(fd.get("record")), text(fd.get("reason")), by));
}
export async function decideLineAction(fd: FormData) {
  await run("/refunds", fd, "Saved, and the books are updated.", (tx, t, by) =>
    decidePayoutLine(tx, t, { payoutId: id(fd.get("payout")), lineNo: Number(fd.get("line")), goesTo: String(fd.get("goes")) as GoesTo, note: text(fd.get("note")) }, by));
}
export async function undoLineAction(fd: FormData) {
  await run("/refunds", fd, "Answer taken back.", (tx, t, by) => undoPayoutLineDecision(tx, t, id(fd.get("payout")), Number(fd.get("line")), by));
}
export async function addArrangementAction(fd: FormData) {
  const party = /^[0-9a-f-]{36}$/i.test(String(fd.get("party"))) ? String(fd.get("party")) : "";
  await run(party ? `/owners/${party}` : "/owners", fd, "Recorded.", (tx, t, by) => {
    const [propertyId, other] = String(fd.get("pair") ?? "").split(":");
    return addArrangement(tx, t, { propertyId: id(propertyId), payeePartyId: id(party), onBehalfOfPartyId: id(other), validFrom: String(fd.get("from") ?? ""), evidence: text(fd.get("evidence")) }, by);
  });
}
export async function endArrangementAction(fd: FormData) {
  const party = /^[0-9a-f-]{36}$/i.test(String(fd.get("party"))) ? String(fd.get("party")) : "";
  await run(party ? `/owners/${party}` : "/owners", fd, "Ended. Later payments use only the paid owner's own balance.", (tx, t, by) => endArrangement(tx, t, id(fd.get("arrangement")), String(fd.get("on") ?? ""), by));
}
