import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { syncGuesty } from "../src/guesty/sync.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { parseAirbnbExport, parseCsv, destinationOf, plainNumber } from "../src/airbnb/csv.js";
import { identifyAirbnbListings, importAirbnbExport, recordFinancialAccounts } from "../src/airbnb/import.js";
import { listingA, owners, airbnbReservation } from "./fixtures/guesty.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

const HEADER = "Date,Arriving by date,Type,Confirmation code,Booking status,Booking date,Start date,End date,Nights,Guest,Contact,Adults,Children,Infants,Listing,Details,Reference code,Currency,Amount,Paid out,Service fee,Fast pay fee,Cleaning fee,Resort fee,Management fee,Pet fee,Gross earnings,Airbnb remitted tax,Earnings year";
const payout = (date: string, details: string, ref: string, paid: string, fastFee = "") =>
  `${date},${date},Payout,,,,,,,,,,,,,"${details}",${ref},USD,,${paid},,${fastFee},,,,,,,`;
const item = (date: string, type: string, code: string, listing: string, amount: string, details = "") =>
  `${date},,${type},${code},Past guest,10/01/2026,11/10/2026,11/14/2026,4,Jane Guestperson,+1 555 0100,2,0,0,"${listing}","${details}",,USD,${amount},,100.00,,300.00,0.00,0.00,0.00,${amount},0.00,2026`;

const CSV = [
  HEADER,
  // Managed home's money paid to a personal checking account → problem.
  payout("12/01/2026", "Transfer to Pat Example, Checking 0490 (USD)", "M-AAA", "1943.50"),
  item("12/01/2026", "Reservation", "HMTEST01", "Sunny Beach House, Ocean Dr", "1943.50"),
  // Debit card payout: fast-pay fee taken, no reference code, booking not in Guesty.
  payout("12/02/2026", "Transfer to Visa debit 7774, Pat Example", "", "485.00", "15.00"),
  item("12/02/2026", "Reservation", "HMNOPE99", "Mystery Cabin", "500.00"),
  // Unknown account and a payout that doesn't add up.
  payout("12/03/2026", "Transfer to Someone, Checking 9999 (USD)", "M-CCC", "700.00"),
  item("12/03/2026", "Resolution Payout", "HMNOPE99", "Mystery Cabin", "650.00", "Resolution payout for resolution CLA-1"),
].join("\r\n") + "\r\n";

describe("reading the Airbnb export", () => {
  it("parses quoted fields with commas and doubled quotes", () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\n')).toEqual([["a", "b, c", 'say "hi"'], ["1", "2", "3"]]);
  });
  it("keeps only the kind and last four digits of a payout destination", () => {
    expect(destinationOf("Transfer to Lumina Holdings LLC, Checking 0000 (USD)")).toEqual({ instrument: "CHECKING", last4: "0000" });
    expect(destinationOf("Transfer to Visa debit 7774, Shariann Carlo")).toEqual({ instrument: "DEBIT_CARD", last4: "7774" });
  });
  it("groups items under their payout and checks each one ties, fast-pay fee included", () => {
    const p = parseAirbnbExport(CSV);
    expect(p.payouts.map((x) => [x.paidOutMinor, x.itemsTotalMinor, x.ties])).toEqual([[194350n, 194350n, true], [48500n, 50000n, true], [70000n, 65000n, false]]);
    expect(p.payouts[1]!.payoutKey).toMatch(/^h:/);
    expect(p.firstDate).toBe("2026-12-01");
  });
  it("never carries guest names or contact details", () => {
    const text = JSON.stringify(parseAirbnbExport(CSV), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(text).not.toMatch(/Jane|Guestperson|555 0100|Pat Example|Someone/);
  });
  it("reads amounts written with thousands separators, and nothing looser", () => {
    expect(plainNumber("1,084.07")).toBe("1084.07");
    expect(plainNumber("-12,345,678.9")).toBe("-12345678.9");
    expect(plainNumber("1,08.07")).toBe("1,08.07");
  });
  it("refuses a file that isn't an Airbnb export", () => {
    expect(() => parseAirbnbExport("Date,Amount\n01/01/2026,5\n")).toThrow(/Not an Airbnb transaction export/);
  });
});

describe("importing payouts", () => {
  let db: pg.Pool; let t: TenantHandles; let stats: Awaited<ReturnType<typeof importAirbnbExport>>;
  beforeAll(async () => {
    db = await freshDb(); t = await newTenant(db);
    await syncGuesty(db, t, { async *listings() { yield listingA; }, async *reservations() { yield airbnbReservation(); }, async owners() { return owners; } });
    await withTenant(db, t.tenantId, async (tx) => {
      const propertyId = (await tx.query("SELECT id FROM property LIMIT 1")).rows[0].id;
      await recordOperatingModel(tx, t.tenantId, { propertyId, model: "CUSTODIAL", validFrom: "2025-01-01", userName: "test" });
      await recordFinancialAccounts(tx, t.tenantId, t.legalEntityId, [
        { label: "Trust", last4: "0000", instrument: "CHECKING", purpose: "TRUST", sourceNote: "test", lumina: true },
        { label: "Personal checking", last4: "0490", instrument: "CHECKING", purpose: "PERSONAL", sourceNote: "test" },
        { label: "Personal debit", last4: "7774", instrument: "DEBIT_CARD", purpose: "PERSONAL", sourceNote: "test" },
      ]);
    });
    stats = await importAirbnbExport(db, t.tenantId, parseAirbnbExport(CSV), { fileName: "x.csv", fileSha256: "abc" });
  });
  afterAll(async () => db.end());

  const open = (kind: string) => withTenant(db, t.tenantId, async (tx) =>
    (await tx.query("SELECT title, amount_at_risk_minor FROM exception WHERE kind=$1 AND status='OPEN'", [kind])).rows);

  it("matches items to Guesty bookings by confirmation code", async () => {
    expect(stats).toMatchObject({ payoutsNew: 3, lines: 3, linesMatched: 1, linesUnmatched: 2, payoutsNotTying: 1 });
    const line = await withTenant(db, t.tenantId, async (tx) => (await tx.query("SELECT * FROM ota_payout_line WHERE confirmation_code='HMTEST01'")).rows[0]);
    expect(line.reservation_id).toBeTruthy();
    expect(line.operating_model).toBe("CUSTODIAL");
  });
  it("flags a managed home's money landing outside the trust account", async () => {
    const rows = await open("owner_money_outside_trust");
    expect(rows).toHaveLength(1);
    expect(rows[0].amount_at_risk_minor).toBe(194350n);
    expect(rows[0].title).toMatch(/Personal checking \(…0490\)/);
  });
  it("flags payouts that don't add up, unknown accounts, and bookings missing from Guesty", async () => {
    expect(await open("payout_does_not_tie")).toHaveLength(1);
    expect(await open("payout_account_unknown")).toHaveLength(1);
    const missing = await open("airbnb_listing_not_in_guesty");
    expect(missing).toHaveLength(1);
    expect(missing[0].amount_at_risk_minor).toBe(115000n);
  });
  it("doesn't flag a finished stay that Airbnb paid exactly as Guesty expected", async () => {
    expect(await open("airbnb_amount_differs")).toHaveLength(0);
  });
  it("stores no guest data anywhere", async () => {
    const hits = await withTenant(db, t.tenantId, async (tx) => (await tx.query(
      `SELECT (SELECT count(*) FROM raw_object WHERE provider='airbnb' AND payload::text ~ 'Jane|555 0100|Pat Example')
            + (SELECT count(*) FROM ota_payout_line WHERE coalesce(note,'') ~ 'Jane') AS n`)).rows[0].n);
    expect(Number(hits)).toBe(0);
  });
  it("is safe to import the same file again", async () => {
    const again = await importAirbnbExport(db, t.tenantId, parseAirbnbExport(CSV), { fileName: "x.csv", fileSha256: "abc" });
    expect(again).toMatchObject({ payoutsNew: 0, payoutsAlreadyHad: 3, problemsOpened: 0 });
  });
  it("links an unknown Airbnb listing to a home once a person says which it is", async () => {
    const r = await withTenant(db, t.tenantId, (tx) => identifyAirbnbListings(tx, t.tenantId, { "Mystery Cabin": "Ocean Dr" }, "test"));
    expect(r).toEqual({ linked: ["Mystery Cabin"], unknownHomes: [], linesUpdated: 2 });
    expect(await open("airbnb_listing_not_in_guesty")).toHaveLength(0);
    const lines = await withTenant(db, t.tenantId, async (tx) => (await tx.query("SELECT operating_model, match_method FROM ota_payout_line WHERE listing_title='Mystery Cabin'")).rows);
    expect(lines).toEqual([{ operating_model: "CUSTODIAL", match_method: "listing_title_alias" }, { operating_model: "CUSTODIAL", match_method: "listing_title_alias" }]);
    // Only the match may change, never the amounts.
    await expect(withTenant(db, t.tenantId, (tx) => tx.query("UPDATE ota_payout_line SET operating_model='ARBITRAGE', amount_minor=1"))).rejects.toThrow(/permission denied|IMMUTABLE/);
  });
  it("keeps payouts unchangeable once landed", async () => {
    await expect(withTenant(db, t.tenantId, (tx) => tx.query("UPDATE ota_payout SET paid_out_minor = 1"))).rejects.toThrow(/permission denied|IMMUTABLE/);
  });
});
