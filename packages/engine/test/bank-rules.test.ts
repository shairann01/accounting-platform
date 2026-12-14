import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { parseRelayStatement } from "../src/bank/relay-statement.js";
import { importRelayStatement } from "../src/bank/import.js";
import { recordFinancialAccounts } from "../src/airbnb/import.js";
import { parseAirbnbExport } from "../src/airbnb/csv.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { setBooksStart, saveOpeningBalances } from "../src/golive/opening.js";
import { postTrustFromBank, unsortedTrustLines } from "../src/ledger/trust-month.js";
import { sortBankLine, retireRule, listRules, matchText } from "../src/bank/rules.js";
import { seedStatements } from "../src/jobs/seed-files.js";
import { checkInvariants } from "../src/ledger/invariants.js";
import airbnbSeed from "../../../config/seed/airbnb-2026.json" with { type: "json" };
import type { TenantHandles } from "../src/tenant/bootstrap.js";

const row = (name: string, date: string, amt: string, bal: string) =>
  `               ${name.padEnd(52)}${date.padEnd(19)}Settled               ${amt.padEnd(22)}${bal}\n               ACH\n`;
const DEC = `Lumina Trust Account   Account Statement
Account Number: XXXXXX-0000
                                       Lumina Holdings LLC | Dec 1 - Dec 31, 2026
    SUMMARY
    Opening Balance     Closing Balance    Deposits            Withdrawals
    $1,000.00           $850.00          +$200.00 -$350.00
      Name                                                         Date               Status                Amount                Balance
${row("Ace Plumbing 2041", "Dec 20, 2026", "-$100.00", "$850.00")}${row("STRIPE TRANSFER 77", "Dec 8, 2026", "+$200.00", "$950.00")}${row("Ace Plumbing 1187", "Dec 4, 2026", "-$250.00", "$750.00")}`;

let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const post = () => tx((q) => postTrustFromBank(q, t.tenantId, t.legalEntityId, { today: "2026-12-14" }));
const bal = (code: string) => tx(async (q) => BigInt((await q.query(
  `SELECT coalesce(sum(l.amount_minor),0)::bigint AS a FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id WHERE l.tenant_id=$1 AND a.code=$2`,
  [t.tenantId, code])).rows[0].a));
const unsorted = () => tx((q) => unsortedTrustLines(q, t.tenantId));

beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  home = await propertyWithOwner(db, t);
  await tx(async (q) => {
    await recordOperatingModel(q, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    await recordFinancialAccounts(q, t.tenantId, t.legalEntityId, [{ label: "Trust", last4: "0000", instrument: "CHECKING", purpose: "TRUST", sourceNote: "t", lumina: true }]);
    await setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01");
    await saveOpeningBalances(q, t.tenantId, t.legalEntityId, { trustBankMinor: 100000n, owed: [{ propertyId: home.propertyId, partyId: home.ownerId, amountMinor: 100000n }] }, "test");
  });
  await importRelayStatement(db, t.tenantId, parseRelayStatement(DEC), { fileName: "dec.pdf" });
  await post();
});
afterAll(async () => db.end());

describe("sorting trust bank lines and learning rules", () => {
  it("ignores numbers when matching descriptions", () => {
    expect(matchText("Ace Plumbing 2041")).toBe(matchText("Ace  plumbing 1187"));
    expect(matchText("J. Smith (1234)")).toBe("J SMITH");
  });

  it("lists lines it couldn't explain, but not Stripe booking money", async () => {
    expect((await unsorted()).map((l: any) => l.description)).toEqual(["Ace Plumbing 1187", "Ace Plumbing 2041"]);
    expect(await bal("T2900")).toBe(-20000n + 35000n); // Stripe $200 in, plumbing $350 out, both in suspense for now
  });

  it("a person's answer posts the line and teaches a rule that sorts the next one", async () => {
    const first = (await unsorted())[0]!;
    const r = await tx((q) => sortBankLine(q, t.tenantId, { bankTransactionId: first.id, treatment: "HOME_EXPENSE", propertyId: home.propertyId, remember: true, by: "Shariann" }));
    expect(r).toMatchObject({ matchText: "ACE PLUMBING #", alsoApplies: 1 });
    await post();
    expect(await unsorted()).toEqual([]);
    expect(await bal("T2100")).toBe(-100000n + 35000n); // owner's $1,000 owed less both plumbing bills
    expect(await bal("T2900")).toBe(-20000n);           // only the Stripe money waits for its stays
    expect(await tx((q) => checkInvariants(q, t.tenantId))).toEqual([]);
    const rules = await tx((q) => listRules(q, t.tenantId));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ direction: "OUT", treatment: "HOME_EXPENSE", uses: 1, created_by: "Shariann" });
  });

  it("rejects a choice that doesn't fit the direction of the money", async () => {
    const stripe = await tx(async (q) => (await q.query("SELECT id FROM bank_transaction WHERE description LIKE 'STRIPE%'")).rows[0].id);
    await expect(tx((q) => sortBankLine(q, t.tenantId, { bankTransactionId: stripe, treatment: "OWNER_PAYMENT", partyId: home.ownerId, remember: false, by: "x" })))
      .rejects.toThrow(/money coming in|money going out/);
  });

  it("turning a rule off sends the lines it sorted back, but keeps the person's own answer", async () => {
    const rule = (await tx((q) => listRules(q, t.tenantId)))[0]!;
    await tx((q) => retireRule(q, t.tenantId, rule.id, "Shariann"));
    await post();
    expect((await unsorted()).map((l: any) => l.description)).toEqual(["Ace Plumbing 2041"]);
    expect(await bal("T2100")).toBe(-100000n + 25000n);
  });
});

describe("files the person already gave us", () => {
  it("has the November statement closing at $55,258.83, with October before it", () => {
    const st = seedStatements();
    expect(st.map((s) => [s.accountLast4, s.periodStart, s.periodEnd])).toEqual([["0000", "2026-10-01", "2026-10-31"], ["0000", "2026-11-01", "2026-11-30"]]);
    expect(st[1]!.closingMinor).toBe(5525883n);
    expect(st[1]!.openingMinor).toBe(st[0]!.closingMinor);
  });
  it("keeps the Airbnb history readable without the guest columns", () => {
    expect(airbnbSeed.csv.split("\n")[0]).not.toMatch(/Guest|Contact/);
    const p = parseAirbnbExport(airbnbSeed.csv);
    expect(p.payouts.length).toBeGreaterThan(100);
  });
});
