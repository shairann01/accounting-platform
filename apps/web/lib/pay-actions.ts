"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant, tenantPool } from "./db";
import { me } from "./me";
import { payoutRun } from "./ledger";
import { parseDecimalToMinor } from "@lumina/engine/money/money";
import { rampConfigFromEnv } from "@lumina/engine/ramp/client";
import { RampPayClient, approvePayment, cancelPayment, linkPayee, markNotSent, preparePayment, savePayFrom, type PayeeKind } from "@lumina/engine/ramp/pay";
import { prepareOwnerPayouts, preparePayables, refreshSentPayments, sendPayment } from "@lumina/engine/ramp/pay-flow";

/** Payments through Ramp. Approving and sending need a personal sign-in: the shared sign-in can only look. */
const uuid = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!/^[0-9a-f-]{36}$/i.test(s)) throw new Error("Something on the page was out of date. Refresh and try again."); return s; };
const text = (v: FormDataEntryValue | null, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const go = (msg: string, extra = ""): never => redirect(`/pay?msg=${encodeURIComponent(msg)}${extra}`);
const err = (e: any) => `err:${String(e?.message ?? e).replace(/^Error: /, "").slice(0, 220)}`;
async function person(): Promise<string> {
  const m = await me();
  if (!m) throw new Error("Please sign in again.");
  if (m.kind !== "user") throw new Error("Payments need your own sign-in (Team page), so the approval carries your name.");
  return m.name;
}
const client = () => { const c = rampConfigFromEnv(); if (!c) throw new Error("Ramp keys are not set."); return new RampPayClient(c); };
const le = async (tx: any, t: string) => (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id as string;
const done = () => revalidatePath("/", "layout");

export async function prepareOwnersAction(fd: FormData) {
  let msg: string;
  try {
    const by = await person();
    const run = await payoutRun(text(fd.get("month"), 7));
    if (!run) throw new Error("Nothing to pay yet.");
    if (run.approvals.length < run.approvalsNeeded) throw new Error(`Approve the ${run.m.label} payout run on Payouts first (${run.approvals.length} of ${run.approvalsNeeded} approvals).`);
    const ready = run.runs.filter((r: any) => !r.issues.length && !r.hold && (r.send ?? 0n) > 0n);
    const n = await inTenant((tx, t) => prepareOwnerPayouts(tx, t, run.m.key, ready.map((r: any) => ({ partyId: r.partyId, name: r.name, sendMinor: r.send })), by));
    msg = `ok:${n} owner payment${n === 1 ? "" : "s"} prepared for ${run.m.label}. Each one still needs its own approval.`;
  } catch (e) { msg = err(e); }
  done(); go(msg);
}

export async function preparePayablesAction() {
  let msg: string;
  try {
    const by = await person();
    const r = await inTenant((tx, t) => preparePayables(tx, t, new Date().toISOString().slice(0, 10), by));
    msg = `ok:Prepared ${r.bills} bill${r.bills === 1 ? "" : "s"}, ${r.team} reimbursement${r.team === 1 ? "" : "s"} and ${r.cleaners} cleaner payment${r.cleaners === 1 ? "" : "s"}.${r.skipped ? ` ${r.skipped} bill${r.skipped === 1 ? " has" : "s have"} no vendor and were left out.` : ""}`;
  } catch (e) { msg = err(e); }
  done(); go(msg);
}

export async function testPaymentAction(fd: FormData) {
  let msg: string;
  try {
    const by = await person();
    const [kind, key, ...name] = String(fd.get("payee") ?? "").split("|");
    if (!kind || !key) throw new Error("Pick who gets the test payment.");
    const s = String(fd.get("amount") ?? "").replace(/[$,\s]/g, "");
    if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error("Enter an amount like 1.00.");
    const amt = parseDecimalToMinor(s, "USD").amountMinor;
    await inTenant((tx, t) => preparePayment(tx, t, { kind: kind === "PARTY" ? "OWNER_PAYOUT" : "BILL", sourceRef: `test-${Date.now()}`, payeeKind: kind as PayeeKind, payeeKey: key,
      payeeName: name.join("|") || "Test payee", amountMinor: amt, memo: "Lumina test payment", isTest: true }, by));
    msg = "ok:Test payment prepared. Approve it, check the preview, then send it.";
  } catch (e) { msg = err(e); }
  done(); go(msg);
}

export async function approveAction(fd: FormData) {
  let msg: string; const id = uuid(fd.get("id"));
  try {
    const by = await person();
    const r = await inTenant((tx, t) => approvePayment(tx, t, id, by));
    msg = r.waitingForSecond ? "ok:Approved. It's over the two-person amount, so a second, different person has to approve it too." : "ok:Approved.";
  } catch (e) { msg = err(e); }
  done(); go(msg, `&open=${id}`);
}

export async function cancelAction(fd: FormData) {
  let msg: string; const id = uuid(fd.get("id"));
  try { const by = await person(); await inTenant((tx, t) => cancelPayment(tx, t, id, text(fd.get("reason")), by)); msg = "ok:Cancelled. Nothing was sent."; }
  catch (e) { msg = err(e); }
  done(); go(msg);
}

export async function sendAction(fd: FormData) {
  let msg: string; const id = uuid(fd.get("id"));
  try {
    const by = await person();
    if (String(fd.get("confirm") ?? "") !== "yes") throw new Error("Tick the box to confirm you checked who, how much and from which account.");
    const { db, tenantId } = await tenantPool();
    const r = await sendPayment(db, tenantId, id, by, client());
    msg = r.error ? `err:${r.error}` : "ok:Sent to Ramp. Ramp pays it by ACH; the app checks each morning and marks it paid when Ramp does.";
  } catch (e) { msg = err(e); }
  done(); go(msg, `&open=${id}`);
}

export async function notSentAction(fd: FormData) {
  let msg: string; const id = uuid(fd.get("id"));
  try { const by = await person(); await inTenant((tx, t) => markNotSent(tx, t, id, by)); msg = "ok:Marked not sent. It can be approved and sent again."; }
  catch (e) { msg = err(e); }
  done(); go(msg, `&open=${id}`);
}

export async function refreshAction() {
  let msg: string;
  try {
    await person();
    const { db, tenantId } = await tenantPool();
    const legal = await inTenant((tx, t) => le(tx, t));
    const r = await refreshSentPayments(db, tenantId, legal, client(), new Date().toISOString().slice(0, 10));
    msg = `ok:Checked ${r.checked} sent payment${r.checked === 1 ? "" : "s"} in Ramp; ${r.paid} paid.`;
  } catch (e) { msg = err(e); }
  done(); go(msg);
}

export async function payFromAction(fd: FormData) {
  let msg: string;
  try {
    const by = await person();
    const parse = (v: FormDataEntryValue | null) => { const [entityId, id, ...label] = String(v ?? "").split("|"); return id ? { entityId: entityId!, id, label: label.join("|") } : null; };
    const trust = parse(fd.get("trust")), operating = parse(fd.get("operating"));
    if (!trust && !operating) throw new Error("Pick at least one account.");
    await inTenant((tx, t) => savePayFrom(tx, t, { entityId: (trust ?? operating)!.entityId, trust, operating }, by));
    msg = "ok:Saved which Ramp accounts pay from trust and operating.";
  } catch (e) { msg = err(e); }
  done(); go(msg);
}

export async function linkAction(fd: FormData) {
  let msg: string;
  try {
    const by = await person();
    const [kind, key] = String(fd.get("payee") ?? "").split("|");
    const [vendorId, ...vn] = String(fd.get("vendor") ?? "").split("|");
    const [accountId, ...al] = String(fd.get("account") ?? "").split("|");
    if (!kind || !key || !vendorId || !accountId) throw new Error("Pick the Ramp vendor and its bank account.");
    await inTenant((tx, t) => linkPayee(tx, t, { payeeKind: kind as PayeeKind, payeeKey: key, vendorId, vendorName: vn.join("|"), accountId, accountLabel: al.join("|"),
      contactId: text(fd.get("contact"), 80) || null }, by));
    msg = "ok:Linked. Payments to them not yet sent need approving again.";
  } catch (e) { msg = err(e); }
  done(); go(msg);
}
