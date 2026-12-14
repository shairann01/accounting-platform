import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";
import {
  addUser, ensureTeam, makeSetupToken, userForSetupToken, redeemSetupToken, checkSignIn, changePassword, setTurnedOff, listUsers, passwordProblem,
} from "../src/auth/users.js";
import team from "../../../config/lumina-team.json" with { type: "json" };

let db: pg.Pool; let t: TenantHandles;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);

beforeAll(async () => { db = await freshDb(); t = await newTenant(db); });
afterAll(async () => db.end());

describe("personal sign-ins", () => {
  it("adds the configured team once, waiting for passwords", async () => {
    await tx((q) => ensureTeam(q, t.tenantId, team.people as any));
    await tx((q) => ensureTeam(q, t.tenantId, team.people as any));
    const users = await tx((q) => listUsers(q, t.tenantId));
    expect(users.map((u) => u.username).sort()).toEqual(["ramya", "shariann"]);
    expect(users.every((u) => !u.has_password)).toBe(true);
  });

  it("refuses the shared username and duplicates", async () => {
    await expect(tx((q) => addUser(q, t.tenantId, { username: "Lumina", name: "X", role: "MEMBER" }, "test", ["lumina"]))).rejects.toThrow(/shared/);
    await expect(tx((q) => addUser(q, t.tenantId, { username: "ramya", name: "R2", role: "MEMBER" }, "test"))).rejects.toThrow(/already/);
    await expect(tx((q) => addUser(q, t.tenantId, { username: "a b!", name: "R2", role: "MEMBER" }, "test"))).rejects.toThrow(/letters/);
  });

  it("lets a person set their own password from a one-time link, then sign in", async () => {
    const ramya = (await tx((q) => listUsers(q, t.tenantId))).find((u) => u.username === "ramya")!;
    const old = await tx((q) => makeSetupToken(q, t.tenantId, ramya.id));
    const token = await tx((q) => makeSetupToken(q, t.tenantId, ramya.id));
    expect(await tx((q) => userForSetupToken(q, t.tenantId, old))).toBeNull(); // a new link replaces the old one
    await expect(tx((q) => redeemSetupToken(q, t.tenantId, token, "short"))).rejects.toThrow(/10 characters/);
    await tx((q) => redeemSetupToken(q, t.tenantId, token, "blue harbor lanterns"));
    await expect(tx((q) => redeemSetupToken(q, t.tenantId, token, "another long phrase"))).rejects.toThrow(/expired|used/);
    expect((await tx((q) => checkSignIn(q, t.tenantId, " Ramya ", "blue harbor lanterns")))?.display_name).toBe("Ramya");
    expect(await tx((q) => checkSignIn(q, t.tenantId, "ramya", "wrong password here"))).toBeNull();
    expect(await tx((q) => checkSignIn(q, t.tenantId, "nobody", "blue harbor lanterns"))).toBeNull();
    const stored = (await db.query("SELECT password_hash FROM app_user WHERE username='ramya'")).rows[0].password_hash;
    expect(stored).not.toContain("blue");
  });

  it("expires setup links after 7 days", async () => {
    const sh = (await tx((q) => listUsers(q, t.tenantId))).find((u) => u.username === "shariann")!;
    const token = await tx((q) => makeSetupToken(q, t.tenantId, sh.id, new Date("2026-12-01T00:00:00Z")));
    expect(await tx((q) => userForSetupToken(q, t.tenantId, token, new Date("2026-12-07T00:00:00Z")))).not.toBeNull();
    expect(await tx((q) => userForSetupToken(q, t.tenantId, token, new Date("2026-12-09T00:00:00Z")))).toBeNull();
  });

  it("changes a password only with the current one, and turned-off people can't sign in", async () => {
    await expect(tx((q) => changePassword(q, t.tenantId, "ramya", "nope nope nope", "green valley morning"))).rejects.toThrow(/current/);
    await tx((q) => changePassword(q, t.tenantId, "ramya", "blue harbor lanterns", "green valley morning"));
    const ramya = (await tx((q) => listUsers(q, t.tenantId))).find((u) => u.username === "ramya")!;
    await tx((q) => setTurnedOff(q, t.tenantId, ramya.id, true, "Shariann Carlo"));
    expect(await tx((q) => checkSignIn(q, t.tenantId, "ramya", "green valley morning"))).toBeNull();
    await tx((q) => setTurnedOff(q, t.tenantId, ramya.id, false, "Shariann Carlo"));
    expect(await tx((q) => checkSignIn(q, t.tenantId, "ramya", "green valley morning"))).not.toBeNull();
  });

  it("rejects weak passwords in plain English", () => {
    expect(passwordProblem("ramya-secret-1", "ramya")).toMatch(/username/);
    expect(passwordProblem("1234567890")).toMatch(/guess/);
    expect(passwordProblem("a long enough phrase")).toBeNull();
  });
});
