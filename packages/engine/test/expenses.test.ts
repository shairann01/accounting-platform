import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { setBooksStart, saveOpeningBalances } from "../src/golive/opening.js";
import { checkInvariants } from "../src/ledger/invariants.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";
import { addExpense, codeExpense, approveExpense, voidExpense, parseCardFile, importCardFile, merchantKey, suggestVendorName, getExpense, attachReceipt, makeReceiptLink, submitReceiptLink } from "../src/expenses/expenses.js";
import { setMarkup, createWorkOrder, postWorkOrder, workOrderDetail, listCharges, addManualCharge } from "../src/expenses/charges.js";
import { ownerBillingCheck, dismissFinding } from "../src/expenses/billing-check.js";

let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>; let lease: Awaited<ReturnType<typeof propertyWithOwner>>;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const bal = (code: string, party?: string) => tx(async (q) => BigInt((await q.query(
  `SELECT coalesce(sum(l.amount_minor),0)::bigint AS a FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
    WHERE l.tenant_id=$1 AND a.code=$2 AND ($3::uuid IS NULL OR l.party_id=$3)`, [t.tenantId, code, party ?? null])).rows[0].a));
const today = new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  home = await propertyWithOwner(db, t, "Lake Cabin");
  lease = await propertyWithOwner(db, t, "City Loft");
  await tx(async (q) => {
    await recordOperatingModel(q, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    await recordOperatingModel(q, t.tenantId, { propertyId: lease.propertyId, model: "ARBITRAGE", validFrom: "2026-01-01", userName: "test" });
    await setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01");
    await setMarkup(q, t.tenantId, null, 1000, "2026-01-01", "test"); // 10% default
  });
});
afterAll(async () => db.end());

describe("expenses and owner charges", () => {
  it("tidies merchant names", () => {
    expect(merchantKey("HOMEDEPOT #4471 SAN JOSE")).toBe("HOMEDEPOT SAN JOSE");
    expect(suggestVendorName("SQ *BLUE WAVE POOLS")).toBe("Blue Wave Pools");
  });

  it("codes, learns a rule, approves and bills the owner with markup", async () => {
    const e = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-05", merchant: "HOME DEPOT #4471", amountMinor: 8640n, paidFrom: "LUMINA_CARD", cardLast4: "1234" }, "Ramya")))!;
    expect((await tx((q) => getExpense(q, t.tenantId, e.id))).status).toBe("NEEDS_CODING");
    await expect(tx((q) => codeExpense(q, t.tenantId, e.id, { vendorName: "The Home Depot", category: "REPAIRS", splits: [{ propertyId: home.propertyId, amountMinor: 8000n, ownerBillable: true }] }, "Ramya"))).rejects.toThrow(/add up/);
    await expect(tx((q) => codeExpense(q, t.tenantId, e.id, { vendorName: "X", category: "REPAIRS", splits: [{ propertyId: lease.propertyId, amountMinor: 8640n, ownerBillable: true }] }, "Ramya"))).rejects.toThrow(/leases/);
    const r = await tx((q) => codeExpense(q, t.tenantId, e.id, { vendorName: "The Home Depot", category: "REPAIRS", remember: true, splits: [{ propertyId: home.propertyId, amountMinor: 8640n, ownerBillable: true }] }, "Ramya"));
    expect(r.matchText).toBe("HOME DEPOT");
    expect((await tx((q) => getExpense(q, t.tenantId, e.id))).status).toBe("NEEDS_RECEIPT");
    await tx((q) => attachReceipt(q, t.tenantId, e.id, { name: "r.jpg", mime: "image/jpeg", bytes: Buffer.from("fakejpeg") }, "Ramya"));
    expect((await tx((q) => approveExpense(q, t.tenantId, t.legalEntityId, e.id, "Shariann"))).charges).toBe(1);
    const ch = await tx((q) => listCharges(q, t.tenantId, { propertyId: home.propertyId }));
    expect(ch).toHaveLength(1);
    expect(BigInt(ch[0].total_minor)).toBe(8640n + 864n);
    expect(await bal("T2100", home.ownerId)).toBe(0n); // no owner money in trust yet: never borrowed from other owners
    expect(await bal("O1500", home.ownerId)).toBe(9504n); // so Lumina covers it as an advance the owner owes
    expect(await bal("O4200")).toBe(-864n);
    expect(await bal("O6200")).toBe(0n); // cost recovered
    expect(await bal("O2010")).toBe(-8640n);
    expect((await tx((q) => checkInvariants(q, t.tenantId))).filter((x: any) => !x.ok)).toEqual([]);
  });

  it("applies the learned rule to the next purchase", async () => {
    const e = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-09", merchant: "HOME DEPOT #9902", amountMinor: 2150n, paidFrom: "LUMINA_CARD" }, "Ramya")))!;
    expect(e.ruled).toBe(true);
    const g = await tx((q) => getExpense(q, t.tenantId, e.id));
    expect(g.vendor).toBe("The Home Depot");
    expect(g.splits[0].property_id).toBe(home.propertyId);
    expect(g.splits[0].owner_billable).toBe(true);
    expect(g.status).toBe("READY"); // under $75, no receipt needed
  });

  it("phone receipt link adds the receipt and home once", async () => {
    const e = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-10", merchant: "ACE HARDWARE", amountMinor: 12000n, paidFrom: "LUMINA_CARD" }, "Shariann")))!;
    const token = await tx((q) => makeReceiptLink(q, t.tenantId, e.id));
    await tx((q) => submitReceiptLink(q, t.tenantId, token, { file: { name: "a.png", mime: "image/png", bytes: Buffer.from("png") }, propertyId: home.propertyId, note: "faucet", name: "Luis" }));
    const g = await tx((q) => getExpense(q, t.tenantId, e.id));
    expect(g.has_receipt).toBe(true);
    expect(g.splits[0].property_id).toBe(home.propertyId);
    await expect(tx((q) => submitReceiptLink(q, t.tenantId, token, { file: null, propertyId: null, note: null, name: "x" }))).rejects.toThrow(/expired|used/);
  });

  it("work orders bill labor plus marked-up materials once, and the check catches problems", async () => {
    const wo = await tx((q) => createWorkOrder(q, t.tenantId, { propertyId: home.propertyId, title: "Replace disposal", laborMinutes: 90, laborRateMinor: 6500n }, "Shariann"));
    const e = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-11", merchant: "LOWES #1", amountMinor: 8640n, paidFrom: "LUMINA_CARD" }, "Luis")))!;
    await tx((q) => codeExpense(q, t.tenantId, e.id, { vendorName: "Lowe's", category: "REPAIRS", splits: [{ propertyId: home.propertyId, amountMinor: 8640n, ownerBillable: true, workOrderId: wo.id }] }, "Luis"));
    await expect(tx((q) => postWorkOrder(q, t.tenantId, t.legalEntityId, wo.id, "Shariann"))).rejects.toThrow(/date the work/);
    await tx((q) => q.query("UPDATE work_order SET done_on='2026-12-11' WHERE id=$1", [wo.id]));
    await expect(tx((q) => postWorkOrder(q, t.tenantId, t.legalEntityId, wo.id, "Shariann"))).rejects.toThrow(/waiting for approval/);
    await tx((q) => q.query("UPDATE expense SET no_receipt_reason='test' WHERE id=$1", [e.id]));
    expect((await tx((q) => approveExpense(q, t.tenantId, t.legalEntityId, e.id, "Shariann"))).charges).toBe(0); // billed via the work order
    const d = await tx((q) => workOrderDetail(q, t.tenantId, wo.id));
    expect(d!.preview).toMatchObject({ cost: 8640n, markup: 864n, labor: 9750n, total: 19254n });
    await tx((q) => postWorkOrder(q, t.tenantId, t.legalEntityId, wo.id, "Shariann"));
    expect((await tx((q) => postWorkOrder(q, t.tenantId, t.legalEntityId, wo.id, "Shariann"))).replaced).toBe(false);
    expect(await bal("O4210")).toBe(-9750n);

    // A duplicate charge and an unbilled company-cost line show up in the check.
    await tx((q) => addManualCharge(q, t.tenantId, t.legalEntityId, { propertyId: home.propertyId, description: "Disposal again", amountMinor: 8640n }, "Shariann"));
    const c = await tx((q) => ownerBillingCheck(q, t.tenantId, "2026-12-01", "2027-01-01", "2026-12-20"));
    const kinds = c.open.map((f) => f.key.split(":")[0]);
    expect(kinds).toContain("dup");
    const dup = c.open.find((f) => f.key.startsWith("dup:"))!;
    await tx((q) => dismissFinding(q, t.tenantId, dup.key, "different job", "Shariann"));
    const c2 = await tx((q) => ownerBillingCheck(q, t.tenantId, "2026-12-01", "2027-01-01", "2026-12-20"));
    expect(c2.open.some((f) => f.key === dup.key)).toBe(false);
    expect(c2.okayed.some((f) => f.key === dup.key)).toBe(true);
    expect((await tx((q) => checkInvariants(q, t.tenantId))).filter((x: any) => !x.ok)).toEqual([]);
  });

  it("voiding an expense reverses its posting and its owner charge", async () => {
    const e = (await tx((q) => addExpense(q, t.tenantId, { spentOn: "2026-12-12", merchant: "POOL SUPPLY CO #22", amountMinor: 5000n, paidFrom: "LUMINA_BANK" }, "Shariann")))!;
    await tx((q) => codeExpense(q, t.tenantId, e.id, { vendorName: "Pool Supply Co", category: "LANDSCAPING_POOL", splits: [{ propertyId: home.propertyId, amountMinor: 5000n, ownerBillable: true }] }, "Shariann"));
    await tx((q) => approveExpense(q, t.tenantId, t.legalEntityId, e.id, "Shariann"));
    const before = await bal("O1500", home.ownerId);
    await tx((q) => voidExpense(q, t.tenantId, t.legalEntityId, e.id, "wrong card", "Shariann"));
    expect(await bal("O1500", home.ownerId)).toBe(before - 5500n);
    expect(await bal("O1000")).toBe(0n);
  });

  it("charges an owner's money in trust when they have it", async () => {
    const other = await propertyWithOwner(db, t, "Bay House");
    await tx(async (q) => {
      await recordOperatingModel(q, t.tenantId, { propertyId: other.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
      await saveOpeningBalances(q, t.tenantId, t.legalEntityId, { trustBankMinor: 20000n, owed: [{ propertyId: other.propertyId, partyId: other.ownerId, amountMinor: 20000n }] }, "test");
    });
    await tx((q) => addManualCharge(q, t.tenantId, t.legalEntityId, { propertyId: other.propertyId, description: "Light bulbs", amountMinor: 25000n }, "Shariann"));
    expect(await bal("T2100", other.ownerId)).toBe(0n); // the $200 they had is used
    expect(await bal("O1500", other.ownerId)).toBe(5000n); // the other $50 is an advance
    expect((await tx((q) => checkInvariants(q, t.tenantId))).filter((x: any) => !x.ok)).toEqual([]);
  });

  it("reads card files in either sign, skips card payments and repeats", async () => {
    const chase = `Transaction Date,Post Date,Description,Category,Type,Amount\n12/05/2026,12/06/2026,TARGET 00012,Shopping,Sale,-45.10\n12/06/2026,12/07/2026,PAYMENT THANK YOU,,Payment,500.00\n12/07/2026,12/08/2026,TARGET 00012,Shopping,Return,12.00\n11/20/2026,11/21/2026,OLD,Shopping,Sale,-9.00\n`;
    const p = parseCardFile(chase);
    expect(p.rows.map((r) => [r.merchant, r.amountMinor])).toEqual([["TARGET 00012", 4510n], ["TARGET 00012", -1200n], ["OLD", 900n]]);
    const ramp = `Date,Merchant,Amount,Card Last 4\n2026-12-05,Amazon,19.99,4821\n`;
    expect(parseCardFile(ramp).rows[0]).toMatchObject({ amountMinor: 1999n, cardLast4: "4821" });
    const a = await tx((q) => importCardFile(q, t.tenantId, chase, "LUMINA_CARD", "Shariann", "2026-12-01"));
    expect(a).toMatchObject({ added: 2, before: 1, skipped: 1 });
    const b = await tx((q) => importCardFile(q, t.tenantId, chase, "LUMINA_CARD", "Shariann", "2026-12-01"));
    expect(b).toMatchObject({ added: 0, already: 2 });
  });
});
