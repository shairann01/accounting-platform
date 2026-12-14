/**
 * Sorting trust bank lines, and rules learned from it.
 *
 * When the books can't tell what a trust bank line was (no owner name, no matching payout), it waits in suspense and
 * shows on the Ledger page as "needs sorting". A person picks what it was. By default the choice is also saved as a
 * rule: later lines with the same description (numbers ignored) going the same direction get the same answer
 * automatically. A person's decision on a specific line always wins over a rule. Rules can be retired; nothing is deleted.
 * Nothing here moves money.
 */
import type { Tx } from "../db/pool.js";

export type Treatment =
  | "OWNER_PAYMENT" | "HOME_EXPENSE" | "LUMINA_TAKEN" | "TAX_PAYMENT" | "DEPOSIT_REFUND"
  | "BOOKING_MONEY" | "OWNER_FUNDS_IN" | "LUMINA_IN";

export const TREATMENTS: Record<Treatment, { dir: "IN" | "OUT"; label: string; needs: "party" | "property" | null }> = {
  OWNER_PAYMENT: { dir: "OUT", label: "Payment to an owner", needs: "party" },
  HOME_EXPENSE: { dir: "OUT", label: "A bill for a home, charged to its owners", needs: "property" },
  LUMINA_TAKEN: { dir: "OUT", label: "Lumina's own money taken out (fees or moved to Lumina)", needs: null },
  TAX_PAYMENT: { dir: "OUT", label: "Lodging tax paid", needs: null },
  DEPOSIT_REFUND: { dir: "OUT", label: "Guest security deposit refunded", needs: null },
  BOOKING_MONEY: { dir: "IN", label: "Booking money (Stripe, Vrbo, direct bookings)", needs: null },
  OWNER_FUNDS_IN: { dir: "IN", label: "Money from an owner for their home", needs: "property" },
  LUMINA_IN: { dir: "IN", label: "Lumina putting its own money in", needs: null },
};

export interface Answer { treatment: Treatment; partyId: string | null; propertyId: string | null; source: "decision" | "rule"; ruleId?: string | null }

/** The part of a description a rule matches on: capitals, numbers ignored, an ending "(1234)" account tail dropped. */
export function matchText(description: string): string {
  return description.toUpperCase().replace(/\(\d{4}\)\s*$/, "").replace(/\d+/g, "#").replace(/[^\w#&' ]+/g, " ").replace(/\s+/g, " ").trim();
}

export const direction = (amountMinor: bigint): "IN" | "OUT" => (amountMinor > 0n ? "IN" : "OUT");

/** Decisions and active rules, loaded once for a run. */
export async function loadAnswers(tx: Tx, tenantId: string) {
  const decisions = new Map<string, Answer>(((await tx.query(
    "SELECT bank_transaction_id, treatment, party_id, property_id, rule_id FROM bank_line_decision WHERE tenant_id=$1", [tenantId])).rows)
    .map((r) => [r.bank_transaction_id as string, { treatment: r.treatment, partyId: r.party_id, propertyId: r.property_id, source: "decision" as const, ruleId: r.rule_id }]));
  const rules = new Map<string, Answer>(((await tx.query(
    "SELECT id, match_text, direction, treatment, party_id, property_id FROM bank_rule WHERE tenant_id=$1 AND retired_at IS NULL", [tenantId])).rows)
    .map((r) => [`${r.direction}|${r.match_text}`, { treatment: r.treatment, partyId: r.party_id, propertyId: r.property_id, source: "rule" as const, ruleId: r.id }]));
  return {
    /** A person's answer for this line, else a rule's, else null. Only answers that fit the line's direction count. */
    for(bankId: string, description: string, amountMinor: bigint): Answer | null {
      const dir = direction(amountMinor);
      const d = decisions.get(bankId);
      if (d && TREATMENTS[d.treatment]?.dir === dir) return d;
      const r = rules.get(`${dir}|${matchText(description)}`);
      return r && TREATMENTS[r.treatment]?.dir === dir ? r : null;
    },
  };
}

export interface SortInput { bankTransactionId: string; treatment: Treatment; partyId?: string | null; propertyId?: string | null; remember: boolean; by: string }

/** Records a person's answer for one line and, if asked, learns a rule from it (replacing an older rule for the same text). */
export async function sortBankLine(tx: Tx, tenantId: string, i: SortInput): Promise<{ ruleId: string | null; matchText: string; alsoApplies: number }> {
  const t = TREATMENTS[i.treatment];
  if (!t) throw new Error("Unknown choice");
  const b = (await tx.query("SELECT id, description, amount_minor FROM bank_transaction WHERE tenant_id=$1 AND id=$2", [tenantId, i.bankTransactionId])).rows[0];
  if (!b) throw new Error("That bank line wasn't found");
  const amt = BigInt(b.amount_minor);
  if (t.dir !== direction(amt)) throw new Error(t.dir === "IN" ? "That choice is for money coming in" : "That choice is for money going out");
  const partyId = t.needs === "party" ? i.partyId ?? null : null;
  const propertyId = t.needs === "property" ? i.propertyId ?? null : null;
  if (t.needs === "party" && !partyId) throw new Error("Pick the owner");
  if (t.needs === "property" && !propertyId) throw new Error("Pick the home");
  const text = matchText(b.description);
  let ruleId: string | null = null;
  let alsoApplies = 0;
  if (i.remember && text) {
    await tx.query("UPDATE bank_rule SET retired_at=now(), retired_by=$4 WHERE tenant_id=$1 AND match_text=$2 AND direction=$3 AND retired_at IS NULL",
      [tenantId, text, t.dir, i.by]);
    ruleId = (await tx.query(
      `INSERT INTO bank_rule (tenant_id, match_text, direction, treatment, party_id, property_id, example, learned_from, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [tenantId, text, t.dir, i.treatment, partyId, propertyId, b.description, b.id, i.by])).rows[0].id;
    const others = (await tx.query(
      `SELECT b.id, b.description FROM bank_transaction b WHERE b.tenant_id=$1 AND b.id <> $2 AND sign(b.amount_minor) = sign($3::bigint)
          AND NOT EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.tenant_id=b.tenant_id AND d.bank_transaction_id=b.id)`,
      [tenantId, b.id, amt.toString()])).rows;
    alsoApplies = others.filter((o) => matchText(o.description) === text).length;
  }
  await tx.query(
    `INSERT INTO bank_line_decision (tenant_id, bank_transaction_id, treatment, party_id, property_id, rule_id, decided_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, bank_transaction_id) DO UPDATE SET treatment=EXCLUDED.treatment, party_id=EXCLUDED.party_id,
       property_id=EXCLUDED.property_id, rule_id=EXCLUDED.rule_id, decided_by=EXCLUDED.decided_by, decided_at=now()`,
    [tenantId, b.id, i.treatment, partyId, propertyId, ruleId, i.by]);
  return { ruleId, matchText: text, alsoApplies };
}

/** Stops a rule. Lines it sorted go back to "needs sorting" on the next posting; lines a person sorted keep their answer. */
export async function retireRule(tx: Tx, tenantId: string, ruleId: string, by: string) {
  await tx.query("UPDATE bank_rule SET retired_at=now(), retired_by=$3 WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL", [tenantId, ruleId, by]);
}

/** Active rules with how many lines each one sorts. */
export async function listRules(tx: Tx, tenantId: string) {
  const rules = (await tx.query(
    `SELECT r.id, r.match_text, r.direction, r.treatment, r.example, r.created_by, r.created_at::date::text AS created,
            pa.display_name AS owner, p.display_name AS home
       FROM bank_rule r LEFT JOIN party pa ON pa.tenant_id=r.tenant_id AND pa.id=r.party_id
       LEFT JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
      WHERE r.tenant_id=$1 AND r.retired_at IS NULL ORDER BY r.created_at DESC`, [tenantId])).rows;
  const lines = (await tx.query(
    `SELECT b.id, b.description, b.amount_minor FROM bank_transaction b
      WHERE b.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.tenant_id=b.tenant_id AND d.bank_transaction_id=b.id)`,
    [tenantId])).rows;
  return rules.map((r) => ({
    ...r, label: TREATMENTS[r.treatment as Treatment]?.label ?? r.treatment,
    uses: lines.filter((l) => direction(BigInt(l.amount_minor)) === r.direction && matchText(l.description) === r.match_text).length,
  }));
}
