import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { syncGuesty } from "../src/guesty/sync.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { operatingModelOn } from "../src/identity/registry.js";
import { listingA, owners, airbnbReservation } from "./fixtures/guesty.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

let db: pg.Pool; let t: TenantHandles; let propertyId: string;
beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  await syncGuesty(db, t, { async *listings() { yield listingA; }, async *reservations() { yield airbnbReservation(); }, async owners() { return owners; } });
  propertyId = (await withTenant(db, t.tenantId, (tx) => tx.query("SELECT id FROM property LIMIT 1"))).rows[0].id;
});
afterAll(async () => db.end());

describe("setting how a home works", () => {
  it("records the model, closes the problem, and keeps history on change", async () => {
    await withTenant(db, t.tenantId, (tx) => recordOperatingModel(tx, t.tenantId, { propertyId, model: "CUSTODIAL", validFrom: "2025-01-15", userName: "shariann" }));
    await withTenant(db, t.tenantId, async (tx) => {
      expect((await operatingModelOn(tx, t.tenantId, propertyId, "2026-06-01"))?.model).toBe("CUSTODIAL");
      expect((await tx.query("SELECT count(*)::int n FROM exception WHERE kind='operating_model_missing' AND status='OPEN'")).rows[0].n).toBe(0);
    });
    await withTenant(db, t.tenantId, (tx) => recordOperatingModel(tx, t.tenantId, { propertyId, model: "ARBITRAGE", validFrom: "2026-07-01", userName: "shariann" }));
    await withTenant(db, t.tenantId, async (tx) => {
      expect((await operatingModelOn(tx, t.tenantId, propertyId, "2026-06-30"))?.model).toBe("CUSTODIAL");
      expect((await operatingModelOn(tx, t.tenantId, propertyId, "2026-07-01"))?.model).toBe("ARBITRAGE");
    });
  });
  it("refuses a change that would rewrite a later setting", async () => {
    await expect(withTenant(db, t.tenantId, (tx) => recordOperatingModel(tx, t.tenantId, { propertyId, model: "NON_CUSTODIAL_SPLIT", validFrom: "2026-03-01", userName: "x" })))
      .rejects.toThrow(/later date/);
  });
  it("cannot change anything except the end date of a setting", async () => {
    await expect(withTenant(db, t.tenantId, (tx) => tx.query("UPDATE management_agreement SET operating_model='ARBITRAGE'"))).rejects.toThrow(/permission denied/);
  });
});

describe("applying the person's answers", () => {
  it("applies once, never rewrites, flags managed homes without an owner, and silences excluded homes", async () => {
    const { applyOperatingModels, checkPropertySetup } = await import("../src/identity/operating-model.js");
    const db2 = await freshDb(); const t2 = await newTenant(db2);
    const { listingB, listingC } = await import("./fixtures/guesty.js");
    await syncGuesty(db2, t2, { async *listings() { yield listingA; yield listingB; yield { ...listingC, active: true }; }, async *reservations() {}, async owners() { return owners; } });
    const r = await withTenant(db2, t2.tenantId, (tx) => applyOperatingModels(tx, t2.tenantId, { "Ocean Dr": "ARBITRAGE", "Desert Loft": "CUSTODIAL", "Twin Pines": "EXCLUDED", "Nowhere": "ARBITRAGE" }, "shariann"));
    expect(r).toEqual({ applied: ["Ocean Dr", "Desert Loft", "Twin Pines"], alreadySet: [], unknown: ["Nowhere"] });
    const again = await withTenant(db2, t2.tenantId, (tx) => applyOperatingModels(tx, t2.tenantId, { "Ocean Dr": "CUSTODIAL" }, "x"));
    expect(again.alreadySet).toEqual(["Ocean Dr"]);
    await withTenant(db2, t2.tenantId, async (tx) => {
      expect(await checkPropertySetup(tx, t2.tenantId)).toBe(1); // Desert Loft has no owner
      const open = (await tx.query("SELECT kind FROM exception e JOIN property p ON p.id=e.property_id WHERE e.status='OPEN' AND p.display_name='Twin Pines'")).rows;
      expect(open).toEqual([]);
    });
    await db2.end();
  });
});
