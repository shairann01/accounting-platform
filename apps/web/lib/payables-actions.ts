"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant } from "@/lib/db";
import { signedInName } from "@/lib/me";
import { parseDecimalToMinor } from "@lumina/engine/money/money";
import { addExpense } from "@lumina/engine/expenses/expenses";
import { attachReceipt } from "@lumina/engine/expenses/expenses";
import { markPaid, undoPaid } from "@lumina/engine/payables/settle";
import { setTwoPeopleOver } from "@lumina/engine/payables/approvals";
import { setCleaningRate, createRun, addRunLine, removeRunLine, approveRun, markRunPaid, voidRun } from "@lumina/engine/payables/cleaning";
import { createInvoice, markInvoiceSent, markInvoicePaid, voidInvoice } from "@lumina/engine/payables/cohost";

/** Records and postings only: none of these actions pays anyone or sends anything. */

const uuid = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!/^[0-9a-f-]{36}$/i.test(s)) throw new Error("Something on the page was out of date. Refresh and try again."); return s; };
const text = (v: FormDataEntryValue | null, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const dollars = (v: FormDataEntryValue | null): bigint => {
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  if (!s) return 0n;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`"${String(v)}" isn't an amount. Use numbers like 95 or 95.50.`);
  return parseDecimalToMinor(s, "USD").amountMinor;
};
const go = (path: string, msg: string): never => {
  const [base, hash] = path.split("#");
  return redirect(`${base}${base.includes("?") ? "&" : "?"}msg=${encodeURIComponent(msg)}${hash ? `#${hash}` : ""}`);
};
const errMsg = (e: any) => `err:${String(e?.message ?? e).replace(/^Error: /, "").slice(0, 200)}`;
const le = async (tx: any, t: string): Promise<string> => (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id;
const back = (fd: FormData, fallback: string) => { const b = String(fd.get("back") ?? ""); return b.startsWith("/") && !b.startsWith("//") ? b : fallback; };
function refresh() { revalidatePath("/", "layout"); }

export async function addBillAction(fd: FormData) {
  const by = await signedInName();
  let id: string | null = null; let msg = "ok:Bill added. Now say what it was for and which home.";
  try {
    const vendor = text(fd.get("vendor"), 80);
    if (!vendor) throw new Error("Add who the bill is from.");
    const f = fd.get("file");
    id = await inTenant(async (tx, t) => {
      const r = await addExpense(tx, t, { spentOn: text(fd.get("date"), 10), merchant: vendor, vendorName: vendor, billNo: text(fd.get("billno"), 60) || null, dueOn: text(fd.get("due"), 10) || null,
        amountMinor: dollars(fd.get("amount")), paidFrom: "BILL", source: "BILL", note: text(fd.get("note"), 300) || null }, by);
      if (!r) throw new Error("That bill couldn't be added.");
      if (f instanceof File && f.size) await attachReceipt(tx, t, r.id, { name: f.name, mime: f.type, bytes: Buffer.from(await f.arrayBuffer()) }, by);
      return r.id;
    });
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(id ? `/expenses/${id}` : "/bills", msg);
}

export async function markPaidAction(fd: FormData) {
  const by = await signedInName();
  const ids = fd.getAll("ids").map((v) => uuid(v));
  let msg: string;
  try {
    if (!ids.length) throw new Error("Tick at least one.");
    const n = await inTenant(async (tx, t) => markPaid(tx, t, await le(tx, t), ids, text(fd.get("on"), 10), text(fd.get("ref"), 80) || null, by));
    msg = back(fd, "/bills").startsWith("/reimbursements") ? `ok:Marked ${n} repaid. The payment is in the books.` : `ok:Marked ${n} paid. The payment is in the books.`;
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(back(fd, "/bills"), msg);
}

export async function undoPaidAction(fd: FormData) {
  const id = uuid(fd.get("expense"));
  let msg = "ok:Payment taken off. It shows as not paid again.";
  try { await inTenant(async (tx, t) => undoPaid(tx, t, await le(tx, t), id)); } catch (e) { msg = errMsg(e); }
  refresh();
  go(back(fd, "/bills"), msg);
}

export async function twoPeopleAction(fd: FormData) {
  const by = await signedInName();
  let msg: string;
  try {
    const v = text(fd.get("over"), 20);
    const amt = v ? dollars(v) : null;
    await inTenant((tx, t) => setTwoPeopleOver(tx, t, amt, by));
    msg = amt ? "ok:Saved. Anything over that amount now needs two different people to approve." : "ok:Saved. One approval is enough again.";
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(back(fd, "/bills#approvals"), msg);
}

export async function cleaningRateAction(fd: FormData) {
  const by = await signedInName();
  let msg = "ok:Rate saved. New pay runs use it.";
  try {
    await inTenant((tx, t) => setCleaningRate(tx, t, uuid(fd.get("home")), text(fd.get("cleaner"), 80) || null, dollars(fd.get("rate")), text(fd.get("from"), 10), by));
  } catch (e) { msg = errMsg(e); }
  refresh();
  go("/cleaning#rates", msg);
}

export async function createRunAction(fd: FormData) {
  const by = await signedInName();
  let id: string | null = null; let msg: string;
  try {
    const r = await inTenant((tx, t) => createRun(tx, t, text(fd.get("from"), 10), text(fd.get("to"), 10), by));
    id = r.id;
    msg = `ok:Pay run #${r.number} started with ${r.lines} turnover${r.lines === 1 ? "" : "s"}.${r.noRate.length ? ` Left out (no rate set): ${r.noRate.join(", ")}.` : ""}`;
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(id ? `/cleaning/${id}` : "/cleaning", msg);
}

export async function addRunLineAction(fd: FormData) {
  const by = await signedInName();
  const run = uuid(fd.get("run"));
  let msg = "ok:Line added.";
  try {
    await inTenant((tx, t) => addRunLine(tx, t, run, { propertyId: uuid(fd.get("home")), cleanerName: text(fd.get("cleaner"), 80), on: text(fd.get("on"), 10), amountMinor: dollars(fd.get("amount")), note: text(fd.get("note"), 200) || null }, by));
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/cleaning/${run}`, msg);
}

export async function removeRunLineAction(fd: FormData) {
  const run = uuid(fd.get("run"));
  let msg = "ok:Line taken off.";
  try { await inTenant((tx, t) => removeRunLine(tx, t, run, uuid(fd.get("line")))); } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/cleaning/${run}`, msg);
}

export async function approveRunAction(fd: FormData) {
  const by = await signedInName();
  const run = uuid(fd.get("run"));
  let msg: string;
  try {
    const r = await inTenant(async (tx, t) => approveRun(tx, t, await le(tx, t), run, by));
    msg = r.waiting ? "ok:First approval saved. It's over the two-person amount, so someone else approves it too." : "ok:Approved. The cost is in the books; mark it paid once the cleaners are paid.";
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/cleaning/${run}`, msg);
}

export async function runPaidAction(fd: FormData) {
  const by = await signedInName();
  const run = uuid(fd.get("run"));
  let msg = "ok:Marked paid.";
  try { await inTenant(async (tx, t) => markRunPaid(tx, t, await le(tx, t), run, text(fd.get("on"), 10), text(fd.get("ref"), 80) || null, by)); } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/cleaning/${run}`, msg);
}

export async function voidRunAction(fd: FormData) {
  const by = await signedInName();
  const run = uuid(fd.get("run"));
  let msg = "ok:Voided. Its turnovers can go on a new pay run.";
  try { await inTenant(async (tx, t) => voidRun(tx, t, await le(tx, t), run, by)); } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/cleaning/${run}`, msg);
}

export async function createInvoiceAction(fd: FormData) {
  const by = await signedInName();
  let id: string | null = null; let msg = "ok:Invoice made. Print or save it as a PDF, send it to the owner, then mark it sent.";
  try {
    const r = await inTenant(async (tx, t) => createInvoice(tx, t, await le(tx, t), text(fd.get("month"), 7), uuid(fd.get("home")), uuid(fd.get("owner")), by));
    id = r.id;
  } catch (e) { msg = errMsg(e); }
  refresh();
  go(id ? `/cohost-invoices/${id}` : "/cohost-invoices", msg);
}

export async function invoiceSentAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("invoice"));
  await inTenant((tx, t) => markInvoiceSent(tx, t, id, by));
  refresh();
  go(`/cohost-invoices/${id}`, "ok:Marked sent.");
}

export async function invoicePaidAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("invoice"));
  let msg = "ok:Marked paid. The payment is in the books.";
  try { await inTenant(async (tx, t) => markInvoicePaid(tx, t, await le(tx, t), id, text(fd.get("on"), 10), text(fd.get("ref"), 80) || null, by)); } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/cohost-invoices/${id}`, msg);
}

export async function voidInvoiceAction(fd: FormData) {
  const by = await signedInName();
  const id = uuid(fd.get("invoice"));
  let msg = "ok:Voided. Its lines are open to invoice again.";
  try { await inTenant(async (tx, t) => voidInvoice(tx, t, await le(tx, t), id, by)); } catch (e) { msg = errMsg(e); }
  refresh();
  go(`/cohost-invoices/${id}`, msg);
}
