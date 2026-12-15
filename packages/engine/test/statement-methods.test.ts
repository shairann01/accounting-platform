import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { newId } from "../src/db/ids.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { applyStatementMethods, termsForReservation } from "../src/identity/terms.js";
import { setBooksStart } from "../src/golive/opening.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";
import { computeCustodialSplit } from "../src/rules/reservation.js";
import { parseTerms } from "../src/rules/terms.js";
import { addStatementLine, removeStatementLine, staysForStatement, commissionAdjustment, setStayCollection, getStatement } from "../src/reports/statements.js";

const facts = (components: Record<string, bigint>, fee: bigint, tax = 0n) => {
  const gross = Object.values(components).reduce((a, v) => a + v, 0n);
  return { reservationId: "r", propertyId: "p", currency: "USD", checkIn: "2026-11-24", checkOut: "2026-11-28", components, otaHostFee: fee, taxesInPayout: tax, expectedPayout: gross - fee + tax };
};
const pdfTerms = (over: any = {}) => parseTerms({
  commission: { rateBps: 2000, basis: ["rent"], netOfOtaFee: true, feeOnBasis: "FULL", ...over.commission },
  componentBeneficiary: { inspection_management_fee: "MANAGER", ...over.componentBeneficiary }, otaHostFeeBorneBy: over.otaHostFeeBorneBy ?? "OWNER" });

describe("November PDF methods in the fee engine", () => {
  it("FULL takes the whole host fee off the fare (224 2nd St: 20% of $5,159.93)", () => {
    const f = facts({ rent: 624400n, cleaning_fee: 60000n, inspection_management_fee: 15000n }, 108407n, 95816n);
    const s = computeCustodialSplit(f, pdfTerms());
    expect(s.commission).toBe(103199n);
    expect((s.explanation as any).commission.base).toBe("515993");
    // the owner gets the guest cleaning fee and bears the whole fee
    expect(s.ownerNet).toBe(624400n + 60000n - 108407n - 103199n);
    const allocated = computeCustodialSplit(f, pdfTerms({ commission: { feeOnBasis: "ALLOCATED" } }));
    expect(allocated.commission).toBeGreaterThan(s.commission);
  });
  it("FOLLOWS_COMPONENT keeps the fee share on Lumina's fees off the owner (Moonstone)", () => {
    const f = facts({ rent: 172500n, cleaning_fee: 30000n, inspection_fee: 10000n }, 32938n);
    const s = computeCustodialSplit(f, pdfTerms({ otaHostFeeBorneBy: "FOLLOWS_COMPONENT", componentBeneficiary: { inspection_fee: "MANAGER" }, commission: { rateBps: 2500 } }));
    expect((s.explanation as any).commission.lessOtaFee).toBe(String(32938n - 1550n));
  });
  it("a negative Airbnb adjustment carries no fee and doesn't stop the split", () => {
    const f = facts({ rent: 323400n, cleaning_fee: 62000n, ota_resolution_adjustment: -97020n }, 59737n);
    const s = computeCustodialSplit(f, pdfTerms({ commission: { rateBps: 1800, basis: ["rent", "cleaning_fee"] }, otaHostFeeBorneBy: "FOLLOWS_COMPONENT" }));
    expect(s.components.find((c) => c.component === "ota_resolution_adjustment")!.otaFee).toBe(0n);
    expect((s.explanation as any).commission.base).toBe(String(323400n + 62000n - 59737n));
  });
});

describe("statement-level commission off owner-paid lines", () => {
  let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>;
  const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
  beforeAll(async () => {
    db = await freshDb(); t = await newTenant(db);
    home = await propertyWithOwner(db, t, "224 Test St");
    await tx(async (q) => {
      await recordOperatingModel(q, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
      await setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01");
      const methods = { "224 Test St": { versions: [{ ratePct: 20 }], terms: { commission: { basis: ["rent"], netOfOtaFee: true, feeOnBasis: "FULL", lessChargeSections: ["CARE"] }, componentBeneficiary: { inspection_management_fee: "MANAGER" }, otaHostFeeBorneBy: "OWNER", cleaningCostPerStayMinor: 60000 } } };
      expect((await applyStatementMethods(q, t.tenantId, methods, "test")).added).toEqual(["224 Test St"]);
      expect((await applyStatementMethods(q, t.tenantId, methods, "test")).unchanged).toEqual(["224 Test St"]);
      const raw = newId(), res = newId();
      await q.query(`INSERT INTO raw_object (tenant_id, id, provider, object_type, provider_object_id, version, sha256, payload, fetched_at, source_channel)
        VALUES ($1,$2,'fixture','reservation',$3,1,'\\x00','{}',now(),'api')`, [t.tenantId, raw, res]);
      await q.query(`INSERT INTO reservation (tenant_id, id, property_id, provider, provider_reservation_id, confirmation_code, channel, check_in, check_out, nights, status, currency, current_version)
        VALUES ($1,$2,$3,'fixture',$4,'HMDEC','airbnb','2026-12-05','2026-12-09',4,'confirmed','USD',1)`, [t.tenantId, res, home.propertyId, res]);
      await q.query(`INSERT INTO reservation_version (tenant_id, reservation_id, version, raw_object_id, captured_at, status, check_in, check_out, components, expected_payout_minor)
        VALUES ($1,$2,1,$3,now(),'confirmed','2026-12-05','2026-12-09',$4,$5)`, [t.tenantId, res, raw,
        JSON.stringify({ components: { rent: "624400", cleaning_fee: "60000", inspection_management_fee: "15000" }, otaHostFee: "108407", taxesInPayout: "95816" }), 624400 + 60000 + 15000 - 108407 + 95816]);
    });
  });
  afterAll(async () => db.end());

  it("uses the new terms and suggests the flat cleaning cost", async () => {
    const t1 = await tx((q) => termsForReservation(q, t.tenantId, { propertyId: home.propertyId, checkIn: "2026-12-05", bookedOn: null }));
    expect(t1!.terms.commission.lessChargeSections).toEqual(["CARE"]);
    const stays = await tx((q) => staysForStatement(q, t.tenantId, home.propertyId, "2026-12"));
    expect(stays).toHaveLength(1);
    expect(stays[0]!.commission).toBe(103199n);
    expect(stays[0]!.cleaningCostPerStay).toBe(60000n);
  });

  it("a care line lowers the commission on the statement and in the books; removing it undoes that", async () => {
    const stays = await tx((q) => staysForStatement(q, t.tenantId, home.propertyId, "2026-12"));
    expect(commissionAdjustment(stays, [{ section: "CARE", amount_minor: 139167n }])!.reductionMinor).toBe(103199n - 75365n);
    const line = await tx((q) => addStatementLine(q, t.tenantId, t.legalEntityId, { propertyId: home.propertyId, monthKey: "2026-12", section: "CARE", label: "Target supplies", amountMinor: 139167n, on: "2026-12-07" }, "Ramya"));
    const posted = async () => (await tx<any>((q) => q.query(`SELECT a.code, sum(l.amount_minor)::bigint AS amt FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
        JOIN journal_entry e ON e.tenant_id=l.tenant_id AND e.id=l.entry_id WHERE l.tenant_id=$1 AND e.stream_key=$2 GROUP BY 1 ORDER BY 1`, [t.tenantId, `statement-commission:${home.propertyId}:2026-12`]))).rows
      .map((r: any) => `${r.code} ${r.amt}`);
    expect(await posted()).toEqual(["O1300 -27834", "O4000 27834", "T2100 -27834", "T2300 27834"]);
    await tx((q) => removeStatementLine(q, t.tenantId, t.legalEntityId, line.id, "Ramya"));
    expect(await posted()).toEqual(["O1300 0", "O4000 0", "T2100 0", "T2300 0"]);
  });

  it("a direct stay the owner was paid for shows for information only", async () => {
    const res = newId(), raw = newId();
    await tx(async (q) => {
      await q.query(`INSERT INTO raw_object (tenant_id, id, provider, object_type, provider_object_id, version, sha256, payload, fetched_at, source_channel)
        VALUES ($1,$2,'fixture','reservation',$3,1,'\\x01','{}',now(),'api')`, [t.tenantId, raw, res]);
      await q.query(`INSERT INTO reservation (tenant_id, id, property_id, provider, provider_reservation_id, confirmation_code, channel, check_in, check_out, nights, status, currency, current_version)
        VALUES ($1,$2,$3,'fixture',$4,'DIR1','direct','2026-12-12','2026-12-15',3,'confirmed','USD',1)`, [t.tenantId, res, home.propertyId, res]);
      await q.query(`INSERT INTO reservation_version (tenant_id, reservation_id, version, raw_object_id, captured_at, status, check_in, check_out, components, expected_payout_minor)
        VALUES ($1,$2,1,$3,now(),'confirmed','2026-12-12','2026-12-15',$4,187050)`, [t.tenantId, res, raw, JSON.stringify({ components: { rent: "187050" }, otaHostFee: "0" })]);
    });
    let s = (await tx((q) => staysForStatement(q, t.tenantId, home.propertyId, "2026-12"))).find((x) => x.reservationId === res)!;
    expect(s.payout).toBe(187050n);
    await expect(tx((q) => setStayCollection(q, t.tenantId, home.reservationId, "OWNER", "x"))).rejects.toThrow(/Airbnb/);
    await tx((q) => setStayCollection(q, t.tenantId, res, "OWNER", "Shariann", "owner was paid"));
    s = (await tx((q) => staysForStatement(q, t.tenantId, home.propertyId, "2026-12"))).find((x) => x.reservationId === res)!;
    expect(s).toMatchObject({ ownerCollected: true, payout: 0n, commission: 0n, ownerNet: 0n, luminaNet: 0n, ownerGross: 187050n });
    const st = await tx((q) => getStatement(q, t.tenantId, home.propertyId, "2026-12"));
    expect(st.history[0].action).toBe("marked a stay as paid to the owner directly");
    await tx((q) => setStayCollection(q, t.tenantId, res, "LUMINA", "Shariann"));
    s = (await tx((q) => staysForStatement(q, t.tenantId, home.propertyId, "2026-12"))).find((x) => x.reservationId === res)!;
    expect(s.ownerCollected).toBe(false);
  });
});
