import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { recordFinancialAccounts } from "../src/airbnb/import.js";
import { PlaidClient, type SyncPage } from "../src/plaid/client.js";
import { connectPlaidItem, syncPlaidItem } from "../src/plaid/sync.js";
import { seal, unseal } from "../src/plaid/secret-box.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

process.env.LUMINA_SECRET_KEY = "11".repeat(32);

/** A stand-in for Plaid's API that records every endpoint called. */
function fakePlaid(pages: SyncPage[], env: "sandbox" | "production" = "production") {
  const calls: string[] = [];
  let page = 0;
  const accounts = [
    { account_id: "acc-trust", mask: "0000", name: "Lumina Trust Account", subtype: "checking", type: "depository", balances: { current: 1450.0, available: 1450.0, iso_currency_code: "USD" } },
    { account_id: "acc-other", mask: "9999", name: "Something else", subtype: "checking", type: "depository", balances: { current: 5, available: 5, iso_currency_code: "USD" } },
  ];
  const fetchImpl = (async (url: string, init: any) => {
    const ep = new URL(url).pathname;
    calls.push(ep);
    const body = JSON.parse(init.body);
    const json = ep === "/item/public_token/exchange" ? { access_token: "access-sandbox-secret", item_id: "item-1" }
      : ep === "/accounts/get" ? { accounts, item: { institution_name: "Relay" } }
      : ep === "/accounts/balance/get" ? { accounts }
      : ep === "/transactions/sync" ? (expect(body.access_token).toBe("access-sandbox-secret"), pages[page++] ?? { added: [], modified: [], removed: [], next_cursor: "c-end", has_more: false })
      : {};
    return new Response(JSON.stringify(json), { status: 200 });
  }) as unknown as typeof fetch;
  return { client: new PlaidClient({ clientId: "id", secret: "secret", env, fetchImpl }), calls };
}

const txn = (id: string, date: string, amount: number, name: string, extra: object = {}) =>
  ({ transaction_id: id, account_id: "acc-trust", amount, iso_currency_code: "USD", date, name, merchant_name: null, pending: false, ...extra });

describe("Plaid client", () => {
  it("refuses anything that could move money", async () => {
    const { client } = fakePlaid([]);
    await expect(client.call("/transfer/create", {})).rejects.toThrow(/only read-only/);
    await expect(client.call("/payment_initiation/payment/create", {})).rejects.toThrow(/only read-only/);
  });
  it("keeps access tokens encrypted at rest", () => {
    const sealed = seal("access-sandbox-secret");
    expect(sealed.toString("utf8")).not.toContain("access-sandbox-secret");
    expect(unseal(sealed)).toBe("access-sandbox-secret");
  });
});

describe("Plaid bank feed", () => {
  let db: pg.Pool; let t: TenantHandles;
  beforeAll(async () => {
    db = await freshDb(); t = await newTenant(db);
    await propertyWithOwner(db, t);
    await withTenant(db, t.tenantId, (tx) => recordFinancialAccounts(tx, t.tenantId, t.legalEntityId, [
      { label: "Trust", last4: "0000", instrument: "CHECKING", purpose: "TRUST", sourceNote: "t", lumina: true }]));
  });
  afterAll(async () => db.end());
  const q = (sql: string) => withTenant(db, t.tenantId, async (tx) => (await tx.query(sql)).rows);

  it("connects, stores the token encrypted and maps the trust account by its last four digits", async () => {
    const { client } = fakePlaid([]);
    const r = await connectPlaidItem(db, t.tenantId, client, "public-sandbox-x", "test");
    expect(r.accounts).toHaveLength(2);
    const items = await q("SELECT access_token_enc FROM plaid_item");
    expect(Buffer.from(items[0].access_token_enc).toString("utf8")).not.toContain("access-sandbox-secret");
    const mapped = await q("SELECT account_id, financial_account_id IS NOT NULL AS mapped FROM plaid_account ORDER BY account_id");
    expect(mapped).toEqual([{ account_id: "acc-other", mapped: false }, { account_id: "acc-trust", mapped: true }]);
  });

  it("pulls posted transactions page by page, skips pending ones and recognises owners", async () => {
    const { client, calls } = fakePlaid([
      { added: [txn("t1", "2027-01-05", -1200.0, "AIRBNB PAYMENTS"), txn("t2", "2027-01-06", 250.0, "J. Smith (1234)")], modified: [], removed: [], next_cursor: "c1", has_more: true },
      { added: [txn("t3", "2027-01-07", 10, "PENDING THING", { pending: true })], modified: [], removed: [], next_cursor: "c2", has_more: false },
    ]);
    const itemId = (await q("SELECT id FROM plaid_item"))[0].id;
    const s = await syncPlaidItem(db, t.tenantId, client, itemId);
    expect(s).toMatchObject({ transactions: 2, new: 2, pendingSkipped: 1, ownerPayments: 1 });
    expect(calls.filter((c) => c === "/transactions/sync")).toHaveLength(2);
    expect(calls.every((c) => !c.includes("transfer"))).toBe(true);
    const rows = await q("SELECT posted_on::text AS d, amount_minor, counterparty_kind FROM bank_transaction ORDER BY posted_on");
    expect(rows).toEqual([{ d: "2027-01-05", amount_minor: 120000n, counterparty_kind: "AIRBNB" }, { d: "2027-01-06", amount_minor: -25000n, counterparty_kind: "OWNER" }]);
    expect((await q("SELECT cursor FROM plaid_item"))[0].cursor).toBe("c2");
  });

  it("does not duplicate a line already loaded from a statement, and reports removals", async () => {
    const acct = (await q("SELECT id FROM financial_account WHERE last4='0000'"))[0].id;
    const raw = (await q("SELECT id FROM raw_object LIMIT 1"))[0].id;
    await withTenant(db, t.tenantId, (tx) => tx.query(
      `INSERT INTO bank_transaction (tenant_id, id, financial_account_id, posted_on, description, status, amount_minor, balance_after_minor, source, raw_object_id, counterparty_kind)
       VALUES ($1, gen_random_uuid(), $2, '2027-01-09', 'STRIPE', 'Settled', 5000, 999999, 'relay_statement', $3, 'STRIPE')`, [t.tenantId, acct, raw]));
    const { client } = fakePlaid([{ added: [txn("t4", "2027-01-08", -50.0, "STRIPE")], modified: [], removed: [{ transaction_id: "t1", account_id: "acc-trust" }], next_cursor: "c3", has_more: false }]);
    const itemId = (await q("SELECT id FROM plaid_item"))[0].id;
    const s = await syncPlaidItem(db, t.tenantId, client, itemId);
    expect(s).toMatchObject({ new: 0, attachedToStatementLines: 1, removedByBank: 1 });
    expect((await q("SELECT count(*)::int AS n FROM bank_transaction WHERE amount_minor=5000"))[0].n).toBe(1);
  });
});

describe("Plaid sandbox safety", () => {
  it("never links Plaid's made-up test accounts to real ones, even when the last four digits match", async () => {
    const db = await freshDb(); const t = await newTenant(db);
    await withTenant(db, t.tenantId, (tx) => recordFinancialAccounts(tx, t.tenantId, t.legalEntityId, [
      { label: "Trust", last4: "0000", instrument: "CHECKING", purpose: "TRUST", sourceNote: "t", lumina: true }]));
    const { client } = fakePlaid([{ added: [txn("s1", "2027-01-05", -50, "AIRBNB PAYMENTS")], modified: [], removed: [], next_cursor: "c1", has_more: false }], "sandbox");
    const r = await connectPlaidItem(db, t.tenantId, client, "public-sandbox-x", "test");
    const s = await syncPlaidItem(db, t.tenantId, client, r.plaidItemId);
    expect(s).toMatchObject({ seenAtBank: 1, transactions: 0, new: 0 });
    const rows = await withTenant(db, t.tenantId, async (tx) => (await tx.query("SELECT count(*)::int AS n FROM plaid_account WHERE financial_account_id IS NOT NULL")).rows);
    expect(rows[0].n).toBe(0);
    await db.end();
  });
});
