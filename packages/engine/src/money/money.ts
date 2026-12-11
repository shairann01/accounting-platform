/**
 * Money: integer minor units (cents) + ISO 4217 currency. Never floats.
 * ACCOUNTING_ENGINE.md §5, decision X-7 (integer cents, one rounding rule).
 */

export type Currency = string; // ISO 4217, upper-case, 3 letters

export interface Money {
  readonly amountMinor: bigint;
  readonly currency: Currency;
}

const CURRENCY_RE = /^[A-Z]{3}$/;

/** Minor-unit digits per currency. Only currencies we expect today; unknown currencies are rejected. */
const MINOR_DIGITS: Record<string, number> = { USD: 2, CAD: 2, EUR: 2, GBP: 2, MXN: 2 };

export class MoneyError extends Error {}

export function assertCurrency(c: string): asserts c is Currency {
  if (!CURRENCY_RE.test(c) || MINOR_DIGITS[c] === undefined) {
    throw new MoneyError(`Unsupported currency: ${JSON.stringify(c)}`);
  }
}

export function minorDigits(c: Currency): number {
  assertCurrency(c);
  return MINOR_DIGITS[c]!;
}

export function money(amountMinor: bigint, currency: Currency): Money {
  if (typeof amountMinor !== "bigint") throw new MoneyError("amountMinor must be a bigint");
  assertCurrency(currency);
  return { amountMinor, currency };
}

/**
 * Parse a decimal string ("1943.50", "-12", "0.5") into minor units exactly.
 * Rejects more decimal places than the currency allows, unless a rounding is requested explicitly
 * (then the single platform rounding function is used and the caller is told it happened).
 */
export function parseDecimalToMinor(
  text: string,
  currency: Currency,
  opts: { allowRounding?: boolean } = {},
): { amountMinor: bigint; rounded: boolean } {
  const digits = minorDigits(currency);
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new MoneyError(`Not a decimal amount: ${JSON.stringify(text)}`);
  const neg = m[1] === "-";
  const whole = m[2]!;
  const frac = m[3] ?? "";
  let amount: bigint;
  let rounded = false;
  if (frac.length <= digits) {
    amount = BigInt(whole + frac.padEnd(digits, "0"));
  } else {
    if (!opts.allowRounding) {
      throw new MoneyError(`Amount ${text} has more than ${digits} decimal places`);
    }
    const scale = 10n ** BigInt(frac.length - digits);
    amount = roundHalfEven(BigInt(whole + frac), scale);
    rounded = BigInt(whole + frac) % scale !== 0n;
  }
  return { amountMinor: neg ? -amount : amount, rounded };
}

/**
 * Convert a JSON number from a provider payload to minor units.
 * Uses the shortest round-trip decimal representation of the number (what the provider sent),
 * never multiplication by 100 in floating point.
 */
export function jsonNumberToMinor(
  value: number,
  currency: Currency,
): { amountMinor: bigint; rounded: boolean } {
  if (!Number.isFinite(value)) throw new MoneyError(`Non-finite amount: ${value}`);
  let text = String(value);
  if (/e/i.test(text)) {
    // Exponent form only happens for tiny/huge values; expand it exactly.
    text = value.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
  }
  return parseDecimalToMinor(text, currency, { allowRounding: true });
}

export function formatMinor(amountMinor: bigint, currency: Currency = "USD"): string {
  const digits = minorDigits(currency);
  const neg = amountMinor < 0n;
  const abs = neg ? -amountMinor : amountMinor;
  const s = abs.toString().padStart(digits + 1, "0");
  const whole = s.slice(0, s.length - digits).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(s.length - digits);
  return `${neg ? "-" : ""}${whole}${digits ? "." + frac : ""}`;
}

/**
 * THE platform rounding function (X-7 / OPEN_QUESTIONS A-2: half-even is the working default).
 * Returns numerator / denominator rounded to the nearest integer, ties to even.
 * Every rate or split calculation that produces an amount must go through this function
 * (or through `allocate`, which is exact by construction).
 */
export function roundHalfEven(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new MoneyError("Division by zero");
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const neg = numerator < 0n;
  const n = neg ? -numerator : numerator;
  const q = n / denominator;
  const r = n % denominator;
  const twice = r * 2n;
  let result = q;
  if (twice > denominator || (twice === denominator && q % 2n === 1n)) result = q + 1n;
  return neg ? -result : result;
}

/** amount × rate_bps / 10000, rounded once with the platform rounding function. */
export function applyBps(amountMinor: bigint, rateBps: bigint | number): bigint {
  return roundHalfEven(amountMinor * BigInt(rateBps), 10000n);
}

/**
 * Largest-remainder allocation. Splits `total` across weights so the parts always sum
 * exactly to `total`. Ties go to the earliest key in the given order (callers pass a stable order,
 * e.g. sorted by id), so the extra cent always lands on the same party for the same inputs.
 * Works for negative totals (allocates the absolute value, then negates).
 */
export function allocate<K>(
  total: bigint,
  parts: ReadonlyArray<{ key: K; weight: bigint }>,
): Array<{ key: K; amountMinor: bigint }> {
  if (parts.length === 0) {
    if (total === 0n) return [];
    throw new MoneyError("Cannot allocate a non-zero amount to zero parts");
  }
  let weightSum = 0n;
  for (const p of parts) {
    if (p.weight < 0n) throw new MoneyError("Allocation weights must be non-negative");
    weightSum += p.weight;
  }
  if (weightSum === 0n) throw new MoneyError("Allocation weights sum to zero");
  const neg = total < 0n;
  const abs = neg ? -total : total;
  const base = parts.map((p, i) => {
    const exact = abs * p.weight;
    return { i, key: p.key, floor: exact / weightSum, rem: exact % weightSum };
  });
  let distributed = base.reduce((s, b) => s + b.floor, 0n);
  let leftover = abs - distributed;
  const order = [...base].sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1));
  const extra = new Map<number, bigint>();
  for (const b of order) {
    if (leftover === 0n) break;
    extra.set(b.i, 1n);
    leftover -= 1n;
  }
  return base.map((b) => {
    const amt = b.floor + (extra.get(b.i) ?? 0n);
    return { key: b.key, amountMinor: neg ? -amt : amt };
  });
}

/** Convenience: "$12.34" style dollars in tests/fixtures → cents. */
export function usd(text: string): bigint {
  return parseDecimalToMinor(text.replace(/[$,]/g, ""), "USD").amountMinor;
}
