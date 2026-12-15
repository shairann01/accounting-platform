import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { setBooksStart } from "../src/golive/opening.js";
import { checkInvariants } from "../src/ledger/invariants.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";
import { addExpense, codeExpense, approveExpense, ensureVendor } from "../src/expenses/expenses.js";
import { setMarkup, listCharges } from "../src/expenses/charges.js";
import { addItem, locationFor, receive, use, move, count, stock } from "../src/inventory/inventory.js";
import { suggestCoding } from "../src/expenses/suggest.js";
import { lookAlikes, mergeVendors, looseKey } from "../src/expenses/vendors.js";

let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>; let lease: Awaited<ReturnType<typeof propertyWithOwner>>;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const bal = (code: string, party?: string) => tx(async (q) => BigInt((await q.query(
  `SELECT coalesce(sum(l.amount_minor),0)::bigint AS a FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
    WHERE l.tenant_id=$1 AND a.code=$2 AND ($3::uuid IS NULL OR l.party_id=$3)`, [t.tenantId, code, party ?? null])).rows[0].a));

beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  home = await propertyWithOwner(db, t, "Lake Cabin");
  lease = await propertyWithOwner(db, t, "City Loft");
  await tx(async (q) => {
    await recordOperatingModel(q, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    await recordOperatingModel(q, t.tenantId, { propertyId: lease.propertyId, model: "ARBITRAGE", validFrom: "2026-01-01", userName: "test" });
    await setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01");
    await setMarkup(q, t.tenantId, null, 1000, "2026-01-01", "test");
  });
});
afterAll(async () => db.end());

describe("inventory", () => {
  it("tracks stock by place, never below zero, and bills the owner with markup when asked", async () => {
    const id = await tx((q) => addItem(q, t.tenantId, { name: "Toilet paper (12 pack)", unitCostMinor: 1500n, reorderAt: 3 }, "Ramya"));
    await expect(tx((q) => addItem(q, t.tenantId, { name: "toilet paper 12 pack", unitCostMinor: 0n, reorderAt: 0 }, "Ramya"))).rejects.toThrow(/already/);
    const garage = await tx((q) => locationFor(q, t.tenantId, { name: "Garage" }, "Ramya"));
    const cabin = await tx((q) => locationFor(q, t.tenantId, { propertyId: home.propertyId }, "Ramya"));
    await tx((q) => receive(q, t.tenantId, { itemId: id, locationId: garage, qty: 10, unitCostMinor: 1600n }, "Ramya"));
    await tx((q) => move(q, t.tenantId, { itemId: id, fromId: garage, toId: cabin, qty: 4 }, "Ramya"));
    await expect(tx((q) => use(q, t.tenantId, t.legalEntityId, { itemId: id, propertyId: home.propertyId, qty: 5, billOwner: true }, "Ramya"))).rejects.toThrow(/Only 4/);
    const chargeId = await tx((q) => use(q, t.tenantId, t.legalEntityId, { itemId: id, propertyId: home.propertyId, qty: 2, billOwner: true }, "Ramya"));
    expect(chargeId).toBeTruthy();
    const ch = (await tx((q) => listCharges(q, t.tenantId, { propertyId: home.propertyId })))[0];
    expect(BigInt(ch.total_minor)).toBe(3200n + 320n);
    expect(await bal("O1500", home.ownerId)).toBe(3520n);
    await expect(tx((q) => use(q, t.tenantId, t.legalEntityId, { itemId: id, propertyId: lease.propertyId, qty: 1, billOwner: true }, "Ramya"))).rejects.toThrow(/Only 0|leases/);
    await tx((q) => count(q, t.tenantId, { itemId: id, locationId: garage, counted: 5 }, "Ramya")); // 6 expected, 5 counted
    const s = (await tx((q) => stock(q, t.tenantId)))[0];
    expect(s.total).toBe(7);
    expect(s.low).toBe(false);
    await tx((q) => use(q, t.tenantId, t.legalEntityId, { itemId: id, propertyId: home.propertyId, qty: 2, billOwner: false }, "Ramya"));
    await tx((q) => count(q, t.tenantId, { itemId: id, locationId: garage, counted: 1 }, "Ramya"));
    expect((await tx((q) => stock(q, t.tenantId)))[0].low).toBe(true);
    expect((await tx((q) => checkInvariants(q, t.tenantId))).filter((x: any) => !x.ok)).toEqual([]);
  });
});

describe("coding suggestions and vendor cleanup", () => {
  it("suggests what past purchases agree on, never applies it", async () => {
    for (const d of ["2026-12-02", "2026-12-04"]) {
      const e = (await tx((q) => addExpense(q, t.tenantId, { spentOn: d, merchant: "POOL PROS 221", amountMinor: 5000n, paidFrom: "LUMINA_CARD" }, "Ramya")))!;
      await tx((q) => codeExpense(q, t.tenantId, e.id, { vendorName: "Pool Pros", category: "LANDSCAPING_POOL", splits: [{ propertyId: home.propertyId, amountMinor: 5000n, ownerBillable: true }] }, "Ramya"));
      await tx((q) => approveExpense(q, t.tenantId, t.legalEntityId, e.id, "Shariann"));
    }
    const n = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-06", merchant: "POOL PROS 884", amountMinor: 5000n, paidFrom: "LUMINA_CARD" }, "Ramya")))!;
    const s = await tx((q) => suggestCoding(q, t.tenantId, n.id));
    expect(s).toMatchObject({ category: "LANDSCAPING_POOL", propertyId: home.propertyId, ownerBillable: true, agree: 2 });
    const one = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-06", merchant: "RANDOM SHOP", amountMinor: 900n, paidFrom: "LUMINA_CARD" }, "Ramya")))!;
    expect(await tx((q) => suggestCoding(q, t.tenantId, one.id))).toBeNull();
  });

  it("finds look-alike vendor names and merges them", async () => {
    expect(looseKey("A.B.C. Plumbing, LLC")).toBe(looseKey("ABC Plumbing"));
    const a = await tx((q) => ensureVendor(q, t.tenantId, "ABC Plumbing LLC", "x"));
    const b = await tx((q) => ensureVendor(q, t.tenantId, "A.B.C. Plumbing", "x"));
    const g = await tx((q) => lookAlikes(q, t.tenantId));
    expect(g.some((grp) => grp.map((v: any) => v.id).sort().join() === [a, b].sort().join())).toBe(true);
    expect(await tx((q) => mergeVendors(q, t.tenantId, a, [b], "Shariann"))).toBe(1);
    expect(await tx((q) => ensureVendor(q, t.tenantId, "A.B.C. Plumbing", "x"))).toBe(a);
    expect((await tx((q) => lookAlikes(q, t.tenantId))).length).toBe(0);
  });
});
