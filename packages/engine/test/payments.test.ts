import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";
import { preparePayment, approvePayment, dryRun, linkPayee, savePayFrom, applyBillStatus, paymentSetting, cancelPayment, RampPayClient, billBody } from "../src/ramp/pay.js";
import { sendPayment } from "../src/ramp/pay-flow.js";

let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const V = "11111111-1111-4111-8111-111111111111";

beforeAll(async () => { db = await freshDb(); t = await newTenant(db); home = await propertyWithOwner(db, t); });
afterAll(async () => db.end());
afterEach(() => { delete process.env.RAMP_PAYMENTS_LIVE; });

function fakeRamp(calls: string[]) {
  return new RampPayClient({ clientId: "id", clientSecret: "secret", base: "https://ramp.test", fetchImpl: (async (url: string, init: any) => {
    const u = new URL(url); calls.push(`${init?.method ?? "GET"} ${u.pathname}`);
    if (u.pathname.endsWith("/token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
    if (init?.method === "POST") return new Response(JSON.stringify({ id: "22222222-2222-4222-8222-222222222222", status: "OPEN" }), { status: 200 });
    return new Response(JSON.stringify({ id: "22222222-2222-4222-8222-222222222222", status: "PAID" }), { status: 200 });
  }) as any });
}

describe("paying through Ramp", () => {
  let testId: string; let fullId: string;
  it("prepares payments once, and a test payment is capped at $5", async () => {
    await expect(tx((q) => preparePayment(q, t.tenantId, { kind: "OWNER_PAYOUT", sourceRef: "2026-12", payeeKind: "PARTY", payeeKey: home.ownerId, payeeName: "J. Smith", amountMinor: 501n, memo: "test", isTest: true }, "Shariann"))).rejects.toThrow(/at most/);
    testId = (await tx((q) => preparePayment(q, t.tenantId, { kind: "OWNER_PAYOUT", sourceRef: "test", payeeKind: "PARTY", payeeKey: home.ownerId, payeeName: "J. Smith", amountMinor: 100n, memo: "Lumina test payment", isTest: true }, "Shariann"))).id;
    const a = await tx((q) => preparePayment(q, t.tenantId, { kind: "OWNER_PAYOUT", sourceRef: "2026-12", payeeKind: "PARTY", payeeKey: home.ownerId, payeeName: "J. Smith", amountMinor: 300000n, memo: "Dec" }, "Shariann"));
    const b = await tx((q) => preparePayment(q, t.tenantId, { kind: "OWNER_PAYOUT", sourceRef: "2026-12", payeeKind: "PARTY", payeeKey: home.ownerId, payeeName: "J. Smith", amountMinor: 300000n, memo: "Dec" }, "Shariann"));
    expect(b).toEqual({ id: a.id, created: false });
    fullId = a.id;
  });

  it("the dry run lists everything that stops a payment, and nothing is sent while live sending is off", async () => {
    const d = await tx((q) => dryRun(q, t.tenantId, testId, "Shariann"));
    expect(d.stops.join(" | ")).toMatch(/isn't linked.*Ramp Bill Pay account.*Not approved.*Live sending is off/);
    await tx((q) => linkPayee(q, t.tenantId, { payeeKind: "PARTY", payeeKey: home.ownerId, vendorId: V, vendorName: "J. Smith", accountId: "acct-1", accountLabel: "Chase …1234", contactId: "contact-1" }, "Shariann"));
    await tx((q) => savePayFrom(q, t.tenantId, { entityId: "ent-1", trust: { id: "src-trust", label: "Relay trust …0000" }, operating: { id: "src-op", label: "Ramp checking …1936" } }, "Shariann"));
    await tx((q) => approvePayment(q, t.tenantId, testId, "Shariann"));
    const d2 = await tx((q) => dryRun(q, t.tenantId, testId, "Shariann"));
    expect(d2.stops).toEqual(["Live sending is off (RAMP_PAYMENTS_LIVE is not on). This is a preview only."]);
    expect(d2.request).toMatchObject({ vendor_id: V, entity_id: "ent-1", payment_method: "ACH", line_items: [{ amount: 1 }], payment_details: { source_bank_account_id: "src-trust", vendor_account_id: "acct-1" } });
    const calls: string[] = [];
    await expect(sendPayment(db, t.tenantId, testId, "Shariann", fakeRamp(calls))).rejects.toThrow(/Live sending is off/);
    expect(calls).toEqual([]);
  });

  it("full payments wait for the test; owner payouts can't exceed trust money; second approver over $25k", async () => {
    process.env.RAMP_PAYMENTS_LIVE = "on";
    await tx((q) => approvePayment(q, t.tenantId, fullId, "Shariann"));
    const d = await tx((q) => dryRun(q, t.tenantId, fullId, "Shariann"));
    expect(d.stops.join(" | ")).toMatch(/More than the \$0.00.*first payment through Ramp must be one test payment/);
    const big = (await tx((q) => preparePayment(q, t.tenantId, { kind: "BILL", sourceRef: "bill-1", payeeKind: "VENDOR", payeeKey: "v1", payeeName: "Pools", amountMinor: 3_000_000n, memo: "Bill" }, "Shariann"))).id;
    expect((await tx((q) => approvePayment(q, t.tenantId, big, "Shariann"))).waitingForSecond).toBe(false); // no two-person amount set
    await expect(tx((q) => approvePayment(q, t.tenantId, fullId, "Shariann"))).rejects.toThrow(/can't be approved again/);
    await tx((q) => cancelPayment(q, t.tenantId, big, "test", "Shariann"));
  });

  it("the test payment is sent once, and when Ramp shows it paid, full payments open", async () => {
    process.env.RAMP_PAYMENTS_LIVE = "on";
    const calls: string[] = [];
    const client = fakeRamp(calls);
    await expect(sendPayment(db, t.tenantId, testId, "Ramya", client)).rejects.toThrow(/Only a person who approved/);
    const r = await sendPayment(db, t.tenantId, testId, "Shariann", client);
    expect(r.billId).toBe("22222222-2222-4222-8222-222222222222");
    expect(calls).toEqual(["POST /developer/v1/token", "POST /developer/v1/bills"]);
    await expect(sendPayment(db, t.tenantId, testId, "Shariann", client)).rejects.toThrow(/sent/);
    const bill = await client.bill("22222222-2222-4222-8222-222222222222");
    await tx((q) => applyBillStatus(q, t.tenantId, testId, bill));
    expect((await tx((q) => paymentSetting(q, t.tenantId))).test_passed_at).not.toBeNull();
    const d = await tx((q) => dryRun(q, t.tenantId, fullId, "Shariann"));
    expect(d.stops.some((s) => /test payment/.test(s))).toBe(false);
  });

  it("only allowlisted Ramp paths can be called", async () => {
    await expect(fakeRamp([]).call("POST", "/developer/v1/transfers", {})).rejects.toThrow(/Refusing/);
    expect(billBody({ id: "abc", amount_minor: "12345", memo: "m", pay_from: "OPERATING" }, null, { operating_source_id: "op" }).line_items[0]!.amount).toBe(123.45);
  });
});
