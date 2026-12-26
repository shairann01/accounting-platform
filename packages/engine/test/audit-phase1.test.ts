/** One test (or more) for every Phase 1 defect of the 2026-12-26 audit. See docs/audit/PHASE-1-PLAN.md. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { newId, sha256 } from "../src/db/ids.js";
import { createParty, createProperty, createOwnership } from "../src/identity/registry.js";
import { recordOperatingModel } from "../src/identity/operating-model.js";
import { applyStatementMethods } from "../src/identity/terms.js";
import { setBooksStart, saveOpeningBalances } from "../src/golive/opening.js";
import { importAirbnbExport, recordFinancialAccounts, rematchPayoutLines } from "../src/airbnb/import.js";
import { parseAirbnbExport } from "../src/airbnb/csv.js";
import { postTrustFromBank } from "../src/ledger/trust-month.js";
import { postDesiredState, postEvent, type LineSpec } from "../src/ledger/posting.js";
import { rematchAndPostTrust } from "../src/bank/trust-upload.js";
import { sortBankLine, type Treatment } from "../src/bank/rules.js";
import { checkInvariants } from "../src/ledger/invariants.js";
import { addArrangement, endArrangement } from "../src/identity/arrangements.js";
import { decidePayoutLine, undoPayoutLineDecision } from "../src/airbnb/decisions.js";
import { addStayAdjustment, settleChargeback, voidStayAdjustment } from "../src/ledger/stay-adjustments.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

let db: pg.Pool;
beforeAll(async () => { db = await freshDb(); });
afterAll(async () => db.end());

const HEADER = "Date,Arriving by date,Type,Confirmation code,Booking status,Booking date,Start date,End date,Nights,Guest,Contact,Adults,Children,Infants,Listing,Details,Reference code,Currency,Amount,Paid out,Service fee,Fast pay fee,Cleaning fee,Resort fee,Management fee,Pet fee,Gross earnings,Airbnb remitted tax,Earnings year";
type Item = [type: string, code: string, amount: number];
type Pay = { day: string; ref: string; paid?: number; fee?: number; items: Item[]; to?: string };
const usDay = (d: string) => `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)}`;
const csv = (pays: Pay[], lastDay?: string) => [HEADER, ...pays.flatMap((p) => {
  const paid = p.paid ?? p.items.reduce((s, i) => s + i[2], 0) - (p.fee ?? 0);
  return [`${usDay(p.day)},${usDay(p.day)},Payout,,,,,,,,,,,,,"${p.to ?? "Transfer to Lumina, Checking 0000 (USD)"}",${p.ref},USD,,${paid.toFixed(2)},,${p.fee ? p.fee.toFixed(2) : ""},,,,,,,`,
    ...p.items.map(([type, code, amt]) => `${usDay(p.day)},,${type},${code},Past guest,10/01/2026,12/05/2026,12/09/2026,4,X,,2,0,0,"Listing ${code}","",,USD,${amt.toFixed(2)},,0.00,,0.00,0.00,0.00,0.00,${amt.toFixed(2)},0.00,2026`)];
}), ...(lastDay ? [`${usDay(lastDay)},${usDay(lastDay)},Payout,,,,,,,,,,,,,"Transfer to Else, Checking 0490 (USD)",Z-${lastDay},USD,,1.00,,,,,,,,,`] : [])].join("\r\n") + "\r\n";

/** One tenant with a 50/50 home and a single-owner home, 20% commission on rent, books from Dec 1. */
async function world(o: { opening?: Record<"A" | "B" | "C", bigint>; lumina?: bigint } = {}) {
  const t: TenantHandles = await newTenant(db);
  const tx = <T = any>(fn: (q: any) => Promise<T>): Promise<T> => withTenant(db, t.tenantId, fn);
  const ids = await tx(async (q) => {
    const pair = await createProperty(q, t.tenantId, { displayName: "Pair House", timezone: "America/Los_Angeles" });
    const solo = await createProperty(q, t.tenantId, { displayName: "Solo House", timezone: "America/Los_Angeles" });
    const [A, B, C] = [await createParty(q, t.tenantId, "OWNER", "Ann Pair"), await createParty(q, t.tenantId, "OWNER", "Bob Pair"), await createParty(q, t.tenantId, "OWNER", "Cy Solo")];
    await createOwnership(q, t.tenantId, { propertyId: pair, ownerPartyId: A, shareBps: 5000, validFrom: "2026-01-01" });
    await createOwnership(q, t.tenantId, { propertyId: pair, ownerPartyId: B, shareBps: 5000, validFrom: "2026-01-01" });
    await createOwnership(q, t.tenantId, { propertyId: solo, ownerPartyId: C, shareBps: 10000, validFrom: "2026-01-01" });
    for (const p of [pair, solo]) await recordOperatingModel(q, t.tenantId, { propertyId: p, model: "CUSTODIAL", validFrom: "2026-01-01", userName: "test" });
    const terms = { versions: [{ ratePct: 20 }], terms: { commission: { basis: ["rent"], netOfOtaFee: true, feeOnBasis: "FULL" }, otaHostFeeBorneBy: "OWNER" } };
    await applyStatementMethods(q, t.tenantId, { "Pair House": terms, "Solo House": terms } as any, "test");
    await recordFinancialAccounts(q, t.tenantId, t.legalEntityId, [
      { label: "Trust", last4: "0000", instrument: "CHECKING", purpose: "TRUST", sourceNote: "t", lumina: true },
      { label: "Personal", last4: "0490", instrument: "CHECKING", purpose: "PERSONAL", sourceNote: "t" }]);
    await setBooksStart(q, t.tenantId, t.legalEntityId, "2026-12-01");
    const op = o.opening ?? { A: 0n, B: 0n, C: 0n };
    const total = op.A + op.B + op.C + (o.lumina ?? 0n);
    if (total) await saveOpeningBalances(q, t.tenantId, t.legalEntityId, { trustBankMinor: total, owed: [
      { propertyId: pair, partyId: A, amountMinor: op.A }, { propertyId: pair, partyId: B, amountMinor: op.B }, { propertyId: solo, partyId: C, amountMinor: op.C }].filter((x) => x.amountMinor), ...(o.lumina ? { luminaMinor: o.lumina } : {}) } as any, "test");
    const trust = (await q.query("SELECT id FROM financial_account WHERE tenant_id=$1 AND purpose='TRUST'", [t.tenantId])).rows[0].id as string;
    return { pair, solo, A, B, C, trust };
  });
  const raw = async (q: any, type: string) => { const id = newId();
    await q.query(`INSERT INTO raw_object (tenant_id, id, provider, object_type, provider_object_id, version, sha256, payload, fetched_at, source_channel) VALUES ($1,$2,'fixture',$3,$4,1,'\\x00','{}',now(),'fixture')`, [t.tenantId, id, type, id]); return id; };
  /** A stay worth `rent` (dollars) plus tax in the payout; the owners get 80% of rent. */
  const stay = (code: string, s: { rent: number; tax?: number; home?: string; checkIn?: string; checkOut?: string; channel?: string; status?: string }) => tx(async (q) => {
    const id = newId(), ci = s.checkIn ?? "2026-12-05", co = s.checkOut ?? "2026-12-09";
    await q.query(`INSERT INTO reservation (tenant_id, id, property_id, provider, provider_reservation_id, confirmation_code, channel, check_in, check_out, nights, status, currency, current_version)
      VALUES ($1,$2,$3,'fixture',$4,$5,$6,$7,$8,4,$9,'USD',1)`, [t.tenantId, id, s.home ?? ids.solo, id, code, s.channel ?? "airbnb", ci, co, s.status ?? "confirmed"]);
    await q.query(`INSERT INTO reservation_version (tenant_id, reservation_id, version, raw_object_id, captured_at, status, check_in, check_out, components, expected_payout_minor)
      VALUES ($1,$2,1,$3,now(),$4,$5,$6,$7,$8)`, [t.tenantId, id, await raw(q, "reservation"), s.status ?? "confirmed", ci, co,
      JSON.stringify({ components: { rent: String(s.rent * 100) }, otaHostFee: "0", taxesInPayout: String((s.tax ?? 0) * 100) }), (s.rent + (s.tax ?? 0)) * 100]);
    return id;
  });
  let n = 0;
  const bank = (day: string, dollars: number, description: string, who?: string) => tx(async (q) => {
    const id = newId();
    await q.query(`INSERT INTO bank_transaction (tenant_id, id, financial_account_id, posted_on, description, status, amount_minor, balance_after_minor, source, raw_object_id, counterparty_kind, counterparty_party_id)
      VALUES ($1,$2,$3,$4,$5,'Settled',$6,$7,'relay_statement',$8,$9,$10)`, [t.tenantId, id, ids.trust, day, description, Math.round(dollars * 100), 1_000_000 + n++, await raw(q, "bank"),
      who ? "OWNER" : /^AIRBNB/.test(description) ? "AIRBNB" : "UNKNOWN", who ?? null]);
    return id;
  });
  const sort = (id: string, treatment: Treatment, x: { propertyId?: string; partyId?: string } = {}) => tx((q) => sortBankLine(q, t.tenantId, { bankTransactionId: id, treatment, remember: false, by: "test", ...x }));
  const land = (text: string) => importAirbnbExport(db, t.tenantId, parseAirbnbExport(text), { fileName: "x.csv", fileSha256: sha256(text).toString("hex") });
  const post = (today = "2026-12-26") => rematchAndPostTrust(db, t.tenantId, { today });
  const bal = (code: string, party?: string) => tx(async (q) => BigInt((await q.query(
    `SELECT coalesce(-sum(l.amount_minor),0)::bigint AS a FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id WHERE l.tenant_id=$1 AND a.code=$2 AND ($3::uuid IS NULL OR l.party_id=$3)`,
    [t.tenantId, code, party ?? null])).rows[0].a));
  const open = (kind: string) => tx(async (q) => (await q.query("SELECT title, detail, amount_at_risk_minor FROM exception WHERE tenant_id=$1 AND kind=$2 AND status='OPEN' ORDER BY title", [t.tenantId, kind])).rows);
  const violations = () => tx(async (q) => (await checkInvariants(q, t.tenantId)).map((v: any) => v.invariant));
  const status = (id: string, st: string) => tx((q) => q.query("UPDATE reservation SET status=$3 WHERE tenant_id=$1 AND id=$2", [t.tenantId, id, st]));
  return { t, tx, ...ids, stay, bank, sort, land, post, bal, open, violations, status };
}

describe("finding 1: split Airbnb payouts", () => {
  it("credits a stay paid in three installments once, never more than the owner's share", async () => {
    const w = await world();
    await w.stay("HMSPLIT", { rent: 3000, checkOut: "2027-02-28" });
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMSPLIT", 1000]] }, { day: "2026-12-12", ref: "P2", items: [["Reservation", "HMSPLIT", 1000]] },
      { day: "2026-12-18", ref: "P3", items: [["Reservation", "HMSPLIT", 1000]] }]));
    await w.bank("2026-12-06", 1000, "AIRBNB 1");
    await w.post(); expect(await w.bal("T2100", w.C)).toBe(80000n);
    await w.bank("2026-12-12", 1000, "AIRBNB 2");
    await w.post(); expect(await w.bal("T2100", w.C)).toBe(160000n);
    await w.bank("2026-12-18", 1000, "AIRBNB 3");
    await w.post();
    expect(await w.bal("T2100", w.C)).toBe(240000n);
    expect(await w.bal("T2300")).toBe(60000n);
    expect(await w.bal("T2900")).toBe(0n);
    expect(await w.violations()).toEqual([]);
    expect((await w.post()).posted).toBe(0);
  });
  it("puts a separate tax line in taxes without crediting the owner twice", async () => {
    const w = await world();
    await w.stay("HMTAX", { rent: 1000, tax: 120, home: w.pair });
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMTAX", 1000], ["Pass Through Tot", "HMTAX", 120]] }]));
    await w.bank("2026-12-06", 1120, "AIRBNB 1");
    await w.post();
    expect([await w.bal("T2100", w.A), await w.bal("T2100", w.B), await w.bal("T2200"), await w.bal("T2300"), await w.bal("T2900")]).toEqual([40000n, 40000n, 12000n, 20000n, 0n]);
  });
  it("holds money beyond the stay's worth until a person says whose it is, and only that part", async () => {
    const w = await world();
    await w.stay("HMMORE", { rent: 1000 });
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMMORE", 1150]] }]));
    await w.bank("2026-12-06", 1150, "AIRBNB 1");
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2900")]).toEqual([80000n, 15000n]);
    const [p] = await w.open("trust_stay_cash_differs");
    await w.tx((q) => decidePayoutLine(q, w.t.tenantId, { payoutId: p.detail.payoutId, lineNo: p.detail.lineNo, goesTo: "OWNER" }, "Shariann"));
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2300"), await w.bal("T2900")]).toEqual([95000n, 20000n, 0n]);
    expect(await w.open("trust_stay_cash_differs")).toHaveLength(0);
    await w.tx((q) => undoPayoutLineDecision(q, w.t.tenantId, p.detail.payoutId, p.detail.lineNo, "Shariann"));
    await w.post();
    expect(await w.bal("T2100", w.C)).toBe(80000n);
  });
  it("puts a payout that doesn't add up in suspense, not in Lumina's fees", async () => {
    const w = await world();
    await w.stay("HMTIE", { rent: 1000 });
    await w.land(csv([{ day: "2026-12-06", ref: "P1", paid: 975, fee: 15, items: [["Reservation", "HMTIE", 1000]] }]));
    await w.bank("2026-12-06", 975, "AIRBNB 1");
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2300"), await w.bal("T2900")]).toEqual([80000n, 18500n, -1000n]);
    expect(await w.open("trust_payout_not_tying")).toHaveLength(1);
  });
});

describe("finding 2: repeated corrections", () => {
  it("posts A, B, A, B, A and lands on the last one each time", async () => {
    const w = await world({ opening: { A: 0n, B: 0n, C: 100000n } });
    const want = (amt: bigint): LineSpec[] => [{ book: "TRUST", account: "T2100", amountMinor: amt, partyId: w.C, propertyId: w.solo }, { book: "TRUST", account: "T2900", amountMinor: -amt }];
    const put = (amt: bigint) => w.tx((q) => postDesiredState(q, w.t.tenantId, { legalEntityId: w.t.legalEntityId, type: "test", naturalDate: "2026-12-05", subjectType: "x", subjectId: w.C, inputs: {},
      originatingSource: "test", actor: { kind: "RULE", id: "test" }, postingRule: "test", streamKey: "test:abab" }, amt ? want(amt) : []));
    for (const amt of [5000n, 7000n, 5000n, 7000n, 0n, 5000n, 0n, 5000n]) {
      expect((await put(amt)).status).toBe("posted");
      expect(await w.bal("T2100", w.C)).toBe(100000n - amt);
    }
    expect((await put(5000n)).status).not.toBe("posted");
  });
  it("two runs at the same moment post once", async () => {
    const w = await world();
    await w.stay("HMRACE", { rent: 1000 });
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMRACE", 1000]] }]));
    await w.bank("2026-12-06", 1000, "AIRBNB 1");
    await Promise.all([w.post(), w.post(), w.post()]);
    expect([await w.bal("T2100", w.C), await w.bal("T1010")]).toEqual([80000n, -100000n]);
  });
});

describe("finding 3: one owner's payment and another owner's balance", () => {
  it("never uses the co-owner's money without an arrangement; Lumina covers the rest and gets it back", async () => {
    const w = await world({ opening: { A: 50000n, B: 50000n, C: 0n } });
    await w.bank("2026-12-10", -800, "Ann Pair", w.A);
    await w.post();
    expect([await w.bal("T2100", w.A), await w.bal("T2100", w.B), await w.bal("O1500", w.A)]).toEqual([0n, 50000n, -30000n]);
    expect(await w.open("owner_overpaid")).toHaveLength(1);
    // Ann's next earnings pay Lumina back first.
    await w.stay("HMNEXT", { rent: 1000, home: w.pair, checkIn: "2026-12-14" });
    await w.land(csv([{ day: "2026-12-15", ref: "P1", items: [["Reservation", "HMNEXT", 1000]] }]));
    await w.bank("2026-12-15", 1000, "AIRBNB 1");
    await w.post();
    expect([await w.bal("T2100", w.A), await w.bal("T2100", w.B), await w.bal("O1500", w.A)]).toEqual([10000n, 90000n, 0n]);
    expect(await w.open("owner_overpaid")).toHaveLength(0);
    expect((await w.post()).posted).toBe(0);
  });
  it("uses it only for the home, the people and the days the arrangement covers", async () => {
    const w = await world({ opening: { A: 50000n, B: 50000n, C: 0n } });
    await expect(w.tx((q) => addArrangement(q, w.t.tenantId, { propertyId: w.pair, payeePartyId: w.A, onBehalfOfPartyId: w.C, validFrom: "2026-12-01", evidence: "letter" }, "S"))).rejects.toThrow(/own this home/);
    await expect(w.tx((q) => addArrangement(q, w.t.tenantId, { propertyId: w.pair, payeePartyId: w.A, onBehalfOfPartyId: w.B, validFrom: "2026-12-01", evidence: " " }, "S"))).rejects.toThrow(/agreed/);
    const id = await w.tx((q) => addArrangement(q, w.t.tenantId, { propertyId: w.pair, payeePartyId: w.A, onBehalfOfPartyId: w.B, validFrom: "2026-12-05", evidence: "Signed letter, Dec 4" }, "Shariann"));
    await w.bank("2026-12-10", -800, "Ann Pair", w.A);
    await w.post();
    expect([await w.bal("T2100", w.A), await w.bal("T2100", w.B), await w.bal("O1500", w.A)]).toEqual([0n, 20000n, 0n]);
    await w.tx((q) => endArrangement(q, w.t.tenantId, id, "2026-12-11", "Shariann"));
    await w.bank("2026-12-12", -100, "Ann Pair", w.A);
    await w.post();
    expect([await w.bal("T2100", w.B), await w.bal("O1500", w.A)]).toEqual([20000n, -10000n]);
  });
});

describe("finding 4: refunds, cancellations, chargebacks and negative adjustments", () => {
  it("a negative Airbnb line takes back from everyone in proportion", async () => {
    const w = await world();
    await w.stay("HMNEG", { rent: 1000 }); await w.stay("HMBIG", { rent: 2000 });
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMNEG", 1000]] }, { day: "2026-12-12", ref: "P2", items: [["Reservation", "HMBIG", 2000], ["Resolution Adjustment", "HMNEG", -250]] }]));
    await w.bank("2026-12-06", 1000, "AIRBNB 1"); await w.bank("2026-12-12", 1750, "AIRBNB 2");
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2300"), await w.bal("T2900")]).toEqual([60000n + 160000n, 15000n + 40000n, 0n]);
  });
  it("asks who bears an adjustment on a stay from before the books", async () => {
    const w = await world({ opening: { A: 0n, B: 0n, C: 100000n } });
    await w.stay("HMOLD", { rent: 1000, checkIn: "2026-11-24", checkOut: "2026-11-28" }); await w.stay("HMNEW", { rent: 2000 });
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMNEW", 2000], ["Resolution Adjustment", "HMOLD", -110]] }]));
    await w.bank("2026-12-06", 1890, "AIRBNB 1");
    await w.post();
    const [p] = await w.open("trust_payout_before_books");
    expect(await w.bal("T2900")).toBe(-11000n);
    for (const [goesTo, owner, lumina] of [["SHARED", 100000n + 160000n - 8800n, 40000n - 2200n], ["LUMINA", 260000n, 40000n - 11000n], ["OWNER", 260000n - 11000n, 40000n]] as const) {
      await w.tx((q) => decidePayoutLine(q, w.t.tenantId, { payoutId: p.detail.payoutId, lineNo: p.detail.lineNo, goesTo }, "Shariann"));
      await w.post();
      expect([await w.bal("T2100", w.C), await w.bal("T2300"), await w.bal("T2900")]).toEqual([owner, lumina, 0n]);
    }
  });
  it("a cancelled direct stay gives back what it was credited, and a kept fee is recorded", async () => {
    const w = await world();
    const id = await w.stay("DIR1", { rent: 1000, channel: "direct" });
    await w.sort(await w.bank("2026-12-05", 1000, "STRIPE 1"), "BOOKING_MONEY");
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2900")]).toEqual([80000n, 0n]);
    await w.status(id, "canceled");
    await w.sort(await w.bank("2026-12-08", -700, "STRIPE REFUND"), "GUEST_REFUND");
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2300"), await w.bal("T2900")]).toEqual([0n, 0n, 30000n]);
    expect(await w.open("stay_canceled_money_kept")).toHaveLength(1);
    await expect(w.tx((q) => addStayAdjustment(q, w.t.tenantId, { reservationId: id, kind: "REFUND", amountMinor: 100n, borneBy: "SHARED", on: "2026-12-08", note: "refund" }, "S"))).rejects.toThrow(/cancelled/);
    await w.tx((q) => addStayAdjustment(q, w.t.tenantId, { reservationId: id, kind: "CANCELLATION_FEE", amountMinor: 30000n, borneBy: "SHARED", on: "2026-12-08", note: "Late cancellation" }, "Shariann"));
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2300"), await w.bal("T2900")]).toEqual([24000n, 6000n, 0n]);
    expect(await w.open("stay_canceled_money_kept")).toHaveLength(0);
    expect(await w.violations()).toEqual([]);
  });
  it.each([["SHARED", 60000n, 15000n], ["OWNER", 55000n, 20000n], ["LUMINA", 80000n, -5000n]] as const)("a refund borne by %s", async (borneBy, owner, lumina) => {
    const w = await world();
    const id = await w.stay("DIR2", { rent: 1000, channel: "direct" });
    await w.sort(await w.bank("2026-12-05", 1000, "STRIPE 1"), "BOOKING_MONEY");
    await w.sort(await w.bank("2026-12-10", -250, "STRIPE REFUND"), "GUEST_REFUND");
    const adj = await w.tx((q) => addStayAdjustment(q, w.t.tenantId, { reservationId: id, kind: "REFUND", amountMinor: 25000n, borneBy, on: "2026-12-10", note: "Broken heating" }, "Shariann"));
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2300"), await w.bal("T2900")]).toEqual([owner, lumina, 0n]);
    await expect(w.tx((q) => addStayAdjustment(q, w.t.tenantId, { reservationId: id, kind: "REFUND", amountMinor: 75001n, borneBy, on: "2026-12-11", note: "Too much" }, "S"))).rejects.toThrow(/more than is left/);
    await w.tx((q) => voidStayAdjustment(q, w.t.tenantId, adj, "Entered twice", "Shariann"));
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2900")]).toEqual([80000n, -25000n]);
  });
  it("two partial refunds add up to exactly one refund of the whole", async () => {
    const w = await world();
    const id = await w.stay("DIR3", { rent: 1000, tax: 77, channel: "direct" });
    await w.sort(await w.bank("2026-12-05", 1077, "STRIPE 1"), "BOOKING_MONEY");
    for (const [day, amt] of [["2026-12-10", 33333n], ["2026-12-11", 74367n]] as const) await w.tx((q) => addStayAdjustment(q, w.t.tenantId, { reservationId: id, kind: "REFUND", amountMinor: amt, borneBy: "SHARED", on: day, note: "part" }, "S"));
    await w.sort(await w.bank("2026-12-11", -1077, "STRIPE REFUND"), "GUEST_REFUND");
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2200"), await w.bal("T2300"), await w.bal("T2900")]).toEqual([0n, 0n, 0n, 0n]);
  });
  it("Lumina covers an open chargeback; won gives it back, lost is shared", async () => {
    for (const outcome of ["WON", "LOST"] as const) {
      const w = await world();
      const id = await w.stay("DIR4", { rent: 1000, channel: "direct" });
      await w.sort(await w.bank("2026-12-05", 1000, "STRIPE 1"), "BOOKING_MONEY");
      await w.sort(await w.bank("2026-12-10", -500, "STRIPE DISPUTE"), "GUEST_REFUND");
      const cb = await w.tx((q) => addStayAdjustment(q, w.t.tenantId, { reservationId: id, kind: "CHARGEBACK", amountMinor: 50000n, borneBy: "SHARED", on: "2026-12-10", note: "Dispute" }, "Shariann"));
      await w.post();
      expect([await w.bal("T2100", w.C), await w.bal("O1350"), await w.bal("T2900")]).toEqual([80000n, -50000n, 0n]);
      if (outcome === "WON") await w.sort(await w.bank("2026-12-20", 500, "STRIPE REVERSAL"), "BOOKING_MONEY");
      await w.tx((q) => settleChargeback(q, w.t.tenantId, cb, outcome, "SHARED", "2026-12-20", "Shariann"));
      await w.post();
      expect([await w.bal("T2100", w.C), await w.bal("T2300"), await w.bal("O1350"), await w.bal("T2900")]).toEqual(outcome === "WON" ? [80000n, 20000n, 0n, 0n] : [40000n, 10000n, 0n, 0n]);
      await expect(w.tx((q) => settleChargeback(q, w.t.tenantId, cb, "WON", "SHARED", "2026-12-21", "S"))).rejects.toThrow(/already closed/);
    }
  });
  it("a refund after the owner was paid leaves the owner at zero and Lumina out of pocket, not other owners", async () => {
    const w = await world({ opening: { A: 0n, B: 70000n, C: 0n } });
    const id = await w.stay("DIR5", { rent: 1000, channel: "direct" });
    await w.sort(await w.bank("2026-12-05", 1000, "STRIPE 1"), "BOOKING_MONEY");
    await w.bank("2026-12-08", -800, "Cy Solo", w.C);
    await w.sort(await w.bank("2026-12-10", -500, "STRIPE REFUND"), "GUEST_REFUND");
    await w.tx((q) => addStayAdjustment(q, w.t.tenantId, { reservationId: id, kind: "REFUND", amountMinor: 50000n, borneBy: "SHARED", on: "2026-12-10", note: "Refund" }, "S"));
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2100", w.B), await w.bal("O1500", w.C)]).toEqual([0n, 70000n, -40000n]);
  });
});

describe("finding 5: revised exports and rematching", () => {
  it("a newer file replaces the payout, undoes a stale bank match and corrects the books; an older one changes nothing", async () => {
    const w = await world();
    await w.stay("HMR1", { rent: 1000 }); await w.stay("HMR2", { rent: 500 });
    const v1 = csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMR1", 1000]] }], "2026-12-07");
    const v2 = csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMR2", 500], ["Reservation", "HMR1", 500]] }], "2026-12-14");
    await w.land(v1); await w.bank("2026-12-06", 1000, "AIRBNB 1");
    await w.post(); expect(await w.bal("T2100", w.C)).toBe(80000n);
    expect(await w.land(v2)).toMatchObject({ payoutsRevised: 1, payoutsOlderVersion: 0 });
    await w.post();
    const rows = () => w.tx(async (q) => (await q.query("SELECT confirmation_code AS c, amount_minor AS a FROM ota_payout_line l JOIN ota_payout o ON o.id=l.payout_id AND o.tenant_id=l.tenant_id WHERE l.tenant_id=$1 AND o.reference_code='P1' ORDER BY line_no", [w.t.tenantId])).rows);
    expect(await rows()).toEqual([{ c: "HMR2", a: 50000n }, { c: "HMR1", a: 50000n }]);
    expect(await w.land(v1)).toMatchObject({ payoutsRevised: 0, payoutsOlderVersion: 1 });
    expect(await rows()).toHaveLength(2);
    expect(await w.land(v2)).toMatchObject({ payoutsRevised: 0, payoutsOlderVersion: 0 });
    expect((await w.tx<any>((q) => q.query("SELECT revision, jsonb_array_length(lines) AS n FROM ota_payout_revision WHERE tenant_id=$1", [w.t.tenantId]))).rows).toEqual([{ revision: 1, n: 1 }]);
    // The amount itself changes: the bank match can't stand.
    expect(await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMR1", 900]] }], "2026-12-20"))).toMatchObject({ payoutsRevised: 1 });
    expect(await w.open("payout_amount_revised")).toHaveLength(1);
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2900")]).toEqual([0n, 100000n]);
  });
  it("recognises a revised debit-card payout that has no reference code", async () => {
    const w = await world();
    const card = (code: string): Pay => ({ day: "2026-12-06", ref: "", to: "Transfer to Visa debit 7774, X", items: [["Reservation", code, 300]] });
    await w.land(csv([card("HMA")], "2026-12-07"));
    expect(await w.land(csv([card("HMB")], "2026-12-08"))).toMatchObject({ payoutsNew: 1, payoutsRevised: 1 });
    expect(await w.land(csv([card("HMB"), card("HMC")], "2026-12-09"))).toMatchObject({ payoutsNew: 2 }); // a second one is new, not a revision
  });
  it("places a booking that reached Guesty after the Airbnb file", async () => {
    const w = await world();
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMLATE", 1000]] }]));
    await w.bank("2026-12-06", 1000, "AIRBNB 1");
    await w.post();
    expect(await w.bal("T2900")).toBe(100000n);
    expect(await w.open("airbnb_listing_not_in_guesty")).toHaveLength(1);
    await w.stay("HMLATE", { rent: 1000 });
    expect(await w.post()).toMatchObject({ linesMatched: 1 });
    expect([await w.bal("T2100", w.C), await w.bal("T2900")]).toEqual([80000n, 0n]);
    expect([...await w.open("airbnb_listing_not_in_guesty"), ...await w.open("trust_line_unsplit")]).toEqual([]);
    expect((await w.tx((q) => rematchPayoutLines(q, w.t.tenantId))).linesMatched).toBe(0);
  });
  it("matches a bank deposit that arrived before its Airbnb file", async () => {
    const w = await world();
    await w.stay("HMPRE", { rent: 1000 });
    await w.bank("2026-12-06", 1000, "AIRBNB 1");
    await w.post(); expect(await w.open("airbnb_deposit_not_in_export")).toHaveLength(1);
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMPRE", 1000]] }]));
    expect(await w.post()).toMatchObject({ payoutsMatched: 1 });
    expect(await w.bal("T2100", w.C)).toBe(80000n);
    expect(await w.open("airbnb_deposit_not_in_export")).toHaveLength(0);
  });
  it("only the revision function may rewrite a payout", async () => {
    const w = await world();
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMX", 100]] }]));
    await expect(w.tx((q) => q.query("DELETE FROM ota_payout_line WHERE tenant_id=$1", [w.t.tenantId]))).rejects.toThrow(/permission denied|IMMUTABLE/);
    const p = (await w.tx<any>((q) => q.query("SELECT id, raw_object_id FROM ota_payout WHERE tenant_id=$1", [w.t.tenantId]))).rows[0];
    await expect(w.tx((q) => q.query("SELECT revise_ota_payout($1,$2,'{}')", [p.id, p.raw_object_id]))).rejects.toThrow(/newer version/);
  });
});

describe("finding 6: trust balances are protected when posting", () => {
  const entry = (w: any, lines: LineSpec[]) => w.tx((q: any) => postEvent(q, w.t.tenantId, { legalEntityId: w.t.legalEntityId, type: "test", naturalDate: "2026-12-05", subjectType: "x", subjectId: w.C,
    idempotencyKey: newId(), inputs: {}, originatingSource: "test", actor: { kind: "RULE", id: "test" }, postingRule: "test" }, lines));
  it("the database refuses an entry that overdraws an owner or the trust account", async () => {
    const w = await world({ opening: { A: 0n, B: 50000n, C: 10000n } });
    await expect(entry(w, [{ book: "TRUST", account: "T2100", amountMinor: 10001n, partyId: w.C, propertyId: w.solo }, { book: "TRUST", account: "T2900", amountMinor: -10001n }])).rejects.toThrow(/TRUST_GUARD.*0\.01.*Cy Solo/);
    await entry(w, [{ book: "TRUST", account: "T2100", amountMinor: 10000n, partyId: w.C, propertyId: w.solo }, { book: "TRUST", account: "T2900", amountMinor: -10000n }]);
    await expect(entry(w, [{ book: "TRUST", account: "T1010", amountMinor: -60001n }, { book: "TRUST", account: "T2900", amountMinor: 60001n }])).rejects.toThrow(/TRUST_GUARD.*below zero/);
    expect(await w.bal("T2100", w.C)).toBe(0n);
  });
  it("tax and deposit payments stop at what is held, and the shortfall is raised at once", async () => {
    const w = await world({ opening: { A: 0n, B: 0n, C: 100000n } });
    await w.stay("HMT", { rent: 1000, tax: 50 });
    await w.land(csv([{ day: "2026-12-06", ref: "P1", items: [["Reservation", "HMT", 1050]] }]));
    await w.bank("2026-12-06", 1050, "AIRBNB 1");
    await w.sort(await w.bank("2026-12-20", -80, "CITY TAX"), "TAX_PAYMENT");
    await w.post();
    expect([await w.bal("T2200"), await w.bal("T2900")]).toEqual([0n, -3000n]);
    expect(await w.open("trust_held_overdrawn")).toHaveLength(1);
    expect(await w.open("trust_check_failed")).toHaveLength(1);
  });
  it("a home's bill beyond its owner's balance becomes Lumina's advance", async () => {
    const w = await world({ opening: { A: 0n, B: 50000n, C: 10000n } });
    await w.sort(await w.bank("2026-12-05", -250, "PLUMBER"), "HOME_EXPENSE", { propertyId: w.solo });
    await w.post();
    expect([await w.bal("T2100", w.C), await w.bal("T2100", w.B), await w.bal("O1500", w.C), await w.bal("T1010")]).toEqual([0n, 50000n, -15000n, -35000n]);
  });
});
