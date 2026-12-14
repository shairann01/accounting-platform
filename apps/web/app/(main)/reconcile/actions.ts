"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { tenantPool } from "@/lib/db";
import { sha256 } from "@lumina/engine/db/ids";
import { parseAirbnbExport } from "@lumina/engine/airbnb/csv";
import { importAirbnbExport } from "@lumina/engine/airbnb/import";
import { rematchAndPostTrust } from "@lumina/engine/bank/trust-upload";

/**
 * Lands an Airbnb "Transaction history" CSV the person downloaded from Airbnb. Read-only toward Airbnb: it records the
 * payouts as evidence, matches them to Guesty bookings and opens problems; then re-posts the trust ledger so deposits it explains are split. Guest columns are dropped.
 */
export async function uploadAirbnbAction(formData: FormData): Promise<void> {
  const file = formData.get("file");
  let msg: string;
  if (!(file instanceof File) || file.size === 0) msg = "err:Pick the CSV file you downloaded from Airbnb first.";
  else if (file.size > 5_000_000) msg = "err:That file is bigger than 5 MB. Download a shorter date range from Airbnb.";
  else {
    try {
      const text = await file.text();
      const parsed = parseAirbnbExport(text);
      const { db, tenantId } = await tenantPool();
      const s = await importAirbnbExport(db, tenantId, parsed, { fileName: file.name.slice(0, 120), fileSha256: sha256(text).toString("hex") });
      await rematchAndPostTrust(db, tenantId);
      msg = `ok:${s.payoutsNew} new payouts (${s.payoutsAlreadyHad} we already had), ${s.linesMatched} bookings matched, ${s.problemsOpened} new items to look at.`;
    } catch (e: any) {
      msg = `err:${String(e?.message ?? e).startsWith("Not an Airbnb") ? "That doesn't look like an Airbnb transaction history CSV." : "The file couldn't be read. Nothing was saved."}`;
    }
  }
  revalidatePath("/", "layout");
  redirect(`/reconcile?upload=${encodeURIComponent(msg)}#upload`);
}
