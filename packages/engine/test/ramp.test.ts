import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { setBooksStart } from "../src/golive/opening.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";
import { addExpense } from "../src/expenses/expenses.js";
import { RampClient } from "../src/ramp/client.js";
import { syncRamp, rampStatus } from "../src/ramp/sync.js";

let db: pg.Pool; let t: TenantHandles;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const R1 = "11111111-1111-4111-8111-111111111111", RC = "22222222-2222-4222-8222-222222222222";

function fakeRamp(calls: string[], txns: any[]) {
  const f = (async (url: any, init?: any) => {
    const u = String(url); calls.push(`${init?.method ?? "GET"} ${u}`);
    const json = (b: any) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (u.endsWith("/developer/v1/token")) {
      expect(String(init.body)).toContain("scope=transactions%3Aread+receipts%3Aread");
      return json({ access_token: "tok", expires_in: 864000 });
    }
    if (u.includes("/developer/v1/transactions?")) {
      if (u.includes("start=p2")) return json({ data: txns.slice(2), page: { next: null } });
      return json({ data: txns.slice(0, 2), page: { next: "https://api.ramp.test/developer/v1/transactions?start=p2" } });
    }
    if (u.includes(`/developer/v1/receipts/${RC}`)) return json({ id: RC, receipt_url: "https://files.ramp.test/r.png" });
    if (u === "https://files.ramp.test/r.png") return new Response(Buffer.from([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  return new RampClient({ clientId: "id", clientSecret: "secret", base: "https://api.ramp.test", fetchImpl: f });
}

beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  await tx((q) => setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01"));
});
afterAll(async () => db.end());

describe("Ramp feed", () => {
  it("adds settled purchases from the books start once, links ones already typed in, and copies receipts", async () => {
    // Someone already typed in the Home Depot purchase by hand.
    await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-05", merchant: "Home Depot", amountMinor: 8640n, paidFrom: "LUMINA_CARD" }, "Ramya"));
    const txns = [
      { id: R1, amount: 41.02, currency_code: "USD", merchant_name: "Amazon", memo: "Supplies for cabin", user_transaction_time: "2026-12-03T07:40:51+00:00", state: "CLEARED", receipts: [RC], card_holder: { first_name: "Pat", last_name: "Lee" } },
      { id: "r2", amount: 86.4, merchant_name: "THE HOME DEPOT #4471", user_transaction_time: "2026-12-06T01:00:00+00:00", state: "CLEARED", receipts: [] },
      { id: "r3", amount: 10, merchant_name: "Pending Cafe", user_transaction_time: "2026-12-10T17:00:00Z", state: "PENDING" },
      { id: "r4", amount: 99, merchant_name: "Old Store", user_transaction_time: "2026-11-20T17:00:00Z", state: "CLEARED" },
      { id: "r5", amount: -12.5, merchant_name: "Amazon", user_transaction_time: "2026-12-08T17:00:00Z", state: "CLEARED" },
    ];
    const calls: string[] = [];
    const r = await syncRamp(db, t.tenantId, fakeRamp(calls, txns), new Date("2026-12-15T13:00:00Z"));
    expect(r).toMatchObject({ added: 2, matched: 1, pending: 1, before: 1, receipts: 1, seen: 5 });
    expect(calls.every((c) => c.startsWith("GET") || c.endsWith("/developer/v1/token"))).toBe(true);
    const rows = await tx(async (q) => (await q.query(`SELECT merchant, amount_minor::text AS a, source, note, receipt_id IS NOT NULL AS rc, ramp_id, spent_on::text AS d FROM expense WHERE tenant_id=$1 ORDER BY spent_on`, [t.tenantId])).rows);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ merchant: "Amazon", a: "4102", source: "RAMP", rc: true, d: "2026-12-03", note: "Supplies for cabin · Ramp card: Pat Lee" });
    expect(rows[1]).toMatchObject({ merchant: "Home Depot", source: "MANUAL", ramp_id: "r2" });
    expect(rows[2]).toMatchObject({ a: "-1250", source: "RAMP" });
    // Running again adds nothing.
    const again = await syncRamp(db, t.tenantId, fakeRamp([], txns), new Date("2026-12-16T13:00:00Z"));
    expect(again).toMatchObject({ added: 0, matched: 0, already: 3 });
    const s = await tx((q) => rampStatus(q, t.tenantId));
    expect(s.linked).toBe(3);
    expect(s.status.last_error).toBeNull();
  });

  it("refuses anything but read-only Ramp paths", async () => {
    const c = fakeRamp([], []);
    await expect(c.get("/developer/v1/reimbursements")).rejects.toThrow(/read-only/);
    await expect(c.get("https://evil.test/developer/v1/transactions")).rejects.toThrow(/another host/);
  });
});
