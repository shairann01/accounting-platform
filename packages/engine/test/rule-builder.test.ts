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
import { sortBankLine, retireRule, listRules, saveRule, rulePreview, undoBankLine, deleteRule, enableRule, changeHistory } from "../src/bank/rules.js";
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
    $2,000.00           $1,850.00        +$200.00 -$350.00
      Name                                                         Date               Status                Amount                Balance
${row("Ace Plumbing 2041", "Dec 20, 2026", "-$100.00", "$1,850.00")}${row("STRIPE TRANSFER 77", "Dec 8, 2026", "+$200.00", "$1,950.00")}${row("Ace Plumbing 1187", "Dec 4, 2026", "-$250.00", "$1,750.00")}`;

let db: pg.Pool; let t: TenantHandles; let home: Awaited<ReturnType<typeof propertyWithOwner>>; let home2: Awaited<ReturnType<typeof propertyWithOwner>>;
const tx = <T>(fn: (tx: any) => Promise<T>) => withTenant(db, t.tenantId, fn);
const post = () => tx((q) => postTrustFromBank(q, t.tenantId, t.legalEntityId, { today: "2026-12-14" }));
const bal = (code: string) => tx(async (q) => BigInt((await q.query(
  `SELECT coalesce(sum(l.amount_minor),0)::bigint AS a FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id WHERE l.tenant_id=$1 AND a.code=$2`,
  [t.tenantId, code])).rows[0].a));
const unsorted = () => tx((q) => unsortedTrustLines(q, t.tenantId));

const OWNER2 = 100000n;
beforeAll(async () => {
  db = await freshDb(); t = await newTenant(db);
  home = await propertyWithOwner(db, t);
  home2 = await propertyWithOwner(db, t, "Second Home");
  await tx(async (q) => {
    await recordOperatingModel(q, t.tenantId, { propertyId: home.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    await recordOperatingModel(q, t.tenantId, { propertyId: home2.propertyId, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    await recordFinancialAccounts(q, t.tenantId, t.legalEntityId, [{ label: "Trust", last4: "0000", instrument: "CHECKING", purpose: "TRUST", sourceNote: "t", lumina: true }]);
    await setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01");
    // The second owner has money of their own to be charged against: an owner's balance never goes below zero.
    await saveOpeningBalances(q, t.tenantId, t.legalEntityId, { trustBankMinor: 100000n + OWNER2, owed: [{ propertyId: home.propertyId, partyId: home.ownerId, amountMinor: 100000n }, { propertyId: home2.propertyId, partyId: home2.ownerId, amountMinor: OWNER2 }] }, "test");
  });
  await importRelayStatement(db, t.tenantId, parseRelayStatement(DEC), { fileName: "dec.pdf" });
  await post();
});
afterAll(async () => db.end());


const owed = (party: string) => tx(async (q) => BigInt((await q.query(
  `SELECT coalesce(-sum(l.amount_minor),0)::bigint AS a FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id WHERE l.tenant_id=$1 AND a.code='T2100' AND l.party_id=$2`,
  [t.tenantId, party])).rows[0].a));

describe("rules people build themselves", () => {
  it("a 'contains' rule with an amount range and a 50/50 split sorts the lines it fits", async () => {
    const p = await tx((q) => rulePreview(q, t.tenantId, { match_text: "plumbing", match_mode: "CONTAINS", direction: "OUT", amount_min_minor: "20000", amount_max_minor: null, financial_account_id: null }));
    expect(p.count).toBe(1); // only the $250 one is over $200
    const r = await tx((q) => saveRule(q, t.tenantId, { matchMode: "CONTAINS", matchText: "plumbing", treatment: "HOME_EXPENSE", amountMinMinor: 20000n,
      splits: [{ propertyId: home.propertyId, bps: 5000 }, { propertyId: home2.propertyId, bps: 5000 }], name: "Ace plumbing, shared" }, "Shariann"));
    expect(r.fits).toBe(1);
    await post();
    expect(await owed(home.ownerId)).toBe(100000n - 12500n);
    expect(await owed(home2.ownerId)).toBe(OWNER2 - 12500n);
    expect((await unsorted()).map((l: any) => l.description)).toEqual(["Ace Plumbing 2041"]);
    await expect(tx((q) => saveRule(q, t.tenantId, { matchMode: "CONTAINS", matchText: "plumbing", treatment: "HOME_EXPENSE",
      splits: [{ propertyId: home.propertyId, bps: 5000 }, { propertyId: home2.propertyId, bps: 4000 }] }, "x"))).rejects.toThrow(/100%/);
  });

  it("editing saves a new version, turning off and deleting work, and every change is logged", async () => {
    const old = (await tx((q) => listRules(q, t.tenantId)))[0]!;
    const edited = await tx((q) => saveRule(q, t.tenantId, { id: old.id, matchMode: "CONTAINS", matchText: "plumbing", treatment: "HOME_EXPENSE", propertyId: home2.propertyId }, "Ramya"));
    expect(edited.fits).toBe(2);
    await post();
    expect(await owed(home.ownerId)).toBe(100000n);
    expect(await owed(home2.ownerId)).toBe(OWNER2 - 35000n);
    let rules = await tx((q) => listRules(q, t.tenantId, { includeOff: true }));
    expect(rules.map((r: any) => r.id)).toEqual([edited.id]); // the replaced version isn't listed
    await tx((q) => retireRule(q, t.tenantId, edited.id, "Ramya"));
    rules = await tx((q) => listRules(q, t.tenantId, { includeOff: true }));
    expect(rules[0]).toMatchObject({ off: true, uses: 0 });
    await tx((q) => enableRule(q, t.tenantId, edited.id, "Ramya"));
    await tx((q) => deleteRule(q, t.tenantId, edited.id, "Ramya"));
    expect(await tx((q) => listRules(q, t.tenantId, { includeOff: true }))).toHaveLength(0);
    const h = await tx((q) => changeHistory(q, t.tenantId, "bank_rule", edited.id));
    expect(h.map((x: any) => `${x.action} by ${x.by_name}`)).toEqual(["deleted by Ramya", "turned on by Ramya", "turned off by Ramya", "edited by Ramya"]);
  });

  it("a person can split one line by dollars, and take their answer back", async () => {
    const line = (await unsorted()).find((l: any) => l.description === "Ace Plumbing 1187")!;
    await expect(tx((q) => sortBankLine(q, t.tenantId, { bankTransactionId: line.id, treatment: "HOME_EXPENSE", remember: false, by: "x",
      splits: [{ propertyId: home.propertyId, amountMinor: "10000" }, { propertyId: home2.propertyId, amountMinor: "10000" }] }))).rejects.toThrow(/adds up/);
    await tx((q) => sortBankLine(q, t.tenantId, { bankTransactionId: line.id, treatment: "HOME_EXPENSE", remember: false, by: "Shariann", note: "Both units",
      splits: [{ propertyId: home.propertyId, amountMinor: "20000" }, { propertyId: home2.propertyId, amountMinor: "5000" }] }));
    await post();
    expect(await owed(home.ownerId)).toBe(80000n);
    expect(await owed(home2.ownerId)).toBe(OWNER2 - 5000n);
    await tx((q) => undoBankLine(q, t.tenantId, line.id, "Shariann"));
    await post();
    expect(await owed(home.ownerId)).toBe(100000n);
    expect((await unsorted()).length).toBe(2);
    // $350 has left trust and only $200 came in unsorted: until someone says what the bills were, the books are flagged as short.
    expect((await tx((q) => checkInvariants(q, t.tenantId))).map((v: any) => [v.invariant, BigInt(v.detail.balance)])).toEqual([["trust_suspense_not_debit", 15000n]]);
  });
});
