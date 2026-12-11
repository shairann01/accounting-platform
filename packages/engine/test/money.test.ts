import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { allocate, applyBps, jsonNumberToMinor, parseDecimalToMinor, roundHalfEven, formatMinor, usd } from "../src/money/money.js";

describe("roundHalfEven (the one platform rounding function)", () => {
  it.each([
    [5n, 2n, 2n], [7n, 2n, 4n], [-5n, 2n, -2n], [-7n, 2n, -4n],
    [1n, 3n, 0n], [2n, 3n, 1n], [-2n, 3n, -1n], [10n, 4n, 2n], [14n, 4n, 4n], [15n, 10n, 2n], [25n, 10n, 2n],
  ])("%s / %s = %s", (n, d, r) => expect(roundHalfEven(n, d)).toBe(r));
  it("never drifts more than half a unit", () => {
    fc.assert(fc.property(fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n }), fc.bigInt({ min: 1n, max: 10n ** 6n }), (n, d) => {
      const r = roundHalfEven(n, d);
      const diff = n - r * d; // remainder after rounding
      return 2n * (diff < 0n ? -diff : diff) <= d;
    }));
  });
});

describe("applyBps", () => {
  it("R1 commission: 20% of $1,690.00 = $338.00", () => expect(applyBps(usd("1690.00"), 2000)).toBe(usd("338.00")));
  it("rounds half-even", () => expect(applyBps(25n, 2000)).toBe(5n) /* 5.0 */);
});

describe("allocate (largest remainder)", () => {
  it("$100 three ways → 33.34 / 33.33 / 33.33", () => {
    expect(allocate(10000n, [{ key: "a", weight: 1n }, { key: "b", weight: 1n }, { key: "c", weight: 1n }]).map((p) => p.amountMinor))
      .toEqual([3334n, 3333n, 3333n]);
  });
  it("R1 OTA fee $356.50 over rent $2,000 / cleaning $300 → $310.00 / $46.50", () => {
    expect(allocate(35650n, [{ key: "rent", weight: 200000n }, { key: "cleaning", weight: 30000n }]).map((p) => p.amountMinor))
      .toEqual([31000n, 4650n]);
  });
  it("parts always sum to the whole, are deterministic, and stay within 1 cent of exact", () => {
    fc.assert(fc.property(
      fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }),
      fc.array(fc.bigInt({ min: 0n, max: 10n ** 6n }), { minLength: 1, maxLength: 12 }).filter((w) => w.some((x) => x > 0n)),
      (total, weights) => {
        const parts = weights.map((w, i) => ({ key: i, weight: w }));
        const a = allocate(total, parts);
        const b = allocate(total, parts);
        const sum = a.reduce((s, p) => s + p.amountMinor, 0n);
        const W = weights.reduce((s, w) => s + w, 0n);
        const close = a.every((p, i) => {
          const exactTimesW = total * weights[i]!;
          const diff = p.amountMinor * W - exactTimesW;
          return (diff < 0n ? -diff : diff) < W;
        });
        return sum === total && JSON.stringify(a.map((p) => p.amountMinor.toString())) === JSON.stringify(b.map((p) => p.amountMinor.toString())) && close;
      }));
  });
  it("rejects zero weights", () => expect(() => allocate(100n, [{ key: 1, weight: 0n }])).toThrow());
});

describe("parsing provider amounts without floats", () => {
  it("parses decimal strings exactly", () => {
    expect(parseDecimalToMinor("1943.5", "USD").amountMinor).toBe(194350n);
    expect(parseDecimalToMinor("-0.07", "USD").amountMinor).toBe(-7n);
    expect(() => parseDecimalToMinor("1.005", "USD")).toThrow();
  });
  it("converts JSON numbers via their decimal text, not float multiplication", () => {
    // 0.1 + 0.2 style traps: 1.15 * 100 = 114.99999999999999 in floating point
    expect(jsonNumberToMinor(1.15, "USD")).toEqual({ amountMinor: 115n, rounded: false });
    expect(jsonNumberToMinor(4.35, "USD")).toEqual({ amountMinor: 435n, rounded: false });
    expect(jsonNumberToMinor(12.345, "USD")).toEqual({ amountMinor: 1234n, rounded: true }); // half-even
  });
  it("formats", () => expect(formatMinor(-123456789n)).toBe("-1,234,567.89"));
  it("rejects unknown currencies", () => expect(() => parseDecimalToMinor("1", "XYZ")).toThrow());
});
