/**
 * Reservation posting rules: pure functions from facts + terms to journal lines.
 * Matrix references: A-4, A-5 (custodial), H-1, H-2 (arbitrage), G-1 (co-host split).
 * No clocks, randomness or I/O here, so the same inputs always produce identical lines.
 */
import { allocate, applyBps } from "../money/money.js";
import type { LineSpec } from "../ledger/posting.js";
import type { AgreementTerms } from "./terms.js";

export const RULE_VERSIONS = {
  otaPayoutReceived: "A-4.ota-payout-received@1",
  stayRecognized: "A-5.stay-recognized@1",
  arbitragePayout: "H-1.arbitrage-payout@1",
  arbitrageRecognized: "H-2.arbitrage-recognized@1",
  coHostSplit: "G-1.cohost-split@1",
} as const;

export interface ReservationFacts {
  reservationId: string;
  propertyId: string;
  currency: string;
  checkIn: string; // YYYY-MM-DD
  checkOut: string; // YYYY-MM-DD
  /** Guest-paid components that flow through the payout, gross, in minor units (rent, cleaning_fee, ...). */
  components: Record<string, bigint>;
  /** OTA host-only fee deducted from the payout (positive number). */
  otaHostFee: bigint;
  /** Occupancy taxes included in the payout, which the manager must remit (0 when the OTA remits). */
  taxesInPayout?: bigint;
  /** Payout amount the OTA reports for this reservation. */
  expectedPayout: bigint;
}

export interface OwnerShare { ownerPartyId: string; ownershipId: string | null; shareBps: number }

export class PayoutVariance extends Error {
  constructor(public expected: bigint, public computed: bigint) {
    super(`Payout ${expected} does not equal components minus OTA fee (${computed}); open a payout variance exception`);
  }
}

export interface SplitResult {
  /** Components sorted by name for deterministic order. */
  components: Array<{ component: string; gross: bigint; otaFee: bigint; beneficiary: "OWNER" | "MANAGER" }>;
  commission: bigint;
  ownerNet: bigint;
  managerNet: bigint;
  explanation: unknown;
}

function sortedComponents(c: Record<string, bigint>): Array<[string, bigint]> {
  return Object.entries(c).filter(([, v]) => v !== 0n).sort(([a], [b]) => a.localeCompare(b));
}

/** Fee engine: allocate OTA fee, compute commission once, split owner vs manager, with an explanation tree. */
export function computeCustodialSplit(f: ReservationFacts, terms: AgreementTerms): SplitResult {
  const comps = sortedComponents(f.components);
  const gross = comps.reduce((s, [, v]) => s + v, 0n);
  const computedPayout = gross - f.otaHostFee + (f.taxesInPayout ?? 0n);
  if (computedPayout !== f.expectedPayout) throw new PayoutVariance(f.expectedPayout, computedPayout);

  // The fee is spread over what the guest paid; a negative line (an Airbnb adjustment) carries none of it.
  const feeAlloc = allocate(f.otaHostFee, comps.map(([k, v]) => ({ key: k, weight: v > 0n ? v : 0n })));
  const rows = comps.map(([component, g], i) => ({
    component,
    gross: g,
    otaFee: feeAlloc[i]!.amountMinor,
    beneficiary: (terms.componentBeneficiary[component] ?? "OWNER") as "OWNER" | "MANAGER",
  }));

  const all = terms.commission.basis.includes("*");
  // "*" covers what the owner earns from the stay, not channel resolution adjustments (damage claims and the like).
  const basisRows = rows.filter((r) => (all ? !r.component.startsWith("ota_resolution") : terms.commission.basis.includes(r.component)) && r.beneficiary === "OWNER");
  const basisGross = basisRows.reduce((s, r) => s + r.gross, 0n);
  const feeBorneByOwner = (r: (typeof rows)[number]) =>
    terms.otaHostFeeBorneBy === "OWNER" ? r.otaFee
      : terms.otaHostFeeBorneBy === "MANAGER" ? 0n
        : r.beneficiary === "OWNER" ? r.otaFee : 0n;
  const basisFee = !terms.commission.netOfOtaFee ? 0n
    : terms.commission.feeOnBasis === "FULL" ? rows.reduce((s, r) => s + feeBorneByOwner(r), 0n)
      : basisRows.reduce((s, r) => s + r.otaFee, 0n);
  const base = basisGross - basisFee;
  const commission = applyBps(base, terms.commission.rateBps);

  const ownerGross = rows.filter((r) => r.beneficiary === "OWNER").reduce((s, r) => s + r.gross, 0n);
  const ownerFee = rows.reduce((s, r) => s + feeBorneByOwner(r), 0n);
  const ownerNet = ownerGross - ownerFee - commission;
  const managerNet = f.expectedPayout - (f.taxesInPayout ?? 0n) - ownerNet;

  return {
    components: rows,
    commission,
    ownerNet,
    managerNet,
    explanation: {
      payout: { components: Object.fromEntries(comps.map(([k, v]) => [k, v.toString()])), otaHostFee: f.otaHostFee.toString(), taxesInPayout: (f.taxesInPayout ?? 0n).toString(), payout: f.expectedPayout.toString() },
      otaFeeAllocation: { method: "largest_remainder_pro_rata", parts: rows.map((r) => ({ component: r.component, fee: r.otaFee.toString() })) },
      commission: {
        basisComponents: basisRows.map((r) => r.component),
        basisGross: basisGross.toString(),
        lessOtaFee: basisFee.toString(),
        feeOnBasis: terms.commission.feeOnBasis,
        base: base.toString(),
        rateBps: terms.commission.rateBps,
        rounding: "half_even_once_per_reservation",
        result: commission.toString(),
      },
      ownerNet: { ownerGross: ownerGross.toString(), lessOtaFee: ownerFee.toString(), lessCommission: commission.toString(), result: ownerNet.toString() },
      managerNet: managerNet.toString(),
    },
  };
}

/** A-4: OTA payout received in trust, grossed up per component (cash-backed: no receivable before this). */
export function otaPayoutReceivedLines(f: ReservationFacts): LineSpec[] {
  const res = { reservationId: f.reservationId, currency: f.currency };
  const lines: LineSpec[] = [{ book: "TRUST", account: "T1010", amountMinor: f.expectedPayout, currency: f.currency }];
  if (f.otaHostFee !== 0n) lines.push({ book: "TRUST", account: "T2050", amountMinor: f.otaHostFee, component: "ota_host_fee", ...res });
  if (f.taxesInPayout) lines.push({ book: "TRUST", account: "T2200", amountMinor: -f.taxesInPayout, component: "occupancy_tax", propertyId: f.propertyId, ...res });
  for (const [k, v] of sortedComponents(f.components)) lines.push({ book: "TRUST", account: "T2050", amountMinor: -v, component: k, ...res });
  return lines;
}

/** Amounts that make up a recognition entry; sliced per night so every slice balances on its own. */
interface RecognitionPrimitives {
  components: Array<{ component: string; gross: bigint; otaFee: bigint; ownerFee: bigint; beneficiary: "OWNER" | "MANAGER" }>;
  commission: bigint;
}

function primitives(split: SplitResult, terms: AgreementTerms): RecognitionPrimitives {
  return {
    commission: split.commission,
    components: split.components.map((c) => ({
      ...c,
      ownerFee: terms.otaHostFeeBorneBy === "OWNER" ? c.otaFee
        : terms.otaHostFeeBorneBy === "MANAGER" ? 0n
          : c.beneficiary === "OWNER" ? c.otaFee : 0n,
    })),
  };
}

/** Split every primitive across N nights (largest remainder, equal weights) and return slice i. */
function nightSlices(p: RecognitionPrimitives, nights: number): RecognitionPrimitives[] {
  const w = Array.from({ length: nights }, (_, i) => ({ key: i, weight: 1n }));
  const split = (x: bigint) => allocate(x, w).map((a) => a.amountMinor);
  const comm = split(p.commission);
  const comps = p.components.map((c) => ({ c, gross: split(c.gross), otaFee: split(c.otaFee), ownerFee: split(c.ownerFee) }));
  return w.map((_, i) => ({
    commission: comm[i]!,
    components: comps.map(({ c, gross, otaFee, ownerFee }) => ({ ...c, gross: gross[i]!, otaFee: otaFee[i]!, ownerFee: ownerFee[i]! })),
  }));
}

function addLine(lines: LineSpec[], l: LineSpec) { if (l.amountMinor !== 0n) lines.push(l); }

/** Owner-funds lines for an amount, split across owners by share (largest remainder, stable order). */
function ownerLines(lines: LineSpec[], amount: bigint, owners: OwnerShare[], base: Omit<LineSpec, "amountMinor">) {
  const parts = allocate(amount, owners.map((o) => ({ key: o, weight: BigInt(o.shareBps) })));
  for (const p of parts) addLine(lines, { ...base, amountMinor: p.amountMinor, partyId: p.key.ownerPartyId, ownershipId: p.key.ownershipId });
}

function custodialRecognitionLines(f: ReservationFacts, p: RecognitionPrimitives, owners: OwnerShare[]): LineSpec[] {
  const lines: LineSpec[] = [];
  const res = { reservationId: f.reservationId, currency: f.currency };
  const own = { book: "TRUST" as const, account: "T2100", propertyId: f.propertyId, ...res };
  let dueToOperating = 0n;
  let totalFee = 0n;
  for (const c of p.components) {
    addLine(lines, { book: "TRUST", account: "T2050", amountMinor: c.gross, component: c.component, ...res });
    totalFee += c.otaFee;
    if (c.beneficiary === "OWNER") ownerLines(lines, -c.gross, owners, { ...own, component: c.component });
    else dueToOperating += c.gross;
  }
  addLine(lines, { book: "TRUST", account: "T2050", amountMinor: -totalFee, component: "ota_host_fee", ...res });
  for (const c of p.components) {
    if (c.ownerFee !== 0n) ownerLines(lines, c.ownerFee, owners, { ...own, component: "ota_host_fee" });
  }
  const ownerFeeTotal = p.components.reduce((s, c) => s + c.ownerFee, 0n);
  const managerFee = totalFee - ownerFeeTotal;
  dueToOperating += p.commission - managerFee;
  ownerLines(lines, p.commission, owners, { ...own, component: "commission" });
  addLine(lines, { book: "TRUST", account: "T2300", amountMinor: -dueToOperating, ...res });

  addLine(lines, { book: "OPERATING", account: "O1300", amountMinor: dueToOperating, ...res });
  for (const c of p.components) {
    const mFee = c.otaFee - c.ownerFee;
    addLine(lines, { book: "OPERATING", account: "O6010", amountMinor: mFee, component: c.component, propertyId: f.propertyId, ...res });
  }
  addLine(lines, { book: "OPERATING", account: "O4000", amountMinor: -p.commission, propertyId: f.propertyId, ...res });
  for (const c of p.components) {
    if (c.beneficiary === "MANAGER") {
      addLine(lines, { book: "OPERATING", account: "O4010", amountMinor: -c.gross, component: c.component, propertyId: f.propertyId, ...res });
    }
  }
  return lines;
}

export function nightsBetween(checkIn: string, checkOut: string): string[] {
  const out: string[] = [];
  const d = new Date(`${checkIn}T00:00:00Z`);
  const end = new Date(`${checkOut}T00:00:00Z`);
  while (d < end) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

/**
 * A-5 desired state per calendar month: lines for the nights in `month` (YYYY-MM) that are on or before
 * `asOf` and funded. Posted through diff posting, so modifications and re-runs post only the difference.
 */
export function stayRecognizedLinesForMonth(
  f: ReservationFacts, terms: AgreementTerms, owners: OwnerShare[], month: string, asOf: string, funded: boolean,
): { lines: LineSpec[]; explanation: unknown; nights: string[] } {
  if (!funded) return { lines: [], explanation: { reason: "not_funded_cash_backed_trust" }, nights: [] };
  if (owners.length === 0) throw new Error("Custodial recognition needs at least one owner");
  const split = computeCustodialSplit(f, terms);
  const all = nightsBetween(f.checkIn, f.checkOut);
  if (all.length === 0) return { lines: [], explanation: split.explanation, nights: [] };
  const slices = nightSlices(primitives(split, terms), all.length);
  const lines: LineSpec[] = [];
  const nights: string[] = [];
  all.forEach((night, i) => {
    if (night.startsWith(month) && night <= asOf) {
      nights.push(night);
      lines.push(...custodialRecognitionLines(f, slices[i]!, owners));
    }
  });
  return { lines, explanation: split.explanation, nights };
}

/** Full-stay recognition in one go (used by golden tests to compare with the matrix's whole-stay table). */
export function stayRecognizedLines(f: ReservationFacts, terms: AgreementTerms, owners: OwnerShare[]): LineSpec[] {
  return custodialRecognitionLines(f, primitives(computeCustodialSplit(f, terms), terms), owners);
}

/** H-1: arbitrage OTA payout received in operating; OTA fee expensed at payout (A-13 default). */
export function arbitragePayoutLines(f: ReservationFacts): LineSpec[] {
  const gross = sortedComponents(f.components).reduce((s, [, v]) => s + v, 0n);
  const computed = gross - f.otaHostFee + (f.taxesInPayout ?? 0n);
  if (computed !== f.expectedPayout) throw new PayoutVariance(f.expectedPayout, computed);
  const res = { reservationId: f.reservationId, currency: f.currency };
  const lines: LineSpec[] = [{ book: "OPERATING", account: "O1000", amountMinor: f.expectedPayout, currency: f.currency }];
  addLine(lines, { book: "OPERATING", account: "O6010", amountMinor: f.otaHostFee, propertyId: f.propertyId, ...res });
  if (f.taxesInPayout) addLine(lines, { book: "OPERATING", account: "O2200", amountMinor: -f.taxesInPayout, component: "occupancy_tax", propertyId: f.propertyId, ...res });
  for (const [k, v] of sortedComponents(f.components)) lines.push({ book: "OPERATING", account: "O2050", amountMinor: -v, component: k, ...res });
  return lines;
}

const ARBITRAGE_REVENUE: Record<string, string> = { rent: "O4100", cleaning_fee: "O4110" };

/** H-2 desired state per month for arbitrage units (operating book only). */
export function arbitrageRecognizedLinesForMonth(
  f: ReservationFacts, month: string, asOf: string, funded: boolean,
): { lines: LineSpec[]; nights: string[] } {
  if (!funded) return { lines: [], nights: [] };
  const all = nightsBetween(f.checkIn, f.checkOut);
  const w = all.map((_, i) => ({ key: i, weight: 1n }));
  const lines: LineSpec[] = [];
  const nights: string[] = [];
  const perComp = sortedComponents(f.components).map(([k, v]) => ({ k, parts: allocate(v, w).map((a) => a.amountMinor) }));
  all.forEach((night, i) => {
    if (!(night.startsWith(month) && night <= asOf)) return;
    nights.push(night);
    for (const { k, parts } of perComp) {
      const amt = parts[i]!;
      addLine(lines, { book: "OPERATING", account: "O2050", amountMinor: amt, component: k, reservationId: f.reservationId, currency: f.currency });
      addLine(lines, { book: "OPERATING", account: ARBITRAGE_REVENUE[k] ?? "O4100", amountMinor: -amt, component: k, propertyId: f.propertyId, reservationId: f.reservationId, currency: f.currency });
    }
  });
  return { lines, nights };
}

/** G-1: co-host split received directly from the OTA (non-custodial; owner's share is a memo, not posted). */
export function coHostSplitLines(f: Pick<ReservationFacts, "reservationId" | "propertyId" | "currency">, amount: bigint): LineSpec[] {
  return [
    { book: "OPERATING", account: "O1000", amountMinor: amount, currency: f.currency },
    { book: "OPERATING", account: "O4020", amountMinor: -amount, propertyId: f.propertyId, reservationId: f.reservationId, currency: f.currency },
  ];
}

