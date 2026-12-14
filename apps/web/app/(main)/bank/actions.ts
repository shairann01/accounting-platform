"use server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { uploadTrustCsv } from "@lumina/engine/bank/trust-upload";
import { revalidatePath } from "next/cache";
import { inTenant, tenantPool } from "@/lib/db";
import { PlaidClient, plaidConfigFromEnv } from "@lumina/engine/plaid/client";
import { connectPlaidItem, syncPlaidItem } from "@lumina/engine/plaid/sync";

async function signedInUser(): Promise<string> {
  const h = (await headers()).get("authorization") ?? "";
  const encoded = h.split(" ")[1];
  return encoded ? atob(encoded).split(":")[0] || "unknown" : "unknown";
}

/** Starts Plaid Link (read-only Transactions access). */
export async function createLinkTokenAction(): Promise<string> {
  const client = new PlaidClient(plaidConfigFromEnv());
  const r = await client.createLinkToken(`lumina-${await signedInUser()}`, process.env.PLAID_REDIRECT_URI || undefined);
  return r.link_token;
}

/** Finishes Plaid Link: stores the connection (encrypted) and pulls transactions right away. */
export async function finishLinkAction(publicToken: string): Promise<void> {
  const client = new PlaidClient(plaidConfigFromEnv());
  const { db, tenantId } = await tenantPool();
  const { plaidItemId } = await connectPlaidItem(db, tenantId, client, publicToken, await signedInUser());
  await syncPlaidItem(db, tenantId, client, plaidItemId);
  revalidatePath("/bank");
}

export async function syncAllAction(): Promise<void> {
  const client = new PlaidClient(plaidConfigFromEnv());
  const { db, tenantId } = await tenantPool();
  const items = await inTenant(async (tx, t) => (await tx.query("SELECT id FROM plaid_item WHERE tenant_id=$1 AND environment=$2", [t, client.env])).rows);
  for (const it of items) await syncPlaidItem(db, tenantId, client, it.id);
  revalidatePath("/bank");
}

/** Lands a Relay transactions CSV for the trust account (read-only towards Relay), then posts the trust book from it. */
export async function uploadRelayCsvAction(formData: FormData): Promise<void> {
  const file = formData.get("file");
  let msg: string;
  if (!(file instanceof File) || file.size === 0) msg = "err:Pick the CSV you exported from Relay first.";
  else if (file.size > 5_000_000) msg = "err:That file is bigger than 5 MB. Export a shorter date range from Relay.";
  else {
    try {
      const { db, tenantId } = await tenantPool();
      const r = await uploadTrustCsv(db, tenantId, await file.text(), file.name.slice(0, 120));
      msg = `ok:${r.bank.transactions} bank lines from ${r.from} to ${r.to} (${r.bank.new} new). ${r.bank.payoutsMatched} Airbnb payouts matched, ${r.trust.posted} entries posted to the trust ledger, ${r.bank.problemsOpened + r.trust.problems} new items to look at.`;
    } catch (e: any) { msg = `err:${String(e?.message ?? e)}. Nothing was saved.`; }
  }
  revalidatePath("/", "layout");
  redirect(`/bank?msg=${encodeURIComponent(msg)}#upload`);
}
