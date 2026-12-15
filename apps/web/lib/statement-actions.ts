"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant } from "./db";
import { whoDid } from "./me";
import { parseDecimalToMinor } from "@lumina/engine/money/money";
import { addStatementLine, removeStatementLine, setStatementNote, finalizeStatement, reopenStatement, saveStatementSettings, setStayCollection, type Section } from "@lumina/engine/reports/statements";

/** Draft statement edits. Records only: nothing here pays an owner. */
const isId = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
const id = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!isId(s)) throw new Error("Something on the page was out of date. Refresh and try again."); return s; };
const mkey = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!/^\d{4}-\d{2}$/.test(s)) throw new Error("Pick a month."); return s; };
const text = (v: FormDataEntryValue | null, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const money = (v: FormDataEntryValue | null): bigint => {
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`"${String(v ?? "")}" isn't an amount. Use numbers like 125.00.`);
  return parseDecimalToMinor(s, "USD").amountMinor;
};
const le = async (tx: any, t: string) => (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id as string;
const back = (h: string, m: string, msg: string): never => redirect(`/statements?h=${h}&m=${m}&msg=${encodeURIComponent(msg)}#edit`);
const err = (e: any) => `err:${String(e?.message ?? e).replace(/^Error: /, "").slice(0, 200)}`;

export async function addLineAction(fd: FormData) {
  const h = id(fd.get("h")), m = mkey(fd.get("m"));
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    const r = await inTenant(async (tx, t) => addStatementLine(tx, t, await le(tx, t), { propertyId: h, monthKey: m, section: String(fd.get("section")) as Section,
      label: text(fd.get("label"), 160), amountMinor: money(fd.get("amount")), on: text(fd.get("on"), 10) || null }, by));
    msg = r.posted ? "ok:Line added, and billed to the owner in the books." : "ok:Line added to the statement.";
  } catch (e) { msg = err(e); }
  revalidatePath("/", "layout");
  back(h, m, msg);
}

export async function removeLineAction(fd: FormData) {
  const h = id(fd.get("h")), m = mkey(fd.get("m"));
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    await inTenant(async (tx, t) => removeStatementLine(tx, t, await le(tx, t), id(fd.get("line")), by));
    msg = "ok:Line removed. It stays in the statement's history.";
  } catch (e) { msg = err(e); }
  revalidatePath("/", "layout");
  back(h, m, msg);
}

export async function noteAction(fd: FormData) {
  const h = id(fd.get("h")), m = mkey(fd.get("m"));
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    await inTenant((tx, t) => setStatementNote(tx, t, h, m, String(fd.get("note") ?? ""), by));
    msg = "ok:Note saved.";
  } catch (e) { msg = err(e); }
  back(h, m, msg);
}

export async function finalAction(fd: FormData) {
  const h = id(fd.get("h")), m = mkey(fd.get("m"));
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    if (String(fd.get("do")) === "reopen") { await inTenant((tx, t) => reopenStatement(tx, t, h, m, text(fd.get("reason")), by)); msg = "ok:Reopened as a draft."; }
    else { await inTenant((tx, t) => finalizeStatement(tx, t, h, m, BigInt(String(fd.get("total") ?? "0")), by)); msg = "ok:Marked final. It's locked until someone reopens it."; }
  } catch (e) { msg = err(e); }
  back(h, m, msg);
}

export async function settingsAction(fd: FormData) {
  const h = id(fd.get("h")), m = mkey(fd.get("m"));
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    await inTenant((tx, t) => saveStatementSettings(tx, t, { footer: String(fd.get("footer") ?? ""), tagline: String(fd.get("tagline") ?? "") }, by));
    msg = "ok:Footer saved for every statement.";
  } catch (e) { msg = err(e); }
  back(h, m, msg);
}

export async function collectionAction(fd: FormData) {
  const h = id(fd.get("h")), m = mkey(fd.get("m"));
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    const who = String(fd.get("who")) === "OWNER" ? "OWNER" : "LUMINA";
    await inTenant(async (tx, t) => {
      await setStayCollection(tx, t, id(fd.get("res")), who, by);
      const { postTrustFromBank } = await import("@lumina/engine/ledger/trust-month");
      await postTrustFromBank(tx, t, await le(tx, t), { today: new Date().toISOString().slice(0, 10) });
    });
    msg = who === "OWNER" ? "ok:Marked as paid to the owner directly. It shows for information and adds nothing to what Lumina owes." : "ok:Marked as paid to Lumina.";
  } catch (e) { msg = err(e); }
  revalidatePath("/", "layout");
  back(h, m, msg);
}
