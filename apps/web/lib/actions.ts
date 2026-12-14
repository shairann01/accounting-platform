"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant } from "./db";
import { whoDid } from "./me";
import { payoutRun, month } from "./ledger";
import { parseDecimalToMinor } from "@lumina/engine/money/money";

/** Record-keeping only: none of these actions sends, moves or holds money at a bank. */

const uuid = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!/^[0-9a-f-]{36}$/i.test(s)) throw new Error("bad id"); return s; };
const name = (v: FormDataEntryValue | null) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
const dollars = (v: FormDataEntryValue | null): bigint => {
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  return s ? parseDecimalToMinor(s, "USD").amountMinor : 0n;
};
const back = (path: string, msg: string): never => redirect(`${path}${path.includes("?") ? "&" : "?"}msg=${encodeURIComponent(msg)}`);

export async function decideDepositAction(fd: FormData) {
  const rid = uuid(fd.get("reservation"));
  const outcome = String(fd.get("outcome"));
  const who = await whoDid(fd);
  if (!who) back("/deposits", "err:Add your name so we know who decided.");
  if (!["REFUNDED", "KEPT", "PARTLY_KEPT"].includes(outcome)) back("/deposits", "err:Pick refunded, kept or partly kept.");
  let kept = 0n;
  try { kept = outcome === "PARTLY_KEPT" ? dollars(fd.get("kept")) : 0n; } catch { back("/deposits", "err:Enter the kept amount in dollars, like 250.00."); }
  if (outcome === "PARTLY_KEPT" && kept <= 0n) back("/deposits", "err:Enter how much was kept for damage.");
  const note = String(fd.get("note") ?? "").slice(0, 300) || null;
  await inTenant(async (tx, t) => {
    const amt = (await tx.query(
      `SELECT (v.components->'components'->>'security_deposit')::bigint AS a FROM reservation r JOIN reservation_version v ON v.tenant_id=r.tenant_id AND v.reservation_id=r.id AND v.version=r.current_version
        WHERE r.tenant_id=$1 AND r.id=$2`, [t, rid])).rows[0]?.a;
    if (amt == null) throw new Error("No deposit on this booking");
    const keptFinal = outcome === "KEPT" ? BigInt(amt) : kept;
    if (keptFinal > BigInt(amt)) throw new Error("Kept more than the deposit");
    await tx.query(
      `INSERT INTO deposit_decision (tenant_id, reservation_id, outcome, kept_minor, note, decided_by) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant_id, reservation_id) DO NOTHING`, [t, rid, outcome, keptFinal.toString(), note, who]);
  });
  revalidatePath("/deposits");
  back("/deposits", "ok:Saved. Refunds still go out through Guesty or Airbnb; this records what happened.");
}

export async function setReserveAction(fd: FormData) {
  const pid = uuid(fd.get("property"));
  const who = (await whoDid(fd)) || "Lumina";
  let target: bigint;
  try { target = dollars(fd.get("target")); } catch { back("/payouts#reserves", "err:Enter the reserve in dollars, like 500."); }
  if (target! < 0n || target! > 5_000_000n) back("/payouts#reserves", "err:Reserves are between $0 and $50,000.");
  await inTenant(async (tx, t) => {
    await tx.query("INSERT INTO owner_reserve (tenant_id, property_id, valid_from, target_minor, set_by) VALUES ($1,$2,current_date,$3,$4)", [t, pid, target!.toString(), who]);
  });
  revalidatePath("/payouts");
  back("/payouts#reserves", "ok:Reserve saved.");
}

export async function recordBankChangeAction(fd: FormData) {
  const pid = uuid(fd.get("party"));
  const path = `/owners/${pid}`;
  const bank = String(fd.get("bank") ?? "").trim().slice(0, 60);
  const last4 = String(fd.get("last4") ?? "").trim();
  const who = await whoDid(fd);
  if (!bank || !/^[0-9]{4}$/.test(last4) || !who) back(path, "err:Add the bank's name, the last 4 digits and your name.");
  await inTenant(async (tx, t) => {
    await tx.query("INSERT INTO owner_bank_change (tenant_id, party_id, bank_name, last4, recorded_by) VALUES ($1,$2,$3,$4,$5)", [t, pid, bank, last4, who]);
  });
  revalidatePath("/", "layout");
  back(path, "ok:Recorded. This owner's payouts are on hold until someone confirms the change by phone.");
}

export async function verifyBankChangeAction(fd: FormData) {
  const pid = uuid(fd.get("party"));
  const id = uuid(fd.get("change"));
  const path = `/owners/${pid}`;
  const who = await whoDid(fd);
  if (!who) back(path, "err:Add your name.");
  if (fd.get("called") !== "yes") back(path, "err:Tick the box to confirm you called the owner on the number you already had.");
  await inTenant(async (tx, t) => {
    const r = await tx.query(
      `UPDATE owner_bank_change SET verified_at=now(), verified_by=$4, verified_how='Phone call to the number on file'
        WHERE tenant_id=$1 AND id=$2 AND party_id=$3 AND verified_at IS NULL AND recorded_by <> $4`, [t, id, pid, who]);
    if (!r.rowCount) back(path, "err:The person who confirms has to be different from the person who recorded the change.");
  });
  revalidatePath("/", "layout");
  back(path, "ok:Confirmed. The hold is lifted.");
}

export async function approveRunAction(fd: FormData) {
  const m = month(String(fd.get("month") ?? ""));
  const path = `/payouts?m=${m.key}`;
  const who = await whoDid(fd);
  if (!who) back(path, "err:Add your name to approve.");
  const run = await payoutRun(m.key);
  if (!run) back(path, "err:Nothing to approve yet.");
  if (String(run!.total) !== String(fd.get("total"))) back(path, "err:The run changed since you opened it. Check the new total and approve again.");
  if (run!.approvals.some((a: any) => a.approver.toLowerCase() === who.toLowerCase())) back(path, "err:You already approved this run. A second, different person has to approve it.");
  await inTenant(async (tx, t) => {
    await tx.query("INSERT INTO payout_run_approval (tenant_id, month, total_minor, approver) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [t, m.key, run!.total.toString(), who]);
  });
  revalidatePath("/payouts");
  back(path, "ok:Approval recorded. Nothing is sent until Ramp is connected and the books start.");
}

/** Says what a trust bank line was; by default also learns a rule for lines like it. Re-posts the trust book. */
export async function sortLineAction(fd: FormData) {
  const { sortBankLine } = await import("@lumina/engine/bank/rules");
  const { postTrustFromBank } = await import("@lumina/engine/ledger/trust-month");
  const bank = uuid(fd.get("bank"));
  const treatment = String(fd.get("treatment") ?? "");
  const who = (await whoDid(fd)) || "Lumina";
  const party = String(fd.get("party") ?? "") || null;
  const property = String(fd.get("property") ?? "") || null;
  const remember = fd.get("remember") === "on";
  if (!treatment) back("/books#sort", "err:Pick what this line was.");
  let msg = "";
  try {
    msg = await inTenant(async (tx, t) => {
      const r = await sortBankLine(tx, t, { bankTransactionId: bank, treatment: treatment as any, partyId: party && uuid(party), propertyId: property && uuid(property), remember, by: who });
      const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id;
      await postTrustFromBank(tx, t, le);
      return r.ruleId
        ? `ok:Saved, and learned a rule: lines like "${r.matchText}" will be sorted the same way${r.alsoApplies ? ` (${r.alsoApplies} more already match)` : ""}.`
        : "ok:Saved for this line only.";
    });
  } catch (e: any) { msg = `err:${String(e?.message ?? "That couldn't be saved.").slice(0, 120)}`; }
  revalidatePath("/", "layout");
  back("/books#sort", msg);
}

/** Stops a learned rule; lines it sorted go back to "needs sorting", except lines a person sorted themselves. */
export async function retireRuleAction(fd: FormData) {
  const { retireRule } = await import("@lumina/engine/bank/rules");
  const { postTrustFromBank } = await import("@lumina/engine/ledger/trust-month");
  const id = uuid(fd.get("rule"));
  const who = (await whoDid(fd)) || "Lumina";
  await inTenant(async (tx, t) => {
    await retireRule(tx, t, id, who);
    const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id;
    await postTrustFromBank(tx, t, le);
  });
  revalidatePath("/", "layout");
  back("/reconcile#rules", "ok:Rule turned off. Lines it sorted (other than ones you sorted yourself) are back on the Ledger page.");
}
