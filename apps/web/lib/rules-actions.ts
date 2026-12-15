"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant } from "./db";
import { whoDid } from "./me";
import { parseDecimalToMinor } from "@lumina/engine/money/money";
import { saveRule, retireRule, enableRule, deleteRule, sortBankLine, undoBankLine, type Split, type MatchMode, type Treatment } from "@lumina/engine/bank/rules";
import { saveExpenseRule, applyExpenseRule, deleteExpenseRule, retireExpenseRule } from "@lumina/engine/expenses/expenses";
import { postTrustFromBank } from "@lumina/engine/ledger/trust-month";

/** Rules and line-by-line sorting. Records only: nothing here moves money. Every change is saved under the signed-in person. */

const isId = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
const id = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!isId(s)) throw new Error("Something on the page was out of date. Refresh and try again."); return s; };
const maybeId = (v: FormDataEntryValue | null) => (String(v ?? "") ? id(v) : null);
const text = (v: FormDataEntryValue | null, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const money = (v: FormDataEntryValue | null): bigint | null => {
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  if (!s) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`"${String(v)}" isn't an amount. Use numbers like 250 or 86.40.`);
  return parseDecimalToMinor(s, "USD").amountMinor;
};
const go = (path: string, msg: string): never => {
  const [base, hash] = path.split("#");
  return redirect(`${base}${base!.includes("?") ? "&" : "?"}msg=${encodeURIComponent(msg)}${hash ? `#${hash}` : ""}`);
};
const err = (e: any) => `err:${String(e?.message ?? e).replace(/^Error: /, "").slice(0, 200)}`;
async function repost(tx: any, t: string) {
  const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id;
  await postTrustFromBank(tx, t, le);
}
function refresh() { revalidatePath("/", "layout"); }

/** Split rows from a form: home1/pct1 (rules) or home1/amt1 (one line). */
function splitsFrom(fd: FormData, kind: "pct" | "amt"): Split[] | null {
  const out: Split[] = [];
  for (let i = 1; i <= 6; i++) {
    const home = String(fd.get(`home${i}`) ?? "");
    const v = String(fd.get(`${kind}${i}`) ?? "").replace(/[%$,\s]/g, "");
    if (!home && !v) continue;
    if (!home || !v) throw new Error(`Split line ${i} needs both a home and ${kind === "pct" ? "a percent" : "an amount"}.`);
    if (kind === "pct") {
      if (!/^\d+(\.\d{1,2})?$/.test(v)) throw new Error(`"${v}" isn't a percent.`);
      out.push({ propertyId: id(home), bps: Math.round(Number(v) * 100) });
    } else out.push({ propertyId: id(home), amountMinor: money(v)!.toString() });
  }
  return out.length ? out : null;
}

export async function saveBankRuleAction(fd: FormData) {
  const back = String(fd.get("back") ?? "/rules") === "/reconcile/lines" ? "/reconcile/lines" : "/rules#bank";
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    const r = await inTenant(async (tx, t) => {
      const got = await saveRule(tx, t, {
        id: maybeId(fd.get("id")), name: text(fd.get("name"), 80) || null, matchMode: String(fd.get("mode")) as MatchMode, matchText: text(fd.get("match"), 120),
        treatment: String(fd.get("treatment")) as Treatment, partyId: maybeId(fd.get("party")), propertyId: maybeId(fd.get("property")), splits: splitsFrom(fd, "pct"),
        amountMinMinor: money(fd.get("min")), amountMaxMinor: money(fd.get("max")), accountId: maybeId(fd.get("account")), note: text(fd.get("note")) || null,
        priority: Number(fd.get("priority") || 100) || 100,
      }, by);
      await repost(tx, t);
      return got;
    });
    msg = `ok:Rule saved. It sorts ${r.fits} bank line${r.fits === 1 ? "" : "s"} today (lines you sorted by hand keep your answer).`;
  } catch (e) { msg = err(e); }
  refresh();
  go(back, msg);
}

export async function bankRuleStateAction(fd: FormData) {
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    const rule = id(fd.get("rule"));
    const what = String(fd.get("do"));
    await inTenant(async (tx, t) => {
      if (what === "off") await retireRule(tx, t, rule, by);
      else if (what === "on") await enableRule(tx, t, rule, by);
      else if (what === "delete") await deleteRule(tx, t, rule, by);
      else throw new Error("Unknown action");
      await repost(tx, t);
    });
    msg = what === "on" ? "ok:Rule turned back on." : what === "off" ? "ok:Rule turned off. Lines it sorted are back in Needs sorting, unless you sorted them yourself." : "ok:Rule deleted. Its history is kept.";
  } catch (e) { msg = err(e); }
  refresh();
  go("/rules#bank", msg);
}

export async function sortOneLineAction(fd: FormData) {
  const f = String(fd.get("f") ?? "");
  const back = `/reconcile/lines${f ? `?f=${encodeURIComponent(f)}` : ""}`;
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    const bank = id(fd.get("bank"));
    const treatment = String(fd.get("treatment") ?? "");
    if (!treatment) throw new Error("Pick what this line was.");
    const r = await inTenant(async (tx, t) => {
      const got = await sortBankLine(tx, t, { bankTransactionId: bank, treatment: treatment as Treatment, partyId: maybeId(fd.get("party")), propertyId: maybeId(fd.get("property")),
        splits: splitsFrom(fd, "amt"), note: text(fd.get("note")) || null, remember: fd.get("remember") === "on", by });
      await repost(tx, t);
      return got;
    });
    msg = r.ruleId ? `ok:Saved, and saved a rule for lines like "${r.matchText}"${r.alsoApplies ? ` (${r.alsoApplies} more match now)` : ""}. Edit it on Rules.` : "ok:Saved for this line.";
  } catch (e) { msg = err(e); }
  refresh();
  go(back, msg);
}

export async function undoLineAction(fd: FormData) {
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    await inTenant(async (tx, t) => { await undoBankLine(tx, t, id(fd.get("bank")), by); await repost(tx, t); });
    msg = "ok:Your answer was taken back. The line now follows the rules again (or waits in Needs sorting).";
  } catch (e) { msg = err(e); }
  refresh();
  go("/reconcile/lines", msg);
}

export async function saveCardRuleAction(fd: FormData) {
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    const r = await inTenant((tx, t) => saveExpenseRule(tx, t, {
      id: maybeId(fd.get("id")), merchantText: text(fd.get("match"), 120), vendorName: text(fd.get("vendor"), 80) || null, category: text(fd.get("category"), 40) || null,
      propertyId: maybeId(fd.get("property")), ownerBillable: fd.get("billable") === "on", name: text(fd.get("name"), 80) || null }, by));
    let applied = 0;
    if (fd.get("apply") === "on" && r.waiting) applied = await inTenant((tx, t) => applyExpenseRule(tx, t, r.id, by));
    msg = `ok:Card rule saved.${applied ? ` Filled in ${applied} waiting purchase${applied === 1 ? "" : "s"}.` : r.waiting ? ` ${r.waiting} waiting purchase${r.waiting === 1 ? "" : "s"} match. Tick "fill in waiting purchases" to apply it to them.` : ""}`;
  } catch (e) { msg = err(e); }
  refresh();
  go("/rules#card", msg);
}

export async function cardRuleStateAction(fd: FormData) {
  let msg: string;
  try {
    const by = await whoDid(fd) || "Lumina";
    const rule = id(fd.get("rule"));
    const what = String(fd.get("do"));
    await inTenant(async (tx, t) => {
      if (what === "off") await retireExpenseRule(tx, t, rule, by);
      else if (what === "delete") await deleteExpenseRule(tx, t, rule, by);
      else if (what === "apply") { const n = await applyExpenseRule(tx, t, rule, by); msg = `ok:Filled in ${n} waiting purchase${n === 1 ? "" : "s"}.`; return; }
      else throw new Error("Unknown action");
    });
    msg ??= what === "off" ? "ok:Card rule turned off. Purchases it already filled in keep their coding." : "ok:Card rule deleted.";
  } catch (e) { msg = err(e); }
  refresh();
  go("/rules#card", msg!);
}
