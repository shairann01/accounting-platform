"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { inTenant } from "@/lib/db";
import { recordOperatingModel } from "@lumina/engine/identity/operating-model";
import type { OperatingModel } from "@lumina/engine/identity/registry";

async function signedInUser(): Promise<string> {
  const h = (await headers()).get("authorization") ?? "";
  const encoded = h.split(" ")[1];
  return encoded ? atob(encoded).split(":")[0] || "unknown" : "unknown";
}

export async function setModelAction(formData: FormData): Promise<void> {
  const propertyId = String(formData.get("propertyId"));
  const model = String(formData.get("model")) as OperatingModel;
  const validFrom = String(formData.get("validFrom"));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(validFrom)) throw new Error("Pick a start date");
  const user = await signedInUser();
  await inTenant((tx, t) => recordOperatingModel(tx, t, { propertyId, model, validFrom, userName: user }));
  revalidatePath(`/properties/${propertyId}`);
  revalidatePath("/properties");
}
