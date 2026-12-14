import { NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_DAYS, createSessionValue } from "../../../lib/session";
import { inTenant } from "../../../lib/db";
import { redeemSetupToken } from "@lumina/engine/auth/users";

export const runtime = "nodejs";

/** A person chooses their own password from their one-time setup link, and is signed in. */
export async function POST(req: Request) {
  const form = await req.formData();
  const token = String(form.get("t") ?? "").slice(0, 80);
  const pw = String(form.get("password") ?? "");
  const pw2 = String(form.get("password2") ?? "");
  const base = new URL(req.url);
  const fail = (msg: string) => {
    const back = new URL("/welcome", base);
    back.searchParams.set("t", token);
    back.searchParams.set("error", msg);
    return NextResponse.redirect(back, 303);
  };
  if (pw !== pw2) return fail("The two passwords didn't match. Type the same one twice.");
  let username: string;
  try {
    username = (await inTenant((tx, t) => redeemSetupToken(tx, t, token, pw))).username;
  } catch (e: any) {
    return fail(String(e?.message ?? "That didn't work. Ask for a new setup link."));
  }
  const res = NextResponse.redirect(new URL("/?msg=" + encodeURIComponent("ok:You're all set. Sign in next time with your username and the password you just chose."), base), 303);
  res.cookies.set(SESSION_COOKIE, await createSessionValue(Date.now(), username), {
    httpOnly: true, secure: base.protocol === "https:", sameSite: "lax", path: "/", maxAge: SESSION_DAYS * 24 * 3600,
  });
  return res;
}
