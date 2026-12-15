import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { newId } from "../src/db/ids.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { setBooksStart } from "../src/golive/opening.js";
import { checkInvariants } from "../src/ledger/invariants.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";
import { addExpense, codeExpense, approveExpense, getExpense, voidExpense } from "../src/expenses/expenses.js";
import { addManualCharge } from "../src/expenses/charges.js";
import { setTwoPeopleOver } from "../src/payables/approvals.js";
import { markPaid, listBills, listReimbursements, undoPaid } from "../src/payables/settle.js";
import { setCleaningRate, createRun, approveRun, markRunPaid, voidRun, runDetail, turnovers } from "../src/payables/cleaning.js";
import { uninvoiced, createInvoice, markInvoicePaid, voidInvoice } from "../src/payables/cohost.js";

let db: pg.Pool; let t: TenantHandles;
let home: Awaited<ReturnType<typeof propertyWithOwner>>; let other: Awaited<ReturnType<typeof propertyWithOwner>>; let cohost: Awaited<ReturnType<typeof propertyWithOwner>>;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const bal = (code: string, party?: string) => tx(async (q) => BigInt((await q.query(
  `SELECT coalesce(sum(l.amount_minor),0)::bigint AS a FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
    WHERE l.tenant_id=$1 AND a.code=$2 AND ($3::uuid IS NULL OR l.party_id=$3)`, [t.tenantId, code, party ?? null])).rows[0].a));
const clean = async () => expect((await tx((q) => checkInvariants(q, t.tenantId))).filter((x: any) => !x.ok)).toEqual([]);
const stay = (propertyId: string, checkOut: string) => tx(async (q) => {
  const id = newId();
  await q.query(`INSERT INTO reservation (tenant_id, id, property_id, provider, provider_reservation_id, confirmation_code, channel, check_in, check_out, nights, status, currency, current_version)
                 VALUES ($1,$2,$3,'fixture',$4,'HMTEST','airbnb',$5::date - 3,$5,3,'confirmed','USD',1)`, [t.tenantId, id, propertyId, id, checkOut]);
  return id;
});
const today = new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  home = await propertyWithOwner(db, t, "Lake Cabin");
  other = await propertyWithOwner(db, t, "City Loft");
  cohost = await propertyWithOwner(db, t, "Prairie House");
  await tx(async (q) => {
    await recordOperatingModel(q, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    await recordOperatingModel(q, t.tenantId, { propertyId: other.propertyId, model: "ARBITRAGE", validFrom: "2026-01-01", userName: "test" });
    await recordOperatingModel(q, t.tenantId, { propertyId: cohost.propertyId, model: "NON_CUSTODIAL_SPLIT", validFrom: "2026-01-01", userName: "test" });
    await setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01");
  });
});
afterAll(async () => db.end());

describe("bills, reimbursements, two-person approval", () => {
  it("a bill over the two-person amount needs a second, different person, then gets marked paid", async () => {
    await tx((q) => setTwoPeopleOver(q, t.tenantId, 50000n, "Shariann"));
    const b = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-03", merchant: "Blue Wave Pools", vendorName: "Blue Wave Pools", billNo: "INV-77", dueOn: "2026-12-17",
      amountMinor: 60000n, paidFrom: "BILL", source: "BILL", note: "December service" }, "Ramya")))!;
    await expect(tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-03", merchant: "Blue Wave Pools", vendorName: "blue wave pools", billNo: "INV-77", amountMinor: 60000n, paidFrom: "BILL", source: "BILL" }, "Ramya")))
      .rejects.toThrow(/already in/);
    await tx((q) => codeExpense(q, t.tenantId, b.id, { vendorName: "Blue Wave Pools", category: "LANDSCAPING_POOL", splits: [{ propertyId: other.propertyId, amountMinor: 60000n, ownerBillable: false }] }, "Ramya"));
    await tx((q) => q.query(`UPDATE expense SET no_receipt_reason='emailed invoice' WHERE tenant_id=$1 AND id=$2`, [t.tenantId, b.id]));
    expect((await tx((q) => approveExpense(q, t.tenantId, t.legalEntityId, b.id, "Ramya"))).waiting).toBe(true);
    expect((await tx((q) => getExpense(q, t.tenantId, b.id))).status).toBe("NEEDS_2ND");
    expect(await bal("O2000")).toBe(0n); // nothing booked on one approval
    await expect(tx((q) => approveExpense(q, t.tenantId, t.legalEntityId, b.id, "Ramya"))).rejects.toThrow(/different person/);
    await tx((q) => approveExpense(q, t.tenantId, t.legalEntityId, b.id, "Shariann"));
    expect(await bal("O2000")).toBe(-60000n);
    const bills = await tx((q) => listBills(q, t.tenantId, "2026-12-20"));
    expect(bills[0].stage).toBe("TO_PAY");
    expect(bills[0].overdue).toBe(true);
    await expect(tx((q) => markPaid(q, t.tenantId, t.legalEntityId, [b.id], "2099-01-01", null, "Shariann"))).rejects.toThrow(/future/);
    await tx((q) => markPaid(q, t.tenantId, t.legalEntityId, [b.id], today, "Relay ACH 5521", "Shariann"));
    expect(await bal("O2000")).toBe(0n);
    expect(await bal("O1000")).toBe(-60000n);
    await expect(tx((q) => voidExpense(q, t.tenantId, t.legalEntityId, b.id, "oops", "Shariann"))).rejects.toThrow(/Undo the payment/);
    await tx((q) => undoPaid(q, t.tenantId, t.legalEntityId, b.id));
    expect(await bal("O1000")).toBe(0n);
    await tx((q) => markPaid(q, t.tenantId, t.legalEntityId, [b.id], today, null, "Shariann"));
    await clean();
  });

  it("a teammate's own-money purchase is owed back to them until marked repaid", async () => {
    await expect(tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-04", merchant: "TARGET", amountMinor: 4000n, paidFrom: "TEAM" }, "Luis"))).rejects.toThrow(/who paid/);
    const e = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-04", merchant: "TARGET", amountMinor: 4000n, paidFrom: "TEAM", paidFor: "Luis" }, "Luis")))!;
    await tx((q) => codeExpense(q, t.tenantId, e.id, { vendorName: "Target", category: "SUPPLIES", splits: [{ propertyId: null, amountMinor: 4000n, ownerBillable: false }] }, "Luis"));
    await tx((q) => approveExpense(q, t.tenantId, t.legalEntityId, e.id, "Shariann"));
    expect(await bal("O2020")).toBe(-4000n);
    const r = await tx((q) => listReimbursements(q, t.tenantId));
    expect(r.find((p) => p.name === "Luis")!.owed).toBe(4000n);
    await tx((q) => markPaid(q, t.tenantId, t.legalEntityId, [e.id], today, "Zelle", "Shariann"));
    expect(await bal("O2020")).toBe(0n);
    expect((await tx((q) => listReimbursements(q, t.tenantId))).find((p) => p.name === "Luis")!.owed).toBe(0n);
    await clean();
  });
});

describe("cleaner pay runs", () => {
  it("pays turnovers at set rates, skips homes with no rate, and never pays a turnover twice", async () => {
    await stay(home.propertyId, "2026-12-08");
    await stay(home.propertyId, "2026-12-12");
    await stay(other.propertyId, "2026-12-09");
    await tx((q) => setCleaningRate(q, t.tenantId, home.propertyId, "Maria Lopez", 9500n, "2026-12-01", "Shariann"));
    const r = await tx((q) => createRun(q, t.tenantId, "2026-12-01", "2026-12-16", "Ramya"));
    expect(r.lines).toBe(2);
    expect(r.noRate).toEqual(["City Loft"]);
    const d = (await tx((q) => runDetail(q, t.tenantId, r.id)))!;
    expect(d.total).toBe(19000n);
    expect(d.cleaners).toEqual([{ cleaner: "Maria Lopez", count: 2, total: 19000n }]);
    expect((await tx((q) => approveRun(q, t.tenantId, t.legalEntityId, r.id, "Ramya"))).waiting).toBe(false); // under the two-person amount
    const before = await bal("O6200");
    await tx((q) => markRunPaid(q, t.tenantId, t.legalEntityId, r.id, today, "Zelle batch", "Shariann"));
    expect(await bal("O6200")).toBe(before);
    expect((await tx((q) => turnovers(q, t.tenantId, "2026-12-01", "2026-12-16"))).map((x: any) => x.home)).toEqual(["City Loft"]);
    await expect(tx((q) => voidRun(q, t.tenantId, t.legalEntityId, r.id, "x"))).rejects.toThrow(/paid/);
    await clean();
  });

  it("voiding an unpaid run frees its turnovers for a new run", async () => {
    await stay(home.propertyId, "2026-12-20");
    const r = await tx((q) => createRun(q, t.tenantId, "2026-12-17", "2026-12-31", "Ramya"));
    expect(r.lines).toBe(1);
    await tx((q) => approveRun(q, t.tenantId, t.legalEntityId, r.id, "Ramya"));
    await tx((q) => voidRun(q, t.tenantId, t.legalEntityId, r.id, "Ramya"));
    const again = await tx((q) => createRun(q, t.tenantId, "2026-12-17", "2026-12-31", "Ramya"));
    expect(again.lines).toBe(1);
    await clean();
  });
});

describe("co-host invoices", () => {
  it("bills a co-hosted owner their charges once, and books the payment", async () => {
    await tx((q) => addManualCharge(q, t.tenantId, t.legalEntityId, { propertyId: cohost.propertyId, description: "Smoke detector batteries", amountMinor: 5000n, on: "2026-12-05" }, "Shariann"));
    expect(await bal("O1200", cohost.ownerId)).toBe(5000n);
    const open = (await tx((q) => uninvoiced(q, t.tenantId, "2026-12"))).open;
    expect(open).toHaveLength(1);
    expect(open[0]!.total).toBe(5000n);
    const inv = await tx((q) => createInvoice(q, t.tenantId, t.legalEntityId, "2026-12", cohost.propertyId, cohost.ownerId, "Shariann"));
    expect(inv.number).toBe(1001);
    expect((await tx((q) => uninvoiced(q, t.tenantId, "2026-12"))).open).toHaveLength(0);
    await expect(tx((q) => createInvoice(q, t.tenantId, t.legalEntityId, "2026-12", cohost.propertyId, cohost.ownerId, "Shariann"))).rejects.toThrow(/Nothing is open/);
    await tx((q) => markInvoicePaid(q, t.tenantId, t.legalEntityId, inv.id, today, "check 1042", "Shariann"));
    expect(await bal("O1200", cohost.ownerId)).toBe(0n);
    await expect(tx((q) => voidInvoice(q, t.tenantId, t.legalEntityId, inv.id, "x"))).rejects.toThrow(/paid/);
    await clean();
  });
});
