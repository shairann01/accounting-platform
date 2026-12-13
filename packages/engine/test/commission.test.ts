import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { applyCommissions, termsForReservation } from "../src/identity/terms.js";
import { computeCustodialSplit } from "../src/rules/reservation.js";
import { termsFromPreset } from "../src/rules/terms.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

const facts = (c: Record<string, bigint>, fee: bigint) => ({
  reservationId: "r", propertyId: "p", currency: "USD", checkIn: "2027-01-02", checkOut: "2027-01-05",
  components: c, otaHostFee: fee, expectedPayout: Object.values(c).reduce((a, b) => a + b, 0n) - fee,
});

describe("Lumina's commission types", () => {
  const stay = facts({ rent: 100000n, cleaning_fee: 20000n, pet_fee: 10000n }, 13000n); // 10% channel fee
  it("after platform fees: owner's lines less their channel fee share, cleaning stays Lumina's", () => {
    const s = computeCustodialSplit(stay, termsFromPreset("AFTER_PLATFORM_FEES", 2000));
    // owner lines 1,100.00 less 110.00 fee share = 990.00 × 20%
    expect(s.commission).toBe(19800n);
    expect(s.ownerNet).toBe(110000n - 11000n - 19800n);
  });
  it("accommodation only: accommodation before the channel fee", () => {
    const s = computeCustodialSplit(stay, termsFromPreset("ACCOMMODATION_ONLY", 2000));
    expect(s.commission).toBe(20000n);
  });
});

describe("choosing the rate by booked date", () => {
  let db: pg.Pool; let t: TenantHandles; let propertyId: string;
  beforeAll(async () => {
    db = await freshDb(); t = await newTenant(db);
    ({ propertyId } = await propertyWithOwner(db, t));
    await withTenant(db, t.tenantId, async (tx) => {
      await recordOperatingModel(tx, t.tenantId, { propertyId, model: "CUSTODIAL", validFrom: "2025-01-01", userName: "t" });
      await applyCommissions(tx, t.tenantId, { "12 Ocean Dr": [{ type: "AFTER_PLATFORM_FEES", ratePct: 20 }, { type: "AFTER_PLATFORM_FEES", ratePct: 25, bookedFrom: "2026-03-01" }] }, "t");
    });
  });
  afterAll(async () => db.end());
  const rate = (bookedOn: string | null) => withTenant(db, t.tenantId, async (tx) =>
    (await termsForReservation(tx, t.tenantId, { propertyId, checkIn: "2027-02-01", bookedOn }))?.terms.commission.rateBps ?? null);
  it("uses 20% for bookings made before March 1, 2026 and 25% from then on", async () => {
    expect(await rate("2026-02-28")).toBe(2000);
    expect(await rate("2026-03-01")).toBe(2500);
    expect(await rate(null)).toBeNull(); // unknown booked date: never guessed
  });
  it("re-applying the fee sheet adds nothing", async () => {
    const r = await withTenant(db, t.tenantId, (tx) => applyCommissions(tx, t.tenantId, { "12 Ocean Dr": [{ type: "AFTER_PLATFORM_FEES", ratePct: 20 }, { type: "AFTER_PLATFORM_FEES", ratePct: 25, bookedFrom: "2026-03-01" }] }, "t"));
    expect(r.unchanged).toEqual(["12 Ocean Dr"]);
  });
});
