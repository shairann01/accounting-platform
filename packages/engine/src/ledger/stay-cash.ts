/**
 * How the cash of one stay is shared between its owners, the taxes held, the guest's deposit and Lumina, when it comes in
 * (or goes back) in several pieces. Pure functions.
 *
 * All of a stay's cash is one pot. After every piece, each party is due its entitlement × cash so far ÷ the stay's total,
 * and never more than its entitlement. A piece posts only the change since the piece before it, so:
 *  - two installments, or ten, credit an owner exactly what one payment would have;
 *  - a refund takes back from each party in proportion (commission included);
 *  - cash beyond the stay's total belongs to nobody yet and is reported as `excess`.
 */
import type { StayMoney } from "../reports/owner-money.js";

export interface Shares { owners: bigint[]; taxes: bigint; deposit: bigint; lumina: bigint; excess: bigint }

/** What each party is due from a stay's pot. Taxes Airbnb pays on their own line (`taxPaidSeparately`) aren't in the pot. */
export function entitlement(s: Pick<StayMoney, "owners" | "taxes" | "deposit" | "payout">, taxPaidSeparately = 0n): Shares & { total: bigint } {
  const covered = taxPaidSeparately <= 0n ? 0n : taxPaidSeparately < s.taxes ? taxPaidSeparately : s.taxes;
  const taxes = s.taxes - covered;
  const total = s.payout + s.deposit - covered;
  const owners = s.owners.map((o) => o.amount);
  return { owners, taxes, deposit: s.deposit, excess: 0n, total, lumina: total - taxes - s.deposit - owners.reduce((a, b) => a + b, 0n) };
}

/** Everyone's cumulative share once `cash` in total has come in. Rounds owners down until the stay is fully paid. */
export function sharesAt(e: Shares & { total: bigint }, cash: bigint): Shares {
  const c = e.total <= 0n || cash <= 0n ? 0n : cash < e.total ? cash : e.total;
  const part = (x: bigint) => (c === 0n ? 0n : (x * c) / e.total);
  const owners = e.owners.map(part), taxes = part(e.taxes), deposit = part(e.deposit);
  return { owners, taxes, deposit, lumina: c - owners.reduce((a, b) => a + b, 0n) - taxes - deposit, excess: cash - c };
}

export function sharesBetween(a: Shares, b: Shares): Shares {
  return { owners: b.owners.map((x, i) => x - a.owners[i]!), taxes: b.taxes - a.taxes, deposit: b.deposit - a.deposit, lumina: b.lumina - a.lumina, excess: b.excess - a.excess };
}
