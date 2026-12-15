import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { parseRelayStatement } from "../src/bank/relay-statement.js";
import { importRelayStatement } from "../src/bank/import.js";
import { recordFinancialAccounts } from "../src/airbnb/import.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { setBooksStart, saveOpeningBalances, moveBooksStart, openingSummary } from "../src/golive/opening.js";
import { postTrustFromBank, stayCredits } from "../src/ledger/trust-month.js";
import { checkInvariants } from "../src/ledger/invariants.js";
import type { StayMoney } from "../src/reports/owner-money.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

const row = (name: string, date: string, amt: string, bal: string) =>
  `               ${name.padEnd(52)}${date.padEnd(19)}Settled               ${amt.padEnd(22)}${bal}\n               ACH\n`;
const DEC = `Lumina Trust Account   Account Statement
Account Number: XXXXXX-0000
                                       Lumina Holdings LLC | Dec 1 - Dec 31, 2026
    SUMMARY
    Opening Balance     Closing Balance    Deposits            Withdrawals
    $1,000.00           $800.00          +$500.00 -$700.00
      Name                                                         Date               Status                Amount                Balance
${row("J. Smith (1234)", "Dec 10, 2026", "-$400.00", "$800.00")}${row("Lumina (0490)", "Dec 5, 2026", "-$300.00", "$1,200.00")}${row("AIRBNB 4977", "Dec 3, 2026", "+$500.00", "$1,500.00")}`;

let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const balances = () => tx(async (q) => Object.fromEntries((await q.query(
  `SELECT a.code, sum(l.amount_minor)::bigint AS amt FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
    WHERE l.tenant_id=$1 GROUP BY 1`, [t.tenantId])).rows.map((r: any) => [r.code, BigInt(r.amt)])));

beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  home = await propertyWithOwner(db, t);
  await tx(async (q) => {
    await recordOperatingModel(q, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    await recordFinancialAccounts(q, t.tenantId, t.legalEntityId, [
      { label: "Trust", last4: "0000", instrument: "CHECKING", purpose: "TRUST", sourceNote: "t", lumina: true },
      { label: "Personal checking", last4: "0490", instrument: "CHECKING", purpose: "PERSONAL", sourceNote: "t" }]);
    await setBooksStart(q, t.tenantId, t.legalEntityId, "2027-01-01");
    await saveOpeningBalances(q, t.tenantId, t.legalEntityId, { trustBankMinor: 90000n, owed: [{ propertyId: home.propertyId, partyId: home.ownerId, amountMinor: 30000n }] }, "test");
  });
});
afterAll(async () => db.end());

describe("moving the start of the books to December", () => {
  it("withdraws starting balances entered for the old date and asks for them again", async () => {
    const r = await tx((q) => moveBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01", "test"));
    expect(r).toMatchObject({ moved: true, from: "2027-01-01", to: "2026-12-01", openingReversed: true });
    expect((await tx((q) => openingSummary(q, t.tenantId, t.legalEntityId))).entered).toBe(false);
    const open = await tx(async (q) => (await q.query("SELECT kind FROM exception WHERE status='OPEN' AND kind LIKE 'opening%'")).rows.map((x: any) => x.kind));
    expect(open).toEqual(["opening_needs_reentry"]);
  });
});

describe("posting December's trust account", () => {
  beforeAll(async () => {
    await tx((q) => saveOpeningBalances(q, t.tenantId, t.legalEntityId, { trustBankMinor: 100000n, owed: [{ propertyId: home.propertyId, partyId: home.ownerId, amountMinor: 40000n }] }, "test"));
    await importRelayStatement(db, t.tenantId, parseRelayStatement(DEC), { fileName: "dec.pdf" });
  });
  it("posts each bank line so the books' trust cash equals the bank", async () => {
    const s = await tx((q) => postTrustFromBank(q, t.tenantId, t.legalEntityId, { today: "2026-12-14" }));
    expect(s).toMatchObject({ bankLines: 3, posted: 3 });
    const b = await balances();
    expect(b.T1010).toBe(80000n);           // $1,000 + $500 − $300 − $400 = the statement's closing $800
    expect(b.T2100 ?? 0n).toBe(0n);         // the $400 owed at Nov 30 was paid on Dec 10
    expect(b.T2300).toBe(30000n);           // Lumina took $300 it hasn't been credited with yet: visible, not hidden
    expect(b.T2900).toBe(-110000n);         // $600 unexplained at the start + the $500 second-Airbnb deposit
    // Lumina took more than it has earned so far: the trust check catches it, it isn't hidden.
    expect((await tx((q) => checkInvariants(q, t.tenantId))).map((v: any) => v.invariant)).toEqual(["trust_shortfall_due_to_operating_debit"]);
    expect(b.O1300).toBe(-30000n); expect(b.O3000).toBe(30000n);
  });
  it("is safe to run again", async () => {
    const s = await tx((q) => postTrustFromBank(q, t.tenantId, t.legalEntityId, { today: "2026-12-14" }));
    expect(s).toMatchObject({ posted: 0, unchanged: 3 });
  });
});

describe("splitting a stay's money", () => {
  const stay = (over: Partial<StayMoney> = {}): StayMoney => ({
    reservationId: "r", propertyId: "p", home: "H", photoUrl: null, model: "CUSTODIAL", channel: "airbnb", code: "X", checkIn: "2026-12-02", checkOut: "2026-12-05", nights: 3,
    payout: 100000n, taxes: 10000n, deposit: 0n, ownerGross: 0n, channelFeeOwner: 0n, commission: 0n, ownerNet: 72000n, luminaNet: 18000n, rateBps: 2000, issue: null, commissionBase: 0n, lessChargeSections: [], cleaningCostPerStay: null, ownerCollected: false,
    owners: [{ partyId: "a", name: "A", shareBps: 5000, amount: 36000n }, { partyId: "b", name: "B", shareBps: 5000, amount: 36000n }], ...over });
  it("gives owners their shares, holds the tax, and the rest is Lumina's", () => {
    const all = stayCredits(stay(), 100000n)!;
    const l = all.filter((x) => x.book === "TRUST");
    expect(all.filter((x) => x.book === "OPERATING").map((x) => [x.account, x.amountMinor])).toEqual([["O1300", 18000n], ["O4000", -18000n]]);
    expect(l.map((x) => [x.account, x.partyId ?? null, x.amountMinor])).toEqual([
      ["T2100", "a", -36000n], ["T2100", "b", -36000n], ["T2200", null, -10000n], ["T2300", null, -18000n]]);
    expect(l.reduce((s, x) => s + x.amountMinor, 0n)).toBe(-100000n);
  });
  it("won't split a stay with a problem or at a home Lumina leases", () => {
    expect(stayCredits(stay({ issue: "no terms" }), 100000n)).toBeNull();
    expect(stayCredits(stay({ model: "ARBITRAGE" }), 100000n)).toBeNull();
  });
});

import { parseRelayCsv } from "../src/bank/relay-csv.js";
describe("reading a Relay transactions CSV", () => {
  const withBal = `Date,Payee,Account #,Transaction Type,Description,Status,Amount,Currency,Balance
2026-12-10,J. Smith (1234),Checking ••0000,ACH,Owner payout,Settled,-400.00,USD,800.00
2026-12-05,Lumina (0490),Checking ••0000,Transfer,,Settled,-300.00,USD,"1,200.00"
2026-12-04,AIRBNB PAYMENTS,Checking ••0000,ACH,,Pending,99.00,USD,
2026-12-03,AIRBNB 4977,Checking ••0000,ACH,,Settled,500.00,USD,"1,500.00"
`;
  it("reads newest-first rows oldest first and proves the balances", () => {
    const s = parseRelayCsv(withBal, { accountLast4: "0000" });
    expect(s).toMatchObject({ periodStart: "2026-12-03", periodEnd: "2026-12-10", openingMinor: 100000n, closingMinor: 80000n, depositsMinor: 50000n, withdrawalsMinor: -70000n });
    expect(s.txns.map((t) => [t.postedOn, t.description, t.amountMinor, t.balanceAfterMinor])).toEqual([
      ["2026-12-03", "AIRBNB 4977", 50000n, 150000n], ["2026-12-05", "Lumina (0490)", -30000n, 120000n], ["2026-12-10", "J. Smith (1234)", -40000n, 80000n]]);
  });
  it("works out balances from the starting balance when the file has none", () => {
    const s = parseRelayCsv("Date,Name,Amount\n12/3/2026,AIRBNB 4977,$500.00\n12/5/2026,Lumina (0490),-$300.00\n", { accountLast4: "0000", openingMinor: 100000n, from: "2026-12-01" });
    expect(s).toMatchObject({ periodStart: "2026-12-01", openingMinor: 100000n, closingMinor: 120000n });
    expect(() => parseRelayCsv("Date,Name,Amount\n12/3/2026,X,1.00\n", { accountLast4: "0000" })).toThrow(/starting balance/);
  });
  it("refuses balances that don't follow, or another account", () => {
    expect(() => parseRelayCsv(withBal.replace('"1,200.00"', '"1,250.00"'), { accountLast4: "0000" })).toThrow(/doesn't follow/);
    expect(() => parseRelayCsv(withBal, { accountLast4: "0490" })).toThrow(/ending 0000/);
  });
});
