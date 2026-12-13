import { NextResponse, type NextRequest } from "next/server";

/**
 * Basic sign-in gate until real accounts exist (SECURITY.md). If APP_USER / APP_PASSWORD are not set,
 * the app refuses every request rather than run open.
 */
export function proxy(req: NextRequest) {
  // The scheduler's endpoint checks its own secret (CRON_SECRET) instead of the sign-in.
  if (req.nextUrl.pathname === "/api/cron/daily") return NextResponse.next();
  const user = process.env.APP_USER;
  const pass = process.env.APP_PASSWORD;
  if (!user || !pass) return new NextResponse("App sign-in is not configured", { status: 503 });
  const header = req.headers.get("authorization") ?? "";
  const [scheme, encoded] = header.split(" ");
  if (scheme === "Basic" && encoded) {
    const [u, ...rest] = atob(encoded).split(":");
    if (u === user && rest.join(":") === pass) return NextResponse.next();
  }
  return new NextResponse("Sign in required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Lumina"' } });
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
