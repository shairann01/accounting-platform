import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Tx } from "../db/pool.js";

/**
 * Personal sign-ins for the Lumina team.
 * - Passwords are stored as scrypt hashes only. Nobody (including Claude or an admin) ever sees or types someone else's password.
 * - An admin makes a one-time setup link; the person opens it and chooses their own password. Only the link's SHA-256 is kept.
 * - People are turned off, never deleted, so the names on past decisions stay meaningful.
 */
const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const N = 16384, R = 8, P = 1, LEN = 64;
export const SETUP_LINK_DAYS = 7;

export type Role = "ADMIN" | "MEMBER";
export type AppUser = {
  id: string; username: string; display_name: string; role: Role;
  has_password: boolean; password_set_at: Date | null; setup_expires_at: Date | null;
  disabled_at: Date | null; last_sign_in_at: Date | null; created_at: Date;
};

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pw, salt, LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${h.toString("base64url")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = await scrypt(pw, Buffer.from(salt, "base64url"), want.length, { N: Number(n), r: Number(r), p: Number(p) });
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Plain-English reason a password won't do, or null. */
export function passwordProblem(pw: string, username?: string): string | null {
  if (pw.length < 10) return "Use at least 10 characters. A short phrase is easiest to remember.";
  if (pw.length > 200) return "That's too long. Use under 200 characters.";
  if (username && pw.toLowerCase().includes(username.toLowerCase())) return "Don't use your username inside your password.";
  if (/^(.)\1+$/.test(pw) || /^(0123456789|1234567890|password)/i.test(pw)) return "That one is too easy to guess.";
  return null;
}

export function cleanUsername(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, "");
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const COLS = `id, username, display_name, role, password_hash IS NOT NULL AS has_password, password_set_at, setup_expires_at, disabled_at, last_sign_in_at, created_at`;

export async function listUsers(tx: Tx, tenantId: string): Promise<AppUser[]> {
  return (await tx.query(`SELECT ${COLS} FROM app_user WHERE tenant_id=$1 ORDER BY disabled_at IS NOT NULL, role, display_name`, [tenantId])).rows;
}

export async function getUser(tx: Tx, tenantId: string, username: string): Promise<AppUser | null> {
  return (await tx.query(`SELECT ${COLS} FROM app_user WHERE tenant_id=$1 AND username=$2`, [tenantId, cleanUsername(username)])).rows[0] ?? null;
}

export async function addUser(tx: Tx, tenantId: string, u: { username: string; name: string; role: Role }, by: string, reserved: string[] = []): Promise<AppUser> {
  const username = cleanUsername(u.username);
  const name = u.name.replace(/\s+/g, " ").trim().slice(0, 60);
  if (!/^[a-z0-9_-]{2,30}$/.test(username)) throw new Error("Usernames are 2 to 30 letters or numbers, no spaces (like ramya).");
  if (reserved.map((r) => r.toLowerCase()).includes(username)) throw new Error(`"${username}" is the shared team sign-in. Pick another username.`);
  if (!name) throw new Error("Add the person's name.");
  if (u.role !== "ADMIN" && u.role !== "MEMBER") throw new Error("Pick a role.");
  const r = await tx.query(
    `INSERT INTO app_user (tenant_id, username, display_name, role, created_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, username) DO NOTHING RETURNING id`, [tenantId, username, name, u.role, by]);
  if (!r.rowCount) throw new Error(`Someone already has the username "${username}".`);
  return (await getUser(tx, tenantId, username))!;
}

/** Adds the people listed in config once; never changes or re-adds anyone already there. */
export async function ensureTeam(tx: Tx, tenantId: string, people: { username: string; name: string; role: Role }[]): Promise<void> {
  for (const p of people) {
    await tx.query(
      `INSERT INTO app_user (tenant_id, username, display_name, role, created_by) VALUES ($1,$2,$3,$4,'setup')
       ON CONFLICT (tenant_id, username) DO NOTHING`, [tenantId, cleanUsername(p.username), p.name, p.role]);
  }
}

/** A new one-time setup link token (shown once). Any earlier link for this person stops working. */
export async function makeSetupToken(tx: Tx, tenantId: string, userId: string, now = new Date()): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(now.getTime() + SETUP_LINK_DAYS * 86400_000);
  const r = await tx.query(
    `UPDATE app_user SET setup_token_hash=$3, setup_expires_at=$4 WHERE tenant_id=$1 AND id=$2 AND disabled_at IS NULL`,
    [tenantId, userId, sha(token), expires]);
  if (!r.rowCount) throw new Error("That person is turned off. Turn them back on first.");
  return token;
}

export async function userForSetupToken(tx: Tx, tenantId: string, token: string, now = new Date()): Promise<AppUser | null> {
  if (!/^[A-Za-z0-9_-]{30,60}$/.test(token)) return null;
  return (await tx.query(
    `SELECT ${COLS} FROM app_user WHERE tenant_id=$1 AND setup_token_hash=$2 AND setup_expires_at > $3 AND disabled_at IS NULL`,
    [tenantId, sha(token), now])).rows[0] ?? null;
}

/** Sets the person's own password from their setup link and uses the link up. */
export async function redeemSetupToken(tx: Tx, tenantId: string, token: string, password: string, now = new Date()): Promise<AppUser> {
  const u = await userForSetupToken(tx, tenantId, token, now);
  if (!u) throw new Error("This setup link has expired or was already used. Ask for a new one.");
  const problem = passwordProblem(password, u.username);
  if (problem) throw new Error(problem);
  await tx.query(
    `UPDATE app_user SET password_hash=$3, password_set_at=$4, setup_token_hash=NULL, setup_expires_at=NULL, last_sign_in_at=$4
      WHERE tenant_id=$1 AND id=$2`, [tenantId, u.id, await hashPassword(password), now]);
  return (await getUser(tx, tenantId, u.username))!;
}

const DUMMY = "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$" + "A".repeat(86);

/** The person if the username and password match an active sign-in, else null. Takes the same time either way. */
export async function checkSignIn(tx: Tx, tenantId: string, username: string, password: string, now = new Date()): Promise<AppUser | null> {
  const row = (await tx.query(
    `SELECT password_hash FROM app_user WHERE tenant_id=$1 AND username=$2 AND disabled_at IS NULL`, [tenantId, cleanUsername(username)])).rows[0];
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY);
  if (!row?.password_hash || !ok) return null;
  await tx.query(`UPDATE app_user SET last_sign_in_at=$3 WHERE tenant_id=$1 AND username=$2`, [tenantId, cleanUsername(username), now]);
  return getUser(tx, tenantId, username);
}

export async function changePassword(tx: Tx, tenantId: string, username: string, current: string, next: string, now = new Date()): Promise<void> {
  if (!(await checkSignIn(tx, tenantId, username, current, now))) throw new Error("Your current password didn't match.");
  const problem = passwordProblem(next, username);
  if (problem) throw new Error(problem);
  await tx.query(`UPDATE app_user SET password_hash=$3, password_set_at=$4 WHERE tenant_id=$1 AND username=$2`,
    [tenantId, cleanUsername(username), await hashPassword(next), now]);
}

export async function setTurnedOff(tx: Tx, tenantId: string, userId: string, off: boolean, by: string): Promise<void> {
  if (off) {
    const u = (await tx.query(`SELECT role FROM app_user WHERE tenant_id=$1 AND id=$2`, [tenantId, userId])).rows[0];
    if (!u) throw new Error("Person not found.");
    await tx.query(`UPDATE app_user SET disabled_at=now(), disabled_by=$3, setup_token_hash=NULL, setup_expires_at=NULL
      WHERE tenant_id=$1 AND id=$2 AND disabled_at IS NULL`, [tenantId, userId, by]);
  } else {
    await tx.query(`UPDATE app_user SET disabled_at=NULL, disabled_by=NULL WHERE tenant_id=$1 AND id=$2`, [tenantId, userId]);
  }
}
