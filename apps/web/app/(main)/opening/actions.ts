"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inTenant } from "@/lib/db";
import { postTrustFromBank } from "@lumina/engine/ledger/trust-month";
import { saveOpeningBalances } from "@lumina/engine/golive/opening";
import { parseDecimalToMinor } from "@lumina/engine/money/money";

async function signedInUser(): Promise<string> {
  const h = (await headers()).get("authorization") ?? "";
  const encoded = h.split(" ")[1];
  return encoded ? atob(encoded).split(":")[0] || "unknown" : "unknown";
}

/** "$12,345.67" → cents. Blank means zero. */
function dollars(v: FormDataEntryValue | null): bigint {
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  return s ? parseDecimalToMinor(s, "USD").amountMinor : 0n;
}

export async function saveOpeningAction(formData: FormData): Promise<void> {
  const owed: { propertyId: string; partyId: string; amountMinor: bigint }[] = [];
  for (const [k, v] of formData.entries()) {
    const m = /^owed:([0-9a-f-]+):([0-9a-f-]+)$/.exec(k);
    if (m) owed.push({ propertyId: m[1]!, partyId: m[2]!, amountMinor: dollars(v) });
  }
  const user = await signedInUser();
  let msg: string;
  try {
    const r = await inTenant(async (tx, t) => {
      const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id;
      const saved = await saveOpeningBalances(tx, t, le, {
        trustBankMinor: dollars(formData.get("trustBank")), luminaDueMinor: dollars(formData.get("luminaDue")), taxesHeldMinor: dollars(formData.get("taxesHeld")), owed }, user);
      await tx.query("UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution='{\"reason\":\"starting balances entered\"}' WHERE tenant_id=$1 AND kind='opening_needs_reentry' AND status='OPEN'", [t]);
      await postTrustFromBank(tx, t, le);
      return saved;
    });
    msg = r.result.status === "no_change" ? "ok:Nothing changed." : "ok:Starting balances saved. The trust ledger was updated from them.";
  } catch (e: any) { msg = `err:${String(e?.message ?? e)}`; }
  revalidatePath("/", "layout");
  redirect(`/opening?msg=${encodeURIComponent(msg)}`);
}
