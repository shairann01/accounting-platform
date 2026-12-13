import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { parseRelayStatement } from "../src/bank/relay-statement.js";
import { importRelayStatement } from "../src/bank/import.js";
import { recordFinancialAccounts } from "../src/airbnb/import.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

const row = (name: string, date: string, amt: string, bal: string) =>
  `               ${name.padEnd(52)}${date.padEnd(19)}Settled               ${amt.padEnd(22)}${bal}\n               ACH\n`;
const statement = (rows: string, opening = "$1,000.00", closing = "$1,450.00", dep = "+$1,700.00", wd = "-$1,250.00") => `Lumina Trust Account   Account Statement
Account Number: XXXXXX-0000
                                       Lumina Holdings LLC | Nov 1 - Nov 30, 2026
    SUMMARY
    Opening Balance     Closing Balance    Deposits            Withdrawals
    ${opening}           ${closing}          ${dep} ${wd}
      Name                                                         Date               Status                Amount                Balance
${rows}`;
// Newest first, like Relay.
const ROWS = row("J. Smith (1234)", "Nov 20, 2026", "-$250.00", "$1,450.00")
  + row("Lumina (0490)", "Nov 15, 2026", "-$1,000.00", "$1,700.00")
  + row("AIRBNB PAYMENTS", "Nov 12, 2026", "+$1,200.00", "$2,700.00")
  + row("AIRBNB 4977", "Nov 3, 2026", "+$500.00", "$1,500.00");

describe("reading a Relay statement", () => {
  it("reads rows oldest first and proves they add up", () => {
    const s = parseRelayStatement(statement(ROWS));
    expect(s).toMatchObject({ accountLast4: "0000", periodStart: "2026-11-01", periodEnd: "2026-11-30", openingMinor: 100000n, closingMinor: 145000n });
    expect(s.txns.map((t) => [t.postedOn, t.amountMinor])).toEqual([["2026-11-03", 50000n], ["2026-11-12", 120000n], ["2026-11-15", -100000n], ["2026-11-20", -25000n]]);
  });
  it("refuses a statement whose rows don't match its summary", () => {
    expect(() => parseRelayStatement(statement(ROWS, "$1,000.00", "$1,450.00", "+$1,800.00"))).toThrow(/don't add up/);
  });
});

describe("matching the trust bank to Airbnb payouts", () => {
  let db: pg.Pool; let t: TenantHandles; let stats: any;
  beforeAll(async () => {
    db = await freshDb(); t = await newTenant(db);
    await propertyWithOwner(db, t);
    await withTenant(db, t.tenantId, async (tx) => {
      await recordFinancialAccounts(tx, t.tenantId, t.legalEntityId, [
        { label: "Trust", last4: "0000", instrument: "CHECKING", purpose: "TRUST", sourceNote: "t", lumina: true },
        { label: "Personal checking", last4: "0490", instrument: "CHECKING", purpose: "PERSONAL", sourceNote: "t" }]);
      const acct = (await tx.query("SELECT id FROM financial_account WHERE last4='0000'")).rows[0].id;
      const raw = "00000000-0000-7000-8000-000000000001";
      await tx.query(`INSERT INTO raw_object (tenant_id, id, provider, object_type, provider_object_id, version, sha256, payload, fetched_at, source_channel)
        VALUES ($1,$2,'airbnb','payout','x',1,'\\x00','{}',now(),'fixture')`, [t.tenantId, raw]);
      for (const [key, d, a, amt] of [["M-1", "2026-11-10", "2026-11-14", 120000], ["M-2", "2026-11-18", "2026-11-22", 99900]] as const) {
        await tx.query(`INSERT INTO ota_payout (tenant_id, id, provider, payout_key, payout_date, arriving_date, currency, paid_out_minor, items_total_minor, ties, destination_instrument, destination_last4, financial_account_id, raw_object_id)
          VALUES ($1, gen_random_uuid(), 'airbnb', $2, $3, $4, 'USD', $5, $5, true, 'CHECKING', '0000', $6, $7)`, [t.tenantId, key, d, a, amt, acct, raw]);
      }
    });
    stats = await importRelayStatement(db, t.tenantId, parseRelayStatement(statement(ROWS)), { fileName: "nov.pdf" });
  });
  afterAll(async () => db.end());
  const open = (kind: string) => withTenant(db, t.tenantId, async (tx) => (await tx.query("SELECT title FROM exception WHERE kind=$1 AND status='OPEN'", [kind])).rows);

  it("links the deposit to its payout and recognises owners and own accounts", async () => {
    expect(stats).toMatchObject({ transactions: 4, new: 4, payoutsMatched: 1, airbnbDepositsUnmatched: 1, payoutsNotInBank: 1, ownerPayments: 1, transfersOut: 1 });
  });
  it("flags what doesn't line up", async () => {
    expect(await open("airbnb_payout_not_in_bank")).toHaveLength(1);
    expect((await open("airbnb_deposit_not_in_export"))[0].title).toMatch(/second Airbnb account, ending 4977/);
    expect(await open("trust_transfer_to_own_account")).toHaveLength(1);
    expect(await open("trust_withdrawal_unidentified")).toHaveLength(0);
  });
  it("is safe to import again", async () => {
    const again = await importRelayStatement(db, t.tenantId, parseRelayStatement(statement(ROWS)), { fileName: "nov.pdf" });
    expect(again).toMatchObject({ new: 0, payoutsMatched: 0, problemsOpened: 0 });
  });
});
