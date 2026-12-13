import { NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_DAYS, checkCredentials, createSessionValue, safeNextPath } from "../../../lib/session";

export async function POST(req: Request) {
  const form = await req.formData();
  const user = String(form.get("username") ?? "");
  const pass = String(form.get("password") ?? "");
  const next = safeNextPath(String(form.get("next") ?? ""));
  const base = new URL(req.url);
  if (!checkCredentials(user, pass)) {
    await new Promise((r) => setTimeout(r, 600)); // slow down guessing
    const back = new URL("/login", base);
    back.searchParams.set("error", "1");
    if (next !== "/") back.searchParams.set("next", next);
    console.warn("sign-in: wrong username or password");
    return NextResponse.redirect(back, 303);
  }
  const res = NextResponse.redirect(new URL(next, base), 303);
  res.cookies.set(SESSION_COOKIE, await createSessionValue(), {
    httpOnly: true,
    secure: base.protocol === "https:",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_DAYS * 24 * 3600,
  });
  return res;
}
