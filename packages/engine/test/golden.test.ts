/**
 * Golden scenarios from docs/ACCOUNTING_EVENT_MATRIX.md (§2 reference scenarios, §13 worked lifecycle).
 * Expected numbers are copied from the matrix. If a rule change alters them, this fails until
 * Lumina's owner-reporting team agrees to the new numbers.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant, type Tx } from "../src/db/pool.js";
import { postEvent, postDesiredState, type LineSpec } from "../src/ledger/posting.js";
import { checkInvariants, balancesByCode, ownerBalances } from "../src/ledger/invariants.js";
import { usd } from "../src/money/money.js";
import { parseTerms } from "../src/rules/terms.js";
import {
  computeCustodialSplit, otaPayoutReceivedLines, stayRecognizedLines, stayRecognizedLinesForMonth,
  arbitragePayoutLines, arbitrageRecognizedLinesForMonth, coHostSplitLines, PayoutVariance, type ReservationFacts,
} from "../src/rules/reservation.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

const R1_TERMS = parseTerms({ commission: { rateBps: 2000, basis: ["rent"], netOfOtaFee: true }, componentBeneficiary: { cleaning_fee: "MANAGER" } });

function r1(fx: { propertyId: string; reservationId: string }): ReservationFacts {
  return {
    reservationId: fx.reservationId, propertyId: fx.propertyId, currency: "USD",
    checkIn: "2026-11-10", checkOut: "2026-11-14",
    components: { rent: usd("2000.00"), cleaning_fee: usd("300.00") },
    otaHostFee: usd("356.50"), expectedPayout: usd("1943.50"),
  };
}

let db: pg.Pool;
let t: TenantHandles;
let fx: Awaited<ReturnType<typeof propertyWithOwner>>;
beforeAll(async () => { db = await freshDb(); t = await newTenant(db); fx = await propertyWithOwner(db, t); });
afterAll(async () => db.end());

const base = (type: string, key: string, rule: string) => ({
  legalEntityId: t.legalEntityId, type, naturalDate: "2026-11-14", subjectType: "reservation", subjectId: fx.reservationId,
  idempotencyKey: key, inputs: { key }, originatingSource: "fixture", actor: { kind: "RULE" as const, id: rule }, postingRule: rule,
});

const byAccount = (lines: LineSpec[]) => {
  const m: Record<string, bigint> = {};
  for (const l of lines) m[`${l.book[0]}:${l.account}:${l.component ?? ""}`] = (m[`${l.book[0]}:${l.account}:${l.component ?? ""}`] ?? 0n) + l.amountMinor;
  return m;
};

describe("R1 fee engine (matrix §2)", () => {
  it("commission $338.00, owner net $1,352.00, manager $591.50, with an explanation tree", () => {
    const s = computeCustodialSplit(r1({ propertyId: "p", reservationId: "r" }), R1_TERMS);
    expect(s.commission).toBe(usd("338.00"));
    expect(s.ownerNet).toBe(usd("1352.00"));
    expect(s.managerNet).toBe(usd("591.50"));
    expect(s.ownerNet + s.commission + usd("253.50")).toBe(usd("1943.50"));
    expect(s.explanation).toMatchObject({ commission: { base: "169000", rateBps: 2000, result: "33800" } });
  });

  it("refuses to plug a payout that does not tie", () => {
    expect(() => computeCustodialSplit({ ...r1({ propertyId: "p", reservationId: "r" }), expectedPayout: usd("1943.49") }, R1_TERMS))
      .toThrow(PayoutVariance);
  });

  it("A-5 lines match the matrix table exactly", () => {
    const lines = stayRecognizedLines(r1({ propertyId: "p", reservationId: "r" }), R1_TERMS, [{ ownerPartyId: "o", ownershipId: null, shareBps: 10000 }]);
    expect(byAccount(lines)).toEqual({
      "T:T2050:rent": usd("2000.00"), "T:T2050:cleaning_fee": usd("300.00"), "T:T2050:ota_host_fee": -usd("356.50"),
      "T:T2100:rent": -usd("2000.00"), "T:T2100:ota_host_fee": usd("310.00"), "T:T2100:commission": usd("338.00"),
      "T:T2300:": -usd("591.50"),
      "O:O1300:": usd("591.50"), "O:O6010:cleaning_fee": usd("46.50"), "O:O4000:": -usd("338.00"), "O:O4010:cleaning_fee": -usd("300.00"),
    });
  });
});

describe("R1_custodial_lifecycle (matrix §13)", () => {
  it("each step matches the worked table and keeps every invariant", async () => {
    const f = r1(fx);
    const owners = [{ ownerPartyId: fx.ownerId, ownershipId: fx.ownershipId, shareBps: 10000 }];
    const step = async (fn: (tx: Tx) => Promise<unknown>, expected: Record<string, string>) => {
      await withTenant(db, t.tenantId, async (tx) => {
        await fn(tx);
        expect(await checkInvariants(tx, t.tenantId)).toEqual([]);
        const b = await balancesByCode(tx, t.tenantId, t.legalEntityId);
        for (const [code, amt] of Object.entries(expected)) expect([code, b[code] ?? 0n]).toEqual([code, usd(amt)]);
      });
    };

    // A-4 payout received
    await step((tx) => postEvent(tx, t.tenantId, base("A-4 OtaPayoutReceived", "payout:R1", "A-4@1"), otaPayoutReceivedLines(f)),
      { T1010: "1943.50", T2050: "-1943.50", T2100: "0", T2300: "0" });

    // A-5 recognized, posted night by night through diff posting (nights 10–13 Nov)
    await step(async (tx) => {
      for (const asOf of ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"]) {
        const d = stayRecognizedLinesForMonth(f, R1_TERMS, owners, "2026-11", asOf, true);
        await postDesiredState(tx, t.tenantId, { ...base("A-5 StayRecognized", "", "A-5@1"), naturalDate: asOf, streamKey: `res:${fx.reservationId}:recog:2026-11`, explanation: d.explanation }, d.lines);
      }
    }, { T1010: "1943.50", T2050: "0", T2100: "-1352.00", T2300: "-591.50", O1300: "591.50", O4000: "-338.00", O4010: "-300.00", O6010: "46.50" });

    // Re-running recognition for the same day posts nothing.
    await withTenant(db, t.tenantId, async (tx) => {
      const d = stayRecognizedLinesForMonth(f, R1_TERMS, owners, "2026-11", "2026-11-30", true);
      const r = await postDesiredState(tx, t.tenantId, { ...base("A-5 StayRecognized", "", "A-5@1"), naturalDate: "2026-11-30", streamKey: `res:${fx.reservationId}:recog:2026-11` }, d.lines);
      expect(r.status).toBe("no_change");
    });

    // F-1 fee sweep trust → operating
    await step((tx) => postEvent(tx, t.tenantId, base("F-1 FeeSweep", "sweep:R1", "F-1@1"), [
      { book: "TRUST", account: "T2300", amountMinor: usd("591.50") }, { book: "TRUST", account: "T1010", amountMinor: -usd("591.50") },
      { book: "OPERATING", account: "O1000", amountMinor: usd("591.50") }, { book: "OPERATING", account: "O1300", amountMinor: -usd("591.50") },
    ]), { T1010: "1352.00", T2100: "-1352.00", T2300: "0", O1000: "591.50", O1300: "0" });

    // E-3 owner payout approved
    await step((tx) => postEvent(tx, t.tenantId, base("E-3 OwnerPayoutApproved", "approve:R1", "E-3@1"), [
      { book: "TRUST", account: "T2100", amountMinor: usd("1352.00"), partyId: fx.ownerId, propertyId: fx.propertyId, component: "payout" },
      { book: "TRUST", account: "T2150", amountMinor: -usd("1352.00"), partyId: fx.ownerId },
    ]), { T1010: "1352.00", T2100: "0", T2150: "-1352.00" });

    // E-4 owner payout sent
    await step((tx) => postEvent(tx, t.tenantId, base("E-4 OwnerPayoutSent", "sent:R1", "E-4@1"), [
      { book: "TRUST", account: "T2150", amountMinor: usd("1352.00"), partyId: fx.ownerId },
      { book: "TRUST", account: "T1010", amountMinor: -usd("1352.00") },
    ]), { T1010: "0", T2050: "0", T2100: "0", T2150: "0", T2300: "0", O1000: "591.50", O4000: "-338.00", O4010: "-300.00", O6010: "46.50", O1300: "0" });

    await withTenant(db, t.tenantId, async (tx) => expect((await ownerBalances(tx, t.tenantId)).get(fx.ownerId)).toBe(0n));
  });

  it("an owner payout larger than the owner's balance breaks an invariant (caught, never allowed)", async () => {
    await withTenant(db, t.tenantId, async (tx) => {
      await postEvent(tx, t.tenantId, base("E-3 OwnerPayoutApproved", "approve:too-much", "E-3@1"), [
        { book: "TRUST", account: "T2100", amountMinor: usd("1.00"), partyId: fx.ownerId, propertyId: fx.propertyId, component: "payout" },
        { book: "TRUST", account: "T2150", amountMinor: -usd("1.00"), partyId: fx.ownerId },
      ]);
      expect((await checkInvariants(tx, t.tenantId)).map((v) => v.invariant)).toContain("owner_balance_not_debit");
      throw new Error("rollback");
    }).catch((e) => { if (e.message !== "rollback") throw e; });
  });
});

describe("R1 with two owners (60/40) and a cross-month stay", () => {
  it("splits owner lines by share and recognizes nights in the month they are stayed", () => {
    const f = { ...r1({ propertyId: "p", reservationId: "r" }), checkIn: "2026-11-29", checkOut: "2026-12-03" };
    const owners = [{ ownerPartyId: "a", ownershipId: "oa", shareBps: 6000 }, { ownerPartyId: "b", ownershipId: "ob", shareBps: 4000 }];
    const nov = stayRecognizedLinesForMonth(f, R1_TERMS, owners, "2026-11", "2026-12-31", true);
    const dec = stayRecognizedLinesForMonth(f, R1_TERMS, owners, "2026-12", "2026-12-31", true);
    expect(nov.nights).toEqual(["2026-11-29", "2026-11-30"]);
    expect(dec.nights).toEqual(["2026-12-01", "2026-12-02"]);
    const all = [...nov.lines, ...dec.lines];
    const owner = (p: string) => all.filter((l) => l.account === "T2100" && l.partyId === p).reduce((s, l) => s + l.amountMinor, 0n);
    expect(owner("a") + owner("b")).toBe(-usd("1352.00"));
    expect(owner("a")).toBe(-usd("811.20"));
    expect(byAccount(all)["O:O4000:"]).toBe(-usd("338.00"));
  });
  it("posts nothing before the payout arrives (cash-backed trust, A-1)", () => {
    expect(stayRecognizedLinesForMonth(r1({ propertyId: "p", reservationId: "r" }), R1_TERMS, [{ ownerPartyId: "o", ownershipId: null, shareBps: 10000 }], "2026-11", "2026-11-30", false).lines).toEqual([]);
  });
});

describe("R4 arbitrage and R3 co-host (matrix §10–11)", () => {
  it("H-1 and H-2 match the matrix", () => {
    const f = r1({ propertyId: "p", reservationId: "r" });
    expect(byAccount(arbitragePayoutLines(f))).toEqual({
      "O:O1000:": usd("1943.50"), "O:O6010:": usd("356.50"), "O:O2050:rent": -usd("2000.00"), "O:O2050:cleaning_fee": -usd("300.00"),
    });
    expect(byAccount(arbitrageRecognizedLinesForMonth(f, "2026-11", "2026-11-30", true).lines)).toEqual({
      "O:O2050:rent": usd("2000.00"), "O:O2050:cleaning_fee": usd("300.00"), "O:O4100:rent": -usd("2000.00"), "O:O4110:cleaning_fee": -usd("300.00"),
    });
  });
  it("G-1 co-host split $388.70", () => {
    expect(byAccount(coHostSplitLines({ propertyId: "p", reservationId: "r", currency: "USD" }, usd("388.70")))).toEqual({ "O:O1000:": usd("388.70"), "O:O4020:": -usd("388.70") });
  });
});
