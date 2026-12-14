import { NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_DAYS, checkCredentials, createSessionValue, isSharedUsername, safeNextPath } from "../../../lib/session";
import { inTenant, maybeTenantId } from "../../../lib/db";
import { ensureConfiguredTeam } from "../../../lib/team";
import { checkSignIn } from "@lumina/engine/auth/users";

export const runtime = "nodejs";

/** Signs in either the shared team sign-in (APP_USER / APP_PASSWORD) or a person with their own password. */
export async function POST(req: Request) {
  const form = await req.formData();
  const user = String(form.get("username") ?? "").slice(0, 60);
  const pass = String(form.get("password") ?? "").slice(0, 200);
  const next = safeNextPath(String(form.get("next") ?? ""));
  const base = new URL(req.url);
  let personal: string | null = null;
  let ok = false;
  if (isSharedUsername(user)) ok = checkCredentials(user, pass);
  else if (await maybeTenantId()) {
    await ensureConfiguredTeam();
    const u = await inTenant((tx, t) => checkSignIn(tx, t, user, pass));
    if (u) { ok = true; personal = u.username; }
  }
  if (!ok) {
    await new Promise((r) => setTimeout(r, 600)); // slow down guessing
    const back = new URL("/login", base);
    back.searchParams.set("error", "1");
    if (next !== "/") back.searchParams.set("next", next);
    console.warn("sign-in: wrong username or password");
    return NextResponse.redirect(back, 303);
  }
  const res = NextResponse.redirect(new URL(next, base), 303);
  res.cookies.set(SESSION_COOKIE, await createSessionValue(Date.now(), personal ?? undefined), {
    httpOnly: true,
    secure: base.protocol === "https:",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_DAYS * 24 * 3600,
  });
  return res;
}
