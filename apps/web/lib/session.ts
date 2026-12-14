/**
 * Sign-in session for the internal app (replaces the browser's basic-auth pop-up).
 * The cookie holds "<expiresAtMs>.<hmac>" where hmac = HMAC-SHA256(key, user|expiresAtMs) and the key is
 * derived from APP_PASSWORD (+ LUMINA_SECRET_KEY when set), so changing the password signs everyone out.
 * Uses Web Crypto only, so it runs in the proxy and in route handlers alike.
 */
export const SESSION_COOKIE = "lumina_session";
export const SESSION_DAYS = 14;

const enc = new TextEncoder();

/** Trim stray spaces/newlines that commonly sneak in when a value is pasted into a settings screen. */
export function appCredentials(): { user: string; pass: string } | null {
  const user = process.env.APP_USER?.trim();
  const pass = process.env.APP_PASSWORD?.trim();
  return user && pass ? { user, pass } : null;
}

async function hmacHex(message: string): Promise<string> {
  const creds = appCredentials();
  if (!creds) throw new Error("App sign-in is not configured");
  const keyMaterial = `${creds.pass}\u0000${process.env.LUMINA_SECRET_KEY ?? ""}\u0000lumina-session-v1`;
  const key = await crypto.subtle.importKey("raw", enc.encode(keyMaterial), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string compare (length leak only). */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function checkCredentials(user: string, pass: string): boolean {
  const creds = appCredentials();
  if (!creds) return false;
  // Username is not secret: ignore case and surrounding spaces. Password must match exactly (after trimming ends).
  const userOk = safeEqual(user.trim().toLowerCase(), creds.user.toLowerCase());
  const passOk = safeEqual(pass.trim(), creds.pass);
  return userOk && passOk;
}

/** Who a valid session cookie belongs to: the shared team sign-in, or one person (with when they signed in). */
export type SessionWho = { kind: "shared" } | { kind: "user"; username: string; issuedAtMs: number };

const DAY_MS = 24 * 3600 * 1000;

/** Shared sign-in: "<expires>.<hmac>". Personal sign-in: "u.<username>.<expires>.<hmac>" (usernames have no dots). */
export async function createSessionValue(now = Date.now(), username?: string): Promise<string> {
  const creds = appCredentials()!;
  const expires = now + SESSION_DAYS * DAY_MS;
  if (username) return `u.${username}.${expires}.${await hmacHex(`user:${username}|${expires}`)}`;
  return `${expires}.${await hmacHex(`${creds.user.toLowerCase()}|${expires}`)}`;
}

export async function readSessionValue(value: string | undefined, now = Date.now()): Promise<SessionWho | null> {
  const creds = appCredentials();
  if (!value || !creds) return null;
  const parts = value.split(".");
  if (parts.length === 4 && parts[0] === "u") {
    const [, username, expStr, sig] = parts;
    const expires = Number(expStr);
    if (!/^[a-z0-9_-]{2,30}$/.test(username) || !Number.isFinite(expires) || expires < now || !sig) return null;
    if (!safeEqual(sig, await hmacHex(`user:${username}|${expires}`))) return null;
    return { kind: "user", username, issuedAtMs: expires - SESSION_DAYS * DAY_MS };
  }
  const [expStr, sig] = parts;
  const expires = Number(expStr);
  if (parts.length !== 2 || !Number.isFinite(expires) || expires < now || !sig) return null;
  return safeEqual(sig, await hmacHex(`${creds.user.toLowerCase()}|${expires}`)) ? { kind: "shared" } : null;
}

export async function verifySessionValue(value: string | undefined, now = Date.now()): Promise<boolean> {
  return (await readSessionValue(value, now)) !== null;
}

export function isSharedUsername(user: string): boolean {
  const creds = appCredentials();
  return !!creds && user.trim().toLowerCase() === creds.user.toLowerCase();
}

/** Only allow redirects back into this app (a path like "/bank"), never to another site. */
export function safeNextPath(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\") || next.startsWith("/login")) return "/";
  return next;
}
