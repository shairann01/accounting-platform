import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, appCredentials, verifySessionValue } from "./lib/session";

/**
 * Sign-in gate until real user accounts exist (SECURITY.md). Unsigned visitors are sent to /login.
 * If APP_USER / APP_PASSWORD are not set, the app refuses every request rather than run open.
 */
const PUBLIC_PATHS = new Set(["/login", "/api/login", "/api/logout", "/welcome", "/api/welcome", "/api/r"]);

export async function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
  // The scheduler's endpoint checks its own secret (CRON_SECRET) instead of the sign-in.
  if (path === "/api/cron/daily") return NextResponse.next();
  if (!appCredentials()) return new NextResponse("App sign-in is not configured (APP_USER / APP_PASSWORD missing)", { status: 503 });
  if (PUBLIC_PATHS.has(path) || path.startsWith("/r/")) return NextResponse.next(); // /r/<token>: one-time receipt links for phones
  if (await verifySessionValue(req.cookies.get(SESSION_COOKIE)?.value)) return NextResponse.next();
  if (path.startsWith("/api/")) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = path === "/" ? "" : `?next=${encodeURIComponent(path + req.nextUrl.search)}`;
  return NextResponse.redirect(url);
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
