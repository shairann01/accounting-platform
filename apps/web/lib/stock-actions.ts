"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant } from "@/lib/db";
import { signedInName } from "@/lib/me";
import { parseDecimalToMinor } from "@lumina/engine/money/money";
import { addItem, updateItem, locationFor, receive, use, move, count } from "@lumina/engine/inventory/inventory";
import { mergeVendors } from "@lumina/engine/expenses/vendors";

/** Stock records and vendor tidying only: nothing here buys, pays or sends anything. */

const uuid = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!/^[0-9a-f-]{36}$/i.test(s)) throw new Error("Pick one from the list."); return s; };
const text = (v: FormDataEntryValue | null, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const int = (v: FormDataEntryValue | null) => { const s = text(v, 10); if (!/^\d+$/.test(s)) throw new Error("Use a whole number, like 4."); return Number(s); };
const dollars = (v: FormDataEntryValue | null): bigint => {
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  if (!s) return 0n;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`"${String(v)}" isn't an amount. Use numbers like 15.99.`);
  return parseDecimalToMinor(s, "USD").amountMinor;
};
const go = (path: string, msg: string): never => redirect(`${path}${path.includes("?") ? "&" : "?"}msg=${encodeURIComponent(msg)}`);
const errMsg = (e: any) => `err:${String(e?.message ?? e).replace(/^Error: /, "").slice(0, 200)}`;
const le = async (tx: any, t: string): Promise<string> => (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id;
function refresh() { revalidatePath("/", "layout"); }
/** "home:<id>", "place:<id>" or a new storage name typed in. */
async function place(tx: any, t: string, v: FormDataEntryValue | null, typed: FormDataEntryValue | null, by: string) {
  const s = String(v ?? "");
  if (s.startsWith("home:")) return locationFor(tx, t, { propertyId: uuid(s.slice(5)) }, by);
  if (s.startsWith("place:")) return uuid(s.slice(6));
  return locationFor(tx, t, { name: text(typed, 80) }, by);
}

export async function addItemAction(fd: FormData) {
  const by = await signedInName();
  let msg = "ok:Added to the list.";
  try { await inTenant((tx, t) => addItem(tx, t, { name: text(fd.get("name"), 80), unit: text(fd.get("unit"), 20) || null, unitCostMinor: dollars(fd.get("cost")), reorderAt: text(fd.get("reorder")) ? int(fd.get("reorder")) : 0 }, by)); }
  catch (e) { msg = errMsg(e); }
  refresh(); go("/inventory", msg);
}

export async function updateItemAction(fd: FormData) {
  let msg = "ok:Saved.";
  try { await inTenant((tx, t) => updateItem(tx, t, uuid(fd.get("item")), { unitCostMinor: dollars(fd.get("cost")), reorderAt: text(fd.get("reorder")) ? int(fd.get("reorder")) : 0, retired: fd.get("retired") === "on" })); }
  catch (e) { msg = errMsg(e); }
  refresh(); go("/inventory", msg);
}

export async function stockAction(fd: FormData) {
  const by = await signedInName();
  const kind = String(fd.get("kind") ?? "");
  let msg: string;
  try {
    const itemId = uuid(fd.get("item"));
    msg = await inTenant(async (tx, t) => {
      if (kind === "receive") {
        await receive(tx, t, { itemId, locationId: await place(tx, t, fd.get("to"), fd.get("newplace"), by), qty: int(fd.get("qty")), unitCostMinor: text(fd.get("cost")) ? dollars(fd.get("cost")) : null, note: text(fd.get("note")) || null }, by);
        return "ok:Stock added.";
      }
      if (kind === "use") {
        const home = String(fd.get("home") ?? "");
        const c = await use(tx, t, await le(tx, t), { itemId, propertyId: uuid(home), qty: int(fd.get("qty")), billOwner: fd.get("bill") === "on", note: text(fd.get("note")) || null }, by);
        return c ? "ok:Used, and billed to the owner with your markup. It's on their statement." : "ok:Used. Lumina covers it.";
      }
      if (kind === "move") {
        await move(tx, t, { itemId, fromId: await place(tx, t, fd.get("from"), null, by), toId: await place(tx, t, fd.get("to"), fd.get("newplace"), by), qty: int(fd.get("qty")), note: text(fd.get("note")) || null }, by);
        return "ok:Moved.";
      }
      if (kind === "count") {
        const diff = await count(tx, t, { itemId, locationId: await place(tx, t, fd.get("at"), null, by), counted: int(fd.get("qty")), note: text(fd.get("note")) || null }, by);
        return diff ? `ok:Count saved (${diff > 0 ? "+" : ""}${diff} from what Ledger had).` : "ok:Count matches.";
      }
      throw new Error("Pick what happened.");
    });
  } catch (e) { msg = errMsg(e); }
  refresh(); go("/inventory", msg);
}

export async function mergeVendorsAction(fd: FormData) {
  const by = await signedInName();
  let msg: string;
  try {
    const keep = uuid(fd.get("keep"));
    const ids = fd.getAll("ids").map((v) => uuid(v)).filter((x) => x !== keep);
    if (!ids.length) throw new Error("Tick the names to merge into the one you keep.");
    const n = await inTenant((tx, t) => mergeVendors(tx, t, keep, ids, by));
    msg = `ok:Merged ${n} into one vendor. Their purchases and rules moved with them.`;
  } catch (e) { msg = errMsg(e); }
  refresh(); go("/vendors", msg);
}
