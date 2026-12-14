/**
 * Go-live: the books start on one day with opening balances, and nothing earlier is posted.
 *
 * Opening trust balances (dated on the start day, entered by a person):
 *   Dr T1010 Trust cash                 = trust bank balance at the close of the day before
 *   Cr T2100 Owner funds payable        = what each owner is owed, per home
 *   T2900 Trust suspense                = the difference, so the entry always balances and the gap is visible.
 *     Bank more than owed  → credit suspense (money in trust we can't yet say whose it is).
 *     Bank less than owed  → debit suspense (a shortfall: owners are owed more than the account holds).
 * Saving again posts only the change (desired-state stream), so every edit stays in the audit trail.
 */
import type { Tx } from "../db/pool.js";
import { postDesiredState, postedStreamLines, type LineSpec } from "../ledger/posting.js";
import { openException } from "../identity/registry.js";
import { formatMinor } from "../money/money.js";

export const OPENING_STREAM = "opening-balances:trust";

export async function setBooksStart(tx: Tx, tenantId: string, legalEntityId: string, date: string): Promise<void> {
  if (!/^\d{4}-\d{2}-01$/.test(date)) throw new Error("The books must start on the first day of a month");
  const posted = (await tx.query(
    `SELECT count(*)::int AS n FROM journal_entry e JOIN business_event b ON b.tenant_id=e.tenant_id AND b.id=e.business_event_id
      WHERE e.tenant_id=$1 AND e.natural_date < $2`, [tenantId, date])).rows[0].n;
  if (posted) throw new Error(`${posted} entries are already dated before ${date}; they would need reversing first`);
  await tx.query("UPDATE legal_entity SET books_start=$3 WHERE tenant_id=$1 AND id=$2", [tenantId, legalEntityId, date]);
}

/**
 * Moves the start of the books to another first-of-month (the person changed the go-live month). Starting balances
 * entered for the old date describe the wrong day, so they are reversed (kept in the audit trail) and a problem asks
 * for them again. Refuses if anything other than starting balances is already posted.
 */
export async function moveBooksStart(tx: Tx, tenantId: string, legalEntityId: string, date: string, by: string) {
  if (!/^\d{4}-\d{2}-01$/.test(date)) throw new Error("The books must start on the first day of a month");
  const old = await booksStart(tx, tenantId, legalEntityId);
  if (old === date) return { moved: false, from: old, to: date, openingReversed: false };
  const other = (await tx.query(
    "SELECT count(*)::int AS n FROM journal_entry WHERE tenant_id=$1 AND coalesce(stream_key,'') <> $2", [tenantId, OPENING_STREAM])).rows[0].n;
  if (other) throw new Error(`${other} entries besides the starting balances are already posted; reverse them before moving the start`);
  const lines = await postedStreamLines(tx, tenantId, OPENING_STREAM);
  await tx.query("UPDATE legal_entity SET books_start=$3 WHERE tenant_id=$1 AND id=$2", [tenantId, legalEntityId, date]);
  if (lines.length) {
    await postDesiredState(tx, tenantId, {
      legalEntityId, type: "Z-1 OpeningBalances", naturalDate: date, subjectType: "legal_entity", subjectId: legalEntityId,
      inputs: { movedFrom: old, movedTo: date, by }, originatingSource: "person", actor: { kind: "USER", id: by }, postingRule: "MANUAL",
      memo: `Books now start ${date}; starting balances entered for ${old} withdrawn`, streamKey: OPENING_STREAM,
    }, []);
    await tx.query(`UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution=$2
      WHERE tenant_id=$1 AND kind IN ('opening_trust_shortfall','opening_trust_unexplained') AND status='OPEN'`,
      [tenantId, JSON.stringify({ superseded_by: "books start moved", by })]);
    await openException(tx, tenantId, { kind: "opening_needs_reentry", severity: "HIGH", subjectType: "legal_entity", subjectId: legalEntityId,
      dedupeKey: `opening:${legalEntityId}:reenter:${date}`,
      title: `The books now start ${date}. Enter the starting balances again as of the day before (the ones entered for ${old} were withdrawn).` });
  }
  return { moved: true, from: old, to: date, openingReversed: lines.length > 0 };
}

export async function booksStart(tx: Tx, tenantId: string, legalEntityId: string): Promise<string | null> {
  return (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 AND id=$2", [tenantId, legalEntityId])).rows[0]?.d ?? null;
}

/** Managed-for-owner homes and their owners on the day before the books start: the rows of the opening form. */
export async function openingOwnerRows(tx: Tx, tenantId: string, asOf: string) {
  return (await tx.query(
    `SELECT p.id AS property_id, p.display_name AS home, pa.id AS party_id, pa.display_name AS owner, o.share_bps
       FROM property p
       JOIN management_agreement m ON m.tenant_id=p.tenant_id AND m.property_id=p.id
        AND m.valid_from <= $2 AND (m.valid_to IS NULL OR m.valid_to > $2) AND m.operating_model='CUSTODIAL'
       LEFT JOIN ownership o ON o.tenant_id=p.tenant_id AND o.property_id=p.id
        AND o.valid_from <= $2 AND (o.valid_to IS NULL OR o.valid_to > $2)
       LEFT JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
      WHERE p.tenant_id=$1
      ORDER BY p.display_name, pa.display_name`, [tenantId, asOf])).rows as
    { property_id: string; home: string; party_id: string | null; owner: string | null; share_bps: number | null }[];
}

export interface OpeningInput {
  trustBankMinor: bigint;
  /** Lumina's earned fees still sitting in trust (not yet moved out). */
  luminaDueMinor?: bigint;
  /** Lodging taxes collected from guests and held in trust until filed. */
  taxesHeldMinor?: bigint;
  owed: { propertyId: string; partyId: string; amountMinor: bigint }[];
}

export interface OpeningSummary {
  booksStart: string | null;
  trustBankMinor: bigint;
  owedTotalMinor: bigint;
  luminaDueMinor: bigint;
  taxesHeldMinor: bigint;
  differenceMinor: bigint; // bank − owed − Lumina's fees − taxes: positive = unexplained extra, negative = shortfall
  owed: Map<string, bigint>; // `${propertyId}|${partyId}` → amount owed
  entered: boolean;
}

export async function openingSummary(tx: Tx, tenantId: string, legalEntityId: string): Promise<OpeningSummary> {
  const lines = await postedStreamLines(tx, tenantId, OPENING_STREAM);
  const owed = new Map<string, bigint>();
  let bank = 0n, owedTotal = 0n, lumina = 0n, taxes = 0n;
  for (const l of lines) {
    if (l.account === "T1010") bank += l.amountMinor;
    if (l.account === "T2300") lumina += -l.amountMinor;
    if (l.account === "T2200") taxes += -l.amountMinor;
    if (l.account === "T2100") { owed.set(`${l.propertyId}|${l.partyId}`, -l.amountMinor); owedTotal += -l.amountMinor; }
  }
  return { booksStart: await booksStart(tx, tenantId, legalEntityId), trustBankMinor: bank, owedTotalMinor: owedTotal,
    luminaDueMinor: lumina, taxesHeldMinor: taxes, differenceMinor: bank - owedTotal - lumina - taxes, owed, entered: lines.length > 0 };
}

export async function saveOpeningBalances(
  tx: Tx, tenantId: string, legalEntityId: string, input: OpeningInput, by: string,
) {
  const start = await booksStart(tx, tenantId, legalEntityId);
  if (!start) throw new Error("Set the day the books start first");
  if (input.trustBankMinor < 0n) throw new Error("The trust bank balance can't be negative");
  const lines: LineSpec[] = [];
  if (input.trustBankMinor) lines.push({ book: "TRUST", account: "T1010", amountMinor: input.trustBankMinor });
  let owedTotal = 0n;
  for (const o of input.owed) {
    if (o.amountMinor < 0n) throw new Error("An owner can't be owed a negative amount; enter money they owe Lumina separately");
    if (!o.amountMinor) continue;
    owedTotal += o.amountMinor;
    lines.push({ book: "TRUST", account: "T2100", amountMinor: -o.amountMinor, partyId: o.partyId, propertyId: o.propertyId });
  }
  const lumina = input.luminaDueMinor ?? 0n, taxes = input.taxesHeldMinor ?? 0n;
  if (lumina < 0n || taxes < 0n) throw new Error("Lumina's fees and taxes held can't be negative");
  if (lumina) lines.push({ book: "TRUST", account: "T2300", amountMinor: -lumina },
    { book: "OPERATING", account: "O1300", amountMinor: lumina }, { book: "OPERATING", account: "O3000", amountMinor: -lumina });
  if (taxes) lines.push({ book: "TRUST", account: "T2200", amountMinor: -taxes });
  const diff = input.trustBankMinor - owedTotal - lumina - taxes;
  if (diff) lines.push({ book: "TRUST", account: "T2900", amountMinor: -diff });

  const result = await postDesiredState(tx, tenantId, {
    legalEntityId, type: "Z-1 OpeningBalances", naturalDate: start, subjectType: "legal_entity", subjectId: legalEntityId,
    inputs: { trustBankMinor: input.trustBankMinor, owed: input.owed, luminaDueMinor: lumina, taxesHeldMinor: taxes, enteredBy: by },
    originatingSource: "person", actor: { kind: "USER", id: by }, postingRule: "MANUAL",
    memo: `Opening trust balances as of the close of the day before ${start}`, streamKey: OPENING_STREAM, firstEntryKind: "OPENING",
  }, lines);

  // Keep exactly one open problem describing the current gap, if any.
  await tx.query(
    `UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution=$2
      WHERE tenant_id=$1 AND kind IN ('opening_trust_shortfall','opening_trust_unexplained') AND status='OPEN'`,
    [tenantId, JSON.stringify({ superseded_by: "new opening balances", by })]);
  if (diff < 0n) {
    await openException(tx, tenantId, { kind: "opening_trust_shortfall", severity: "CRITICAL", subjectType: "legal_entity", subjectId: legalEntityId,
      dedupeKey: `opening:${legalEntityId}:shortfall:${diff}`, amountAtRiskMinor: -diff,
      title: `Owners${lumina || taxes ? ", Lumina's fees and taxes" : ""} come to ${formatMinor(owedTotal + lumina + taxes)} but the trust account held ${formatMinor(input.trustBankMinor)}: a shortfall of ${formatMinor(-diff)}. Move money into the trust account or correct the amounts.` });
  } else if (diff > 0n) {
    await openException(tx, tenantId, { kind: "opening_trust_unexplained", severity: "MEDIUM", subjectType: "legal_entity", subjectId: legalEntityId,
      dedupeKey: `opening:${legalEntityId}:unexplained:${diff}`, amountAtRiskMinor: diff,
      title: `The trust account held ${formatMinor(diff)} more than owners, Lumina's fees and taxes add up to. Say whose it is (an owner, upcoming guest stays, taxes, or Lumina's fees not yet moved out).` });
  }
  return { result, owedTotalMinor: owedTotal, differenceMinor: diff };
}
