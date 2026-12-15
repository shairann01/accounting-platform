import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { setBooksStart } from "../src/golive/opening.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";
import { listCharges } from "../src/expenses/charges.js";
import { addStatementLine, removeStatementLine, getStatement, finalizeStatement, reopenStatement, setStatementNote } from "../src/reports/statements.js";

let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);

beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  home = await propertyWithOwner(db, t);
  await tx(async (q) => {
    await recordOperatingModel(q, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    await setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01");
  });
});
afterAll(async () => db.end());

describe("editable owner statements", () => {
  it("before the books start, lines stay on the statement only", async () => {
    const r = await tx((q) => addStatementLine(q, t.tenantId, t.legalEntityId, { propertyId: home.propertyId, monthKey: "2026-11", section: "CARE", label: "Target supplies", amountMinor: 90660n }, "Ramya"));
    expect(r.posted).toBe(false);
    expect(await tx((q) => listCharges(q, t.tenantId, { propertyId: home.propertyId }))).toHaveLength(0);
  });

  it("in a month the books cover, an owner-pays line becomes an owner charge, and removing it voids the charge", async () => {
    const r = await tx((q) => addStatementLine(q, t.tenantId, t.legalEntityId, { propertyId: home.propertyId, monthKey: "2026-12", section: "CLEANING", label: "Deep clean", amountMinor: 45675n, on: "2026-12-10" }, "Ramya"));
    expect(r.posted).toBe(true);
    const credit = await tx((q) => addStatementLine(q, t.tenantId, t.legalEntityId, { propertyId: home.propertyId, monthKey: "2026-12", section: "UPSELL", label: "Pet fee", amountMinor: 10000n }, "Ramya"));
    expect(credit.posted).toBe(false);
    let c = await tx((q) => listCharges(q, t.tenantId, { propertyId: home.propertyId }));
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ charge_on: "2026-12-10", description: "Cleaning: Deep clean" });
    await tx((q) => removeStatementLine(q, t.tenantId, t.legalEntityId, r.id, "Shariann"));
    c = await tx((q) => listCharges(q, t.tenantId, { propertyId: home.propertyId }));
    expect(c).toHaveLength(0);
  });

  it("final locks the statement; reopening needs a reason and is logged", async () => {
    await tx((q) => setStatementNote(q, t.tenantId, home.propertyId, "2026-12", "Thanks!", "Ramya"));
    await tx((q) => finalizeStatement(q, t.tenantId, home.propertyId, "2026-12", 12345n, "Shariann"));
    await expect(tx((q) => addStatementLine(q, t.tenantId, t.legalEntityId, { propertyId: home.propertyId, monthKey: "2026-12", section: "CARE", label: "x", amountMinor: 100n }, "x"))).rejects.toThrow(/final/);
    await expect(tx((q) => reopenStatement(q, t.tenantId, home.propertyId, "2026-12", " ", "x"))).rejects.toThrow(/why/);
    await tx((q) => reopenStatement(q, t.tenantId, home.propertyId, "2026-12", "Late invoice", "Shariann"));
    const s = await tx((q) => getStatement(q, t.tenantId, home.propertyId, "2026-12"));
    expect(s.statement.status).toBe("DRAFT");
    expect(s.lines.map((l: any) => l.label)).toEqual(["Pet fee"]);
    expect(s.history.map((h: any) => `${h.by_name} ${h.action}`)).toEqual(["Shariann reopened", "Shariann marked final", "Ramya changed the note", "Shariann removed a line", "Ramya added a line", "Ramya added a line"]);
  });
});
