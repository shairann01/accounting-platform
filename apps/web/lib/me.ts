import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { SESSION_COOKIE, readSessionValue } from "./session";
import { inTenant, maybeTenantId } from "./db";
import { getUser, type Role } from "@lumina/engine/auth/users";

/** The signed-in person. The shared "lumina" sign-in counts as an admin but has no name of its own. */
export type Me =
  | { kind: "shared"; name: null; role: "ADMIN" }
  | { kind: "user"; id: string; username: string; name: string; role: Role };

/** null if not signed in, turned off, or the password changed since this device signed in. */
export const me = cache(async (): Promise<Me | null> => {
  const who = await readSessionValue((await cookies()).get(SESSION_COOKIE)?.value);
  if (!who) return null;
  if (who.kind === "shared") return { kind: "shared", name: null, role: "ADMIN" };
  if (!(await maybeTenantId())) return null;
  const u = await inTenant((tx, t) => getUser(tx, t, who.username));
  if (!u || u.disabled_at || !u.has_password) return null;
  if (u.password_set_at && new Date(u.password_set_at).getTime() > who.issuedAtMs + 1000) return null;
  return { kind: "user", id: u.id, username: u.username, name: u.display_name, role: u.role };
});

/**
 * The name recorded on a decision. Someone signed in as themselves is always recorded by their own name
 * (the form can't change it). On the shared sign-in, the name typed on the form is used.
 */
export async function whoDid(fd: FormData): Promise<string> {
  const m = await me();
  if (!m) throw new Error("Please sign in again.");
  if (m.kind === "user") return m.name;
  return String(fd.get("by") ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
}

/** For records that just need "who was signed in": the person's name, or "Shared sign-in". */
export async function signedInName(): Promise<string> {
  const m = await me();
  if (!m) throw new Error("Please sign in again.");
  return m.kind === "user" ? m.name : "Shared sign-in";
}
