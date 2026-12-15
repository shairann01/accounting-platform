"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { inTenant, tenantPool } from "@/lib/db";
import { RampClient, rampConfigFromEnv } from "@lumina/engine/ramp/client";
import { syncRamp } from "@lumina/engine/ramp/sync";
import { me, signedInName } from "@/lib/me";
import { parseDecimalToMinor } from "@lumina/engine/money/money";
import {
  addExpense, approveExpense, attachReceipt, codeExpense, importCardFile, makeReceiptLink, retireExpenseRule, setCardDefault, setNoReceiptReason, voidExpense,
  type PaidFrom, type SplitIn,
} from "@lumina/engine/expenses/expenses";
import { addManualCharge, chargeFromSplit, createWorkOrder, postWorkOrder, setMarkup, updateWorkOrder, voidCharge, voidWorkOrder } from "@lumina/engine/expenses/charges";
import { dismissFinding, undismissFinding } from "@lumina/engine/expenses/billing-check";

/** Records and postings only: none of these actions pays anyone or changes Guesty. */

const uuid = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!/^[0-9a-f-]{36}$/i.test(s)) throw new Error("Something on the page was out of date. Refresh and try again."); return s; };
const maybeUuid = (v: FormDataEntryValue | null) => (String(v ?? "") ? uuid(v) : null);
const text = (v: FormDataEntryValue | null, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const dollars = (v: FormDataEntryValue | null): bigint => {
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  if (!s) return 0n;
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) throw new Error(`"${String(v)}" isn't an amount. Use numbers like 86.40.`);
  return parseDecimalToMinor(s, "USD").amountMinor;
};
const PAID: PaidFrom[] = ["LUMINA_CARD", "LUMINA_BANK", "PERSONAL", "TEAM", "BILL"];
const paid = (v: FormDataEntryValue | null): PaidFrom => (PAID.includes(String(v) as PaidFrom) ? (String(v) as PaidFrom) : "LUMINA_CARD");
const go = (path: string, msg: string): never => {
  const [base, hash] = path.split("#");
  return redirect(`${base}${base.includes("?") ? "&" : "?"}msg=${encodeURIComponent(msg)}${hash ? `#${hash}` : ""}`);
};
const errMsg = (e: any) => `err:${String(e?.message ?? e).replace(/^Error: /, "").slice(0, 200)}`;

async function entity(tx: any, t: string): Promise<{ le: string; start: string | null }> {
  const r = (await tx.query("SELECT id, books_start::text AS s FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0];
  return { le: r.id, start: r.s };
}
function refresh() { revalidatePath("/", "layout"); }

export async function addExpenseAction(fd: FormData) {
  const by = await signedInName();
  let msg: string; let id: string | null = null;
  try {
    const got = await inTenant((tx, t) => addExpense(tx, t, {
      spentOn: text(fd.get("date"), 10), merchant: text(fd.get("merchant"), 120), amountMinor: dollars(fd.get("amount")), paidFrom: paid(fd.get("paid")),
      cardLast4: text(fd.get("card"), 4) || null, note: text(fd.get("note"), 300) || null, paidFor: text(fd.get("paidfor"), 80) || null }, by));
    id = got?.id ?? null;
    msg = got?.duplicateOf ? "ok:Added. It looks like a purchase that's already here (same place, amount and day), so check it isn't a duplicate." : got?.ruled ? "ok:Added, and filled in from a rule." : "ok:Added. Now say what it was for.";
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(id ? `/expenses/${id}` : "/expenses", msg);
}

export async function importCardFileAction(fd: FormData) {
  const by = await signedInName();
  const f = fd.get("file");
  let msg: string;
  try {
    if (!(f instanceof File) || !f.size) throw new Error("Pick the card's CSV file first.");
    if (f.size > 5 * 1024 * 1024) throw new Error("That file is over 5 MB.");
    const r = await inTenant(async (tx, t) => importCardFile(tx, t, await f.text(), paid(fd.get("paid")), by, (await entity(tx, t)).start));
    msg = `ok:Added ${r.added} purchase${r.added === 1 ? "" : "s"}${r.ruled ? ` (${r.ruled} filled in by rules)` : ""}. ${r.already ? `${r.already} were already here. ` : ""}${r.before ? `${r.before} from before the books started were left out. ` : ""}${r.skipped ? `${r.skipped} card payments or blank rows skipped. ` : ""}${r.dups ? `${r.dups} look like duplicates of ones added by hand; they're flagged.` : ""}`;
  } catch (e) { msg = errMsg(e); }
  refresh();
  go("/expenses", msg);
}

export async function codeExpenseAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("expense"));
  let msg: string;
  try {
    const splits: SplitIn[] = [];
    for (let i = 1; i <= 8; i++) {
      const amt = String(fd.get(`amt${i}`) ?? "").trim();
      if (!amt) continue;
      splits.push({ propertyId: maybeUuid(fd.get(`home${i}`)), amountMinor: dollars(amt), ownerBillable: fd.get(`bill${i}`) === "on",
        workOrderId: maybeUuid(fd.get(`wo${i}`)), note: text(fd.get(`note${i}`), 200) || null });
    }
    const r = await inTenant((tx, t) => codeExpense(tx, t, id, { vendorName: text(fd.get("vendor"), 80), category: String(fd.get("category") ?? ""), splits,
      note: text(fd.get("note"), 300) || null, paidFrom: paid(fd.get("paid")), remember: fd.get("remember") === "on", paidFor: text(fd.get("paidfor"), 80) || null }, by));
    msg = r.ruleId ? `ok:Saved. Ledger will fill in purchases at "${r.matchText}" the same way from now on.` : "ok:Saved.";
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/expenses/${id}`, msg);
}

export async function receiptAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("expense"));
  const f = fd.get("file");
  let msg = "ok:Receipt added.";
  try {
    if (f instanceof File && f.size) await inTenant(async (tx, t) => attachReceipt(tx, t, id, { name: f.name, mime: f.type, bytes: Buffer.from(await f.arrayBuffer()) }, by));
    else if (text(fd.get("reason"))) { await inTenant((tx, t) => setNoReceiptReason(tx, t, id, text(fd.get("reason")))); msg = "ok:Saved why there's no receipt."; }
    else throw new Error("Pick a photo or PDF, or say why there's no receipt.");
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/expenses/${id}`, msg);
}

export type LinkState = { link?: string; err?: string };
export async function receiptLinkAction(_p: LinkState, fd: FormData): Promise<LinkState> {
  try {
    if (!(await me())) throw new Error("Please sign in again.");
    const id = uuid(fd.get("expense"));
    const token = await inTenant((tx, t) => makeReceiptLink(tx, t, id));
    const h = await headers();
    const host = h.get("x-forwarded-host") ?? h.get("host") ?? "accounting-platform-eight.vercel.app";
    const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
    return { link: `${proto}://${host}/r/${token}` };
  } catch (e: any) { return { err: String(e?.message ?? e).slice(0, 160) }; }
}

export async function approveExpenseAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("expense"));
  const back = String(fd.get("back") ?? "") === "list" ? "/expenses?tab=ready" : `/expenses/${id}`;
  let msg: string;
  try {
    const r = await inTenant(async (tx, t) => approveExpense(tx, t, (await entity(tx, t)).le, id, by));
    msg = r.waiting ? "ok:First approval saved. It's over the two-person amount, so someone else needs to approve it too before it's booked." : r.charges ? `ok:Approved, and billed to the owner (${r.charges} line${r.charges > 1 ? "s" : ""}). It's on their statement.` : "ok:Approved.";
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(back, msg);
}

export async function approveReadyAction(fd: FormData) {
  const by = await signedInName();
  const ids = fd.getAll("ids").map((v) => uuid(v));
  let ok = 0, charged = 0, waiting = 0; const fails: string[] = [];
  for (const id of ids) {
    try { const r = await inTenant(async (tx, t) => approveExpense(tx, t, (await entity(tx, t)).le, id, by)); if (r.waiting) waiting++; else ok++; charged += r.charges; }
    catch (e: any) { fails.push(String(e?.message ?? e)); }
  }
  refresh();
  go("/expenses?tab=ready", fails.length ? `err:Approved ${ok}; ${fails.length} couldn't be: ${fails[0]}` : `ok:Approved ${ok}${charged ? `, ${charged} line${charged > 1 ? "s" : ""} billed to owners` : ""}.${waiting ? ` ${waiting} over the two-person amount now need a second person.` : ""}`);
}

export async function voidExpenseAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("expense"));
  await inTenant(async (tx, t) => voidExpense(tx, t, (await entity(tx, t)).le, id, text(fd.get("reason")) || "Voided", by));
  refresh();
  go(`/expenses/${id}`, "ok:Voided. Any owner charge it made was reversed.");
}

export async function billSplitAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("expense"));
  const line = Number(fd.get("line"));
  let msg = "ok:Billed to the owner.";
  try { const c = await inTenant(async (tx, t) => chargeFromSplit(tx, t, (await entity(tx, t)).le, id, line, by)); if (!c) msg = "ok:That line was already billed."; }
  catch (e) { msg = errMsg(e); }
  refresh();
  go(String(fd.get("back") || `/expenses/${id}`), msg);
}

export async function cardDefaultAction(fd: FormData) {
  const by = await signedInName();
  let msg = "ok:Saved. That card's purchases go to this home from now on.";
  try { await inTenant((tx, t) => setCardDefault(tx, t, text(fd.get("card"), 4), maybeUuid(fd.get("home")), by)); if (!fd.get("home")) msg = "ok:Card default removed."; }
  catch (e) { msg = errMsg(e); }
  refresh();
  go("/expenses?tab=rules", msg);
}

export async function retireExpenseRuleAction(fd: FormData) {
  const by = await signedInName();
  await inTenant((tx, t) => retireExpenseRule(tx, t, uuid(fd.get("rule")), by));
  refresh();
  go("/expenses?tab=rules", "ok:Rule turned off. Purchases already filled in by it stay as they are.");
}

// ---------------------------------------------------------------- work orders, charges, markups

const minutes = (h: FormDataEntryValue | null) => { const s = String(h ?? "").trim(); if (!s) return 0; const n = Number(s); if (!Number.isFinite(n) || n < 0) throw new Error("Hours is a number, like 1.5."); return Math.round(n * 60); };

export async function createWorkOrderAction(fd: FormData) {
  const by = await signedInName();
  let msg: string; let id: string | null = null;
  try {
    const r = await inTenant((tx, t) => createWorkOrder(tx, t, { propertyId: uuid(fd.get("home")), title: text(fd.get("title"), 120), doneOn: text(fd.get("done"), 10) || null,
      doneBy: text(fd.get("doneBy"), 60) || null, laborMinutes: minutes(fd.get("hours")), laborRateMinor: dollars(fd.get("rate")), note: text(fd.get("note"), 500) || null }, by));
    id = r.id;
    msg = r.similar ? `ok:Work order #${r.number} opened. Heads up: #${r.similar.number} (${r.similar.title}) looks like the same job and isn't billed yet.` : `ok:Work order #${r.number} opened. Link the materials from Expenses, then bill it here.`;
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(id ? `/work-orders/${id}` : "/work-orders", msg);
}

export async function updateWorkOrderAction(fd: FormData) {
  const id = uuid(fd.get("wo"));
  let msg = "ok:Saved.";
  try {
    await inTenant((tx, t) => updateWorkOrder(tx, t, id, { title: text(fd.get("title"), 120), doneOn: text(fd.get("done"), 10) || null, doneBy: text(fd.get("doneBy"), 60) || null,
      laborMinutes: minutes(fd.get("hours")), laborRateMinor: dollars(fd.get("rate")), note: text(fd.get("note"), 500) || null }));
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/work-orders/${id}`, msg);
}

export async function postWorkOrderAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("wo"));
  let msg: string;
  try {
    const r = await inTenant(async (tx, t) => postWorkOrder(tx, t, (await entity(tx, t)).le, id, by));
    msg = r.replaced ? "ok:Billed again; the earlier charge was replaced." : "ok:Billed. It's on the owner's statement.";
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/work-orders/${id}`, msg);
}

export async function voidWorkOrderAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("wo"));
  await inTenant(async (tx, t) => voidWorkOrder(tx, t, (await entity(tx, t)).le, id, by));
  refresh();
  go(`/work-orders/${id}`, "ok:Voided. Its owner charge was reversed.");
}

export async function manualChargeAction(fd: FormData) {
  const by = await signedInName();
  const home = uuid(fd.get("home"));
  let msg = "ok:Charge added to the owner's statement.";
  try { await inTenant(async (tx, t) => addManualCharge(tx, t, (await entity(tx, t)).le, { propertyId: home, description: text(fd.get("description")), amountMinor: dollars(fd.get("amount")), on: text(fd.get("on"), 10) || null }, by)); }
  catch (e) { msg = errMsg(e); }
  refresh();
  go(`/charges?home=${home}`, msg);
}

export async function voidChargeAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("charge"));
  await inTenant(async (tx, t) => voidCharge(tx, t, (await entity(tx, t)).le, id, text(fd.get("reason")) || "Voided", by));
  refresh();
  go(String(fd.get("back") || "/charges"), "ok:Charge voided and reversed on the owner's statement.");
}

export async function setMarkupAction(fd: FormData) {
  const by = await signedInName();
  let msg = "ok:Markup saved. It applies to charges made from today.";
  try {
    const pct = Number(String(fd.get("pct") ?? "").replace("%", "").trim());
    if (!Number.isFinite(pct)) throw new Error("Markup is a percent, like 10.");
    const from = text(fd.get("from"), 10) || new Date().toISOString().slice(0, 10);
    await inTenant((tx, t) => setMarkup(tx, t, maybeUuid(fd.get("home")), Math.round(pct * 100), from, by));
  } catch (e) { msg = errMsg(e); }
  refresh();
  go("/charges#markup", msg);
}

export async function dismissFindingAction(fd: FormData) {
  const by = await signedInName();
  await inTenant((tx, t) => dismissFinding(tx, t, String(fd.get("key") ?? ""), text(fd.get("note")) || null, by));
  refresh();
  go(String(fd.get("back") || "/owner-check"), "ok:Marked OK.");
}

export async function undismissFindingAction(fd: FormData) {
  await inTenant((tx, t) => undismissFinding(tx, t, String(fd.get("key") ?? "")));
  refresh();
  go(String(fd.get("back") || "/owner-check"), "ok:Back on the list.");
}

/** Pulls Ramp now (the daily job does the same each morning). Read-only towards Ramp. */
export async function pullRampAction() {
  await signedInName();
  let msg: string;
  try {
    const cfg = rampConfigFromEnv();
    if (!cfg) throw new Error("Ramp isn't connected yet. Add RAMP_CLIENT_ID and RAMP_CLIENT_SECRET in Vercel first (steps are in the Ramp box).");
    const { db, tenantId } = await tenantPool();
    const r = await syncRamp(db, tenantId, new RampClient(cfg));
    const bits = [`${r.added} new`, r.matched ? `${r.matched} matched to purchases already here` : "", r.receipts ? `${r.receipts} receipts copied` : "", r.pending ? `${r.pending} still pending in Ramp (they come in once they settle)` : ""].filter(Boolean);
    msg = `ok:Pulled from Ramp: ${bits.join(", ")}.`;
  } catch (e) { msg = errMsg(e); }
  refresh();
  go("/expenses", msg);
}
