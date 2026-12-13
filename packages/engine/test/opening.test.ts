import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { postEvent } from "../src/ledger/posting.js";
import { checkInvariants } from "../src/ledger/invariants.js";
import { setBooksStart, saveOpeningBalances, openingSummary, openingOwnerRows } from "../src/golive/opening.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>;
beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  home = await propertyWithOwner(db, t);
  await withTenant(db, t.tenantId, (tx) => recordOperatingModel(tx, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" }));
});
afterAll(async () => db.end());

const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const openKinds = () => tx(async (q) => (await q.query("SELECT kind, amount_at_risk_minor FROM exception WHERE status='OPEN' AND kind LIKE 'opening%'")).rows);

describe("starting the books on January 1, 2027", () => {
  it("refuses to post anything dated before the start", async () => {
    await tx((q) => setBooksStart(q, t.tenantId, t.legalEntityId, "2027-01-01"));
    await expect(tx((q) => postEvent(q, t.tenantId, {
      legalEntityId: t.legalEntityId, type: "test", naturalDate: "2026-12-15", subjectType: "x", subjectId: "1", idempotencyKey: "old-1",
      inputs: {}, originatingSource: "test", actor: { kind: "SYSTEM", id: "t" }, postingRule: "MANUAL",
    }, [{ book: "TRUST", account: "T1010", amountMinor: 100n }, { book: "TRUST", account: "T2900", amountMinor: -100n }]))).rejects.toThrow(/books start on 2027-01-01/);
  });
  it("lists managed homes and their owners for the opening form", async () => {
    const rows = await tx((q) => openingOwnerRows(q, t.tenantId, "2026-12-31"));
    expect(rows).toEqual([expect.objectContaining({ home: "12 Ocean Dr", owner: "J. Smith", party_id: home.ownerId })]);
  });
  it("posts the opening balances and shows a shortfall as a critical problem", async () => {
    await tx((q) => saveOpeningBalances(q, t.tenantId, t.legalEntityId, {
      trustBankMinor: 50000n, owed: [{ propertyId: home.propertyId, partyId: home.ownerId, amountMinor: 80000n }] }, "test"));
    const s = await tx((q) => openingSummary(q, t.tenantId, t.legalEntityId));
    expect(s).toMatchObject({ trustBankMinor: 50000n, owedTotalMinor: 80000n, differenceMinor: -30000n, entered: true });
    expect(await openKinds()).toEqual([{ kind: "opening_trust_shortfall", amount_at_risk_minor: 30000n }]);
    const entry = await tx(async (q) => (await q.query("SELECT kind, natural_date::text AS d FROM journal_entry")).rows);
    expect(entry).toEqual([{ kind: "OPENING", d: "2027-01-01" }]);
  });
  it("posts only the change when the numbers are corrected, and the problem follows", async () => {
    await tx((q) => saveOpeningBalances(q, t.tenantId, t.legalEntityId, {
      trustBankMinor: 80000n, owed: [{ propertyId: home.propertyId, partyId: home.ownerId, amountMinor: 80000n }] }, "test"));
    const s = await tx((q) => openingSummary(q, t.tenantId, t.legalEntityId));
    expect(s.differenceMinor).toBe(0n);
    expect(await openKinds()).toEqual([]);
    const kinds = await tx(async (q) => (await q.query("SELECT kind FROM journal_entry ORDER BY posted_at")).rows.map((r: any) => r.kind));
    expect(kinds).toEqual(["OPENING", "ADJUSTMENT"]);
    expect(await tx((q) => checkInvariants(q, t.tenantId))).toEqual([]);
  });
  it("saving the same numbers again changes nothing", async () => {
    const r = await tx((q) => saveOpeningBalances(q, t.tenantId, t.legalEntityId, {
      trustBankMinor: 80000n, owed: [{ propertyId: home.propertyId, partyId: home.ownerId, amountMinor: 80000n }] }, "test"));
    expect(r.result.status).toBe("no_change");
  });
});
