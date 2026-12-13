"use server";
import { headers } from "next/headers";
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
