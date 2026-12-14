"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant } from "./db";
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
  const who = name(fd.get("by"));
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
  const who = name(fd.get("by")) || "Lumina";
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
  const who = name(fd.get("by"));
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
  const who = name(fd.get("by"));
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
  const who = name(fd.get("by"));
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
