"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { cookies, headers } from "next/headers";
import { inTenant } from "@/lib/db";
import { me } from "@/lib/me";
import { SESSION_COOKIE, SESSION_DAYS, appCredentials, createSessionValue } from "@/lib/session";
import { addUser, changePassword, makeSetupToken, setTurnedOff, type Role } from "@lumina/engine/auth/users";

const back = (msg: string): never => redirect(`/team?msg=${encodeURIComponent(msg)}`);
const uuid = (v: FormDataEntryValue | null) => { const s = String(v ?? ""); if (!/^[0-9a-f-]{36}$/i.test(s)) throw new Error("bad id"); return s; };

async function admin() {
  const m = await me();
  if (!m || m.role !== "ADMIN") throw new Error("Only an admin can manage the team.");
  return { m, by: m.kind === "user" ? m.name : "Shared sign-in" };
}

export async function addPersonAction(fd: FormData) {
  const { by } = await admin();
  const role = (String(fd.get("role")) === "ADMIN" ? "ADMIN" : "MEMBER") as Role;
  let msg: string;
  try {
    const u = await inTenant((tx, t) => addUser(tx, t, { username: String(fd.get("username") ?? ""), name: String(fd.get("name") ?? ""), role }, by, [appCredentials()?.user ?? "lumina"]));
    msg = `ok:Added ${u.display_name}. Press "Make setup link" next to their name and send it to them.`;
  } catch (e: any) { msg = `err:${String(e?.message ?? e).slice(0, 160)}`; }
  revalidatePath("/team");
  back(msg);
}

export type LinkState = { link?: string; name?: string; err?: string };

/** Makes a one-time setup link (shown once, here). The person opens it and chooses their own password. */
export async function makeLinkAction(_prev: LinkState, fd: FormData): Promise<LinkState> {
  try {
    await admin();
    const id = uuid(fd.get("user"));
    const { token, name } = await inTenant(async (tx, t) => {
      const name = (await tx.query("SELECT display_name FROM app_user WHERE tenant_id=$1 AND id=$2", [t, id])).rows[0]?.display_name as string;
      return { token: await makeSetupToken(tx, t, id), name };
    });
    const h = await headers();
    const host = h.get("x-forwarded-host") ?? h.get("host") ?? "accounting-platform-eight.vercel.app";
    const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
    revalidatePath("/team");
    return { link: `${proto}://${host}/welcome?t=${token}`, name };
  } catch (e: any) { return { err: String(e?.message ?? e).slice(0, 160) }; }
}

export async function turnOffAction(fd: FormData) {
  const { m, by } = await admin();
  const id = uuid(fd.get("user"));
  const off = fd.get("off") === "1";
  if (off && m.kind === "user" && m.id === id) back("err:You can't turn yourself off.");
  await inTenant((tx, t) => setTurnedOff(tx, t, id, off, by));
  revalidatePath("/team");
  back(off ? "ok:Turned off. They're signed out everywhere and their setup link stops working." : "ok:Turned back on.");
}

export async function changeMyPasswordAction(fd: FormData) {
  const m = await me();
  if (m?.kind !== "user") back("err:The shared sign-in's password is changed in Vercel, not here.");
  const u = m as Extract<NonNullable<typeof m>, { kind: "user" }>;
  const next = String(fd.get("next") ?? "");
  if (next !== String(fd.get("next2") ?? "")) back("err:The two new passwords didn't match.");
  let msg = "ok:Password changed. Other devices you were signed in on are signed out.";
  try {
    await inTenant((tx, t) => changePassword(tx, t, u.username, String(fd.get("current") ?? ""), next));
    const secure = (await headers()).get("x-forwarded-proto") === "https";
    (await cookies()).set(SESSION_COOKIE, await createSessionValue(Date.now() + 2000, u.username), { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: SESSION_DAYS * 24 * 3600 });
  } catch (e: any) { msg = `err:${String(e?.message ?? e).slice(0, 160)}`; }
  back(msg);
}
