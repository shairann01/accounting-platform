/**
 * Sorting trust bank lines, and the rules that do it.
 *
 * When the books can't tell what a trust bank line was (no owner name, no matching payout), it waits in suspense and
 * shows as "needs sorting". A person picks what it was, and can split a shared bill across homes. They can also build
 * rules themselves: conditions (description is like / contains / starts with / is exactly, money in or out, an amount
 * range, which account) and what to do (the same choices, with an owner, a home or a split). A person's decision on a
 * specific line always wins over a rule, and can be taken back. Rules are never overwritten: an edit saves a new version
 * and turns the old one off. Every change is logged with the signed-in person's name. Nothing here moves money.
 */
import type { Tx } from "../db/pool.js";

export type Treatment =
  | "OWNER_PAYMENT" | "HOME_EXPENSE" | "LUMINA_TAKEN" | "TAX_PAYMENT" | "DEPOSIT_REFUND" | "GUEST_REFUND"
  | "BOOKING_MONEY" | "OWNER_FUNDS_IN" | "LUMINA_IN";

export const TREATMENTS: Record<Treatment, { dir: "IN" | "OUT"; label: string; needs: "party" | "property" | null }> = {
  OWNER_PAYMENT: { dir: "OUT", label: "Payment to an owner", needs: "party" },
  HOME_EXPENSE: { dir: "OUT", label: "A bill for a home, charged to its owners", needs: "property" },
  LUMINA_TAKEN: { dir: "OUT", label: "Lumina's own money taken out (fees or moved to Lumina)", needs: null },
  TAX_PAYMENT: { dir: "OUT", label: "Lodging tax paid", needs: null },
  DEPOSIT_REFUND: { dir: "OUT", label: "Guest security deposit refunded", needs: null },
  GUEST_REFUND: { dir: "OUT", label: "Guest refund or chargeback taken back (Stripe, Vrbo, direct)", needs: null },
  BOOKING_MONEY: { dir: "IN", label: "Booking money (Stripe, Vrbo, direct bookings)", needs: null },
  OWNER_FUNDS_IN: { dir: "IN", label: "Money from an owner for their home", needs: "property" },
  LUMINA_IN: { dir: "IN", label: "Lumina putting its own money in", needs: null },
};

export type MatchMode = "LIKE" | "CONTAINS" | "STARTS_WITH" | "EXACT";
export const MATCH_MODES: Record<MatchMode, string> = {
  LIKE: "looks like (numbers ignored)", CONTAINS: "contains", STARTS_WITH: "starts with", EXACT: "is exactly",
};
/** A share of a line or rule for one home. Rules use bps (10000 = 100%); a single line can use amounts instead. */
export interface Split { propertyId: string; bps?: number; amountMinor?: string }

export interface Answer { treatment: Treatment; partyId: string | null; propertyId: string | null; splits?: Split[] | null; source: "decision" | "rule"; ruleId?: string | null }

/** The part of a description a rule matches on: capitals, numbers ignored, an ending "(1234)" account tail dropped. */
export function matchText(description: string): string {
  return description.toUpperCase().replace(/\(\d{4}\)\s*$/, "").replace(/\d+/g, "#").replace(/[^\w#&' ]+/g, " ").replace(/\s+/g, " ").trim();
}
const plain = (s: string) => s.toUpperCase().replace(/\s+/g, " ").trim();

export const direction = (amountMinor: bigint): "IN" | "OUT" => (amountMinor > 0n ? "IN" : "OUT");

export interface RuleRow { id: string; match_text: string; match_mode: MatchMode; direction: "IN" | "OUT"; treatment: Treatment; party_id: string | null;
  property_id: string | null; splits: Split[] | null; amount_min_minor: string | null; amount_max_minor: string | null; financial_account_id: string | null; priority: number }

/** Does this rule fit this bank line? */
export function ruleFits(r: Pick<RuleRow, "match_text" | "match_mode" | "direction" | "amount_min_minor" | "amount_max_minor" | "financial_account_id">,
  line: { description: string; amountMinor: bigint; accountId?: string | null }): boolean {
  if (direction(line.amountMinor) !== r.direction) return false;
  const abs = line.amountMinor < 0n ? -line.amountMinor : line.amountMinor;
  if (r.amount_min_minor != null && abs < BigInt(r.amount_min_minor)) return false;
  if (r.amount_max_minor != null && abs > BigInt(r.amount_max_minor)) return false;
  if (r.financial_account_id && line.accountId && r.financial_account_id !== line.accountId) return false;
  const want = r.match_text;
  switch (r.match_mode ?? "LIKE") {
    case "LIKE": return matchText(line.description) === want;
    case "CONTAINS": return plain(line.description).includes(plain(want));
    case "STARTS_WITH": return plain(line.description).startsWith(plain(want));
    case "EXACT": return plain(line.description) === plain(want);
  }
  return false;
}

const RULE_COLS = `id, match_text, match_mode, direction, treatment, party_id, property_id, splits, amount_min_minor, amount_max_minor, financial_account_id, priority`;
async function activeRules(tx: Tx, tenantId: string): Promise<RuleRow[]> {
  // Lower priority number first; among equals, the most specific (exact, then "looks like", then the rest), newest first.
  return (await tx.query(
    `SELECT ${RULE_COLS} FROM bank_rule WHERE tenant_id=$1 AND retired_at IS NULL AND deleted_at IS NULL
      ORDER BY priority, CASE match_mode WHEN 'EXACT' THEN 0 WHEN 'LIKE' THEN 1 WHEN 'STARTS_WITH' THEN 2 ELSE 3 END,
               (amount_min_minor IS NOT NULL OR amount_max_minor IS NOT NULL OR financial_account_id IS NOT NULL) DESC, created_at DESC`, [tenantId])).rows;
}

/** Decisions and active rules, loaded once for a run. */
export async function loadAnswers(tx: Tx, tenantId: string) {
  const decisions = new Map<string, Answer>(((await tx.query(
    "SELECT bank_transaction_id, treatment, party_id, property_id, rule_id, splits FROM bank_line_decision WHERE tenant_id=$1", [tenantId])).rows)
    .map((r) => [r.bank_transaction_id as string, { treatment: r.treatment, partyId: r.party_id, propertyId: r.property_id, splits: r.splits, source: "decision" as const, ruleId: r.rule_id }]));
  const rules = await activeRules(tx, tenantId);
  return {
    /** A person's answer for this line, else the first rule that fits, else null. Only answers that fit the line's direction count. */
    for(bankId: string, description: string, amountMinor: bigint, accountId?: string | null): Answer | null {
      const dir = direction(amountMinor);
      const d = decisions.get(bankId);
      if (d && TREATMENTS[d.treatment]?.dir === dir) return d;
      const r = rules.find((x) => TREATMENTS[x.treatment]?.dir === dir && ruleFits(x, { description, amountMinor, accountId }));
      return r ? { treatment: r.treatment, partyId: r.party_id, propertyId: r.property_id, splits: r.splits, source: "rule", ruleId: r.id } : null;
    },
  };
}

async function log(tx: Tx, tenantId: string, subjectType: string, subjectId: string, action: string, by: string, detail?: unknown) {
  await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, detail, by_name) VALUES ($1,$2,$3,$4,$5,$6)`,
    [tenantId, subjectType, subjectId, action, detail == null ? null : JSON.stringify(detail), by]);
}

/** Checks the owner / home / split a choice needs. Splits: two or more homes, adding up to 100% (rules) or to the line (lines). */
async function checkTarget(tx: Tx, tenantId: string, treatment: Treatment, partyId: string | null | undefined, propertyId: string | null | undefined,
  splits: Split[] | null | undefined, lineAbs: bigint | null) {
  const t = TREATMENTS[treatment];
  if (!t) throw new Error("Unknown choice");
  let sp = (splits ?? []).filter((s) => s.propertyId && ((s.bps ?? 0) > 0 || BigInt(s.amountMinor ?? "0") > 0n));
  if (t.needs !== "property") sp = [];
  if (sp.length === 1) { propertyId = sp[0]!.propertyId; sp = []; }
  if (sp.length) {
    if (new Set(sp.map((s) => s.propertyId)).size !== sp.length) throw new Error("Each home can only be in the split once.");
    const byAmount = sp.every((s) => s.amountMinor != null);
    if (byAmount) {
      const sum = sp.reduce((a, s) => a + BigInt(s.amountMinor!), 0n);
      if (lineAbs == null) throw new Error("Rules split by percent, not dollars.");
      if (sum !== lineAbs) throw new Error(`The split adds up to $${(Number(sum) / 100).toFixed(2)}, but the line is $${(Number(lineAbs) / 100).toFixed(2)}.`);
    } else if (sp.reduce((a, s) => a + (s.bps ?? 0), 0) !== 10000) throw new Error("The split has to add up to 100%.");
    propertyId = null;
  }
  const party = t.needs === "party" ? partyId ?? null : null;
  const property = t.needs === "property" && !sp.length ? propertyId ?? null : null;
  if (t.needs === "party" && !party) throw new Error("Pick the owner");
  if (t.needs === "property" && !property && !sp.length) throw new Error("Pick the home (or split it across homes)");
  return { party, property, splits: sp.length ? sp : null, dir: t.dir };
}

export interface SortInput { bankTransactionId: string; treatment: Treatment; partyId?: string | null; propertyId?: string | null; splits?: Split[] | null;
  note?: string | null; remember: boolean; by: string }

/** Records a person's answer for one line and, if asked, learns a "looks like" rule from it (turning off an older one for the same text). */
export async function sortBankLine(tx: Tx, tenantId: string, i: SortInput): Promise<{ ruleId: string | null; matchText: string; alsoApplies: number }> {
  const b = (await tx.query("SELECT id, description, amount_minor, financial_account_id FROM bank_transaction WHERE tenant_id=$1 AND id=$2", [tenantId, i.bankTransactionId])).rows[0];
  if (!b) throw new Error("That bank line wasn't found");
  const matched = (await tx.query("SELECT 1 FROM payout_bank_match WHERE tenant_id=$1 AND bank_transaction_id=$2", [tenantId, b.id])).rowCount;
  if (matched) throw new Error("That line is an Airbnb payout already split by booking. Change its bookings on Reconcile instead.");
  const amt = BigInt(b.amount_minor);
  const t = TREATMENTS[i.treatment];
  if (!t) throw new Error("Unknown choice");
  if (t.dir !== direction(amt)) throw new Error(t.dir === "IN" ? "That choice is for money coming in" : "That choice is for money going out");
  const { party, property, splits } = await checkTarget(tx, tenantId, i.treatment, i.partyId, i.propertyId, i.splits, amt < 0n ? -amt : amt);
  const text = matchText(b.description);
  let ruleId: string | null = null;
  let alsoApplies = 0;
  if (i.remember && text) {
    // A dollar split only fits this line; the rule keeps the same shares as percents.
    const ruleSplits = splits?.map((s) => ({ propertyId: s.propertyId, bps: s.bps ?? Number((BigInt(s.amountMinor!) * 10000n) / (amt < 0n ? -amt : amt)) }));
    if (ruleSplits) { const gap = 10000 - ruleSplits.reduce((a, s) => a + s.bps, 0); ruleSplits[0]!.bps += gap; }
    const old = (await tx.query("SELECT id FROM bank_rule WHERE tenant_id=$1 AND match_text=$2 AND direction=$3 AND match_mode='LIKE' AND retired_at IS NULL AND deleted_at IS NULL",
      [tenantId, text, t.dir])).rows;
    for (const o of old) { await tx.query("UPDATE bank_rule SET retired_at=now(), retired_by=$3 WHERE tenant_id=$1 AND id=$2", [tenantId, o.id, i.by]); }
    ruleId = (await tx.query(
      `INSERT INTO bank_rule (tenant_id, match_text, match_mode, direction, treatment, party_id, property_id, splits, example, learned_from, created_by, replaces)
       VALUES ($1,$2,'LIKE',$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [tenantId, text, t.dir, i.treatment, party, property, ruleSplits ? JSON.stringify(ruleSplits) : null, b.description, b.id, i.by, old[0]?.id ?? null])).rows[0].id;
    await log(tx, tenantId, "bank_rule", ruleId!, "learned", i.by, { from: b.id });
    const others = (await tx.query(
      `SELECT b.id, b.description FROM bank_transaction b WHERE b.tenant_id=$1 AND b.id <> $2 AND sign(b.amount_minor) = sign($3::bigint)
          AND NOT EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.tenant_id=b.tenant_id AND d.bank_transaction_id=b.id)`,
      [tenantId, b.id, amt.toString()])).rows;
    alsoApplies = others.filter((o) => matchText(o.description) === text).length;
  }
  await tx.query(
    `INSERT INTO bank_line_decision (tenant_id, bank_transaction_id, treatment, party_id, property_id, rule_id, decided_by, splits, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (tenant_id, bank_transaction_id) DO UPDATE SET treatment=EXCLUDED.treatment, party_id=EXCLUDED.party_id,
       property_id=EXCLUDED.property_id, rule_id=EXCLUDED.rule_id, decided_by=EXCLUDED.decided_by, decided_at=now(), splits=EXCLUDED.splits, note=EXCLUDED.note`,
    [tenantId, b.id, i.treatment, party, property, ruleId, i.by, splits ? JSON.stringify(splits) : null, i.note?.slice(0, 200) || null]);
  await log(tx, tenantId, "bank_transaction", b.id, "sorted", i.by, { treatment: i.treatment, party, property, splits, note: i.note ?? null });
  return { ruleId, matchText: text, alsoApplies };
}

/** Takes back a person's answer for a line: it goes back to what the rules (or the bank line itself) say, or to "needs sorting". */
export async function undoBankLine(tx: Tx, tenantId: string, bankTransactionId: string, by: string) {
  const r = await tx.query("DELETE FROM bank_line_decision WHERE tenant_id=$1 AND bank_transaction_id=$2 RETURNING treatment", [tenantId, bankTransactionId]);
  if (r.rowCount) await log(tx, tenantId, "bank_transaction", bankTransactionId, "unsorted", by, { was: r.rows[0].treatment });
}

export interface RuleInput { id?: string | null; name?: string | null; matchMode: MatchMode; matchText: string; treatment: Treatment; partyId?: string | null; propertyId?: string | null;
  splits?: Split[] | null; amountMinMinor?: bigint | null; amountMaxMinor?: bigint | null; accountId?: string | null; note?: string | null; priority?: number | null }

/** Creates a rule, or saves an edit as a new version (the old one is turned off and kept). */
export async function saveRule(tx: Tx, tenantId: string, i: RuleInput, by: string): Promise<{ id: string; fits: number }> {
  if (!MATCH_MODES[i.matchMode]) throw new Error("Pick how the description should match.");
  const raw = i.matchText.replace(/\s+/g, " ").trim().slice(0, 120);
  if (raw.length < 3) throw new Error("Type at least 3 letters of the bank description to match.");
  const text = i.matchMode === "LIKE" ? matchText(raw) : raw;
  const { party, property, splits, dir } = await checkTarget(tx, tenantId, i.treatment, i.partyId, i.propertyId, i.splits, null);
  if (i.amountMinMinor != null && i.amountMaxMinor != null && i.amountMinMinor > i.amountMaxMinor) throw new Error("The lowest amount is above the highest.");
  let example = raw;
  if (i.id) {
    const old = (await tx.query("SELECT id, example, retired_at, deleted_at FROM bank_rule WHERE tenant_id=$1 AND id=$2", [tenantId, i.id])).rows[0];
    if (!old || old.deleted_at) throw new Error("That rule wasn't found.");
    example = old.example;
    await tx.query("UPDATE bank_rule SET retired_at=coalesce(retired_at, now()), retired_by=coalesce(retired_by, $3) WHERE tenant_id=$1 AND id=$2", [tenantId, i.id, by]);
  }
  const id = (await tx.query(
    `INSERT INTO bank_rule (tenant_id, name, match_text, match_mode, direction, treatment, party_id, property_id, splits, amount_min_minor, amount_max_minor,
                            financial_account_id, note, priority, example, created_by, replaces)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [tenantId, i.name?.trim().slice(0, 80) || null, text, i.matchMode, dir, i.treatment, party, property, splits ? JSON.stringify(splits) : null,
      i.amountMinMinor?.toString() ?? null, i.amountMaxMinor?.toString() ?? null, i.accountId || null, i.note?.slice(0, 200) || null,
      Math.max(1, Math.min(999, i.priority ?? 100)), example, by, i.id ?? null])).rows[0].id as string;
  await log(tx, tenantId, "bank_rule", id, i.id ? "edited" : "created", by, { replaces: i.id ?? null });
  return { id, fits: await rulePreview(tx, tenantId, { match_text: text, match_mode: i.matchMode, direction: dir, amount_min_minor: i.amountMinMinor?.toString() ?? null,
    amount_max_minor: i.amountMaxMinor?.toString() ?? null, financial_account_id: i.accountId || null }).then((p) => p.count) };
}

/** Lines a rule would sort (lines a person sorted by hand are left alone). */
export async function rulePreview(tx: Tx, tenantId: string, r: Parameters<typeof ruleFits>[0]) {
  const rows = (await tx.query(
    `SELECT b.id, b.posted_on::text AS d, b.description, b.amount_minor, b.financial_account_id FROM bank_transaction b
      WHERE b.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.tenant_id=b.tenant_id AND d.bank_transaction_id=b.id)
        AND NOT EXISTS (SELECT 1 FROM payout_bank_match m WHERE m.tenant_id=b.tenant_id AND m.bank_transaction_id=b.id)
      ORDER BY b.posted_on DESC`, [tenantId])).rows;
  const hits = rows.filter((b) => ruleFits(r, { description: b.description, amountMinor: BigInt(b.amount_minor), accountId: b.financial_account_id }));
  return { count: hits.length, examples: hits.slice(0, 5) };
}

/** Turns a rule off. Lines it sorted go back to "needs sorting" on the next posting; lines a person sorted keep their answer. */
export async function retireRule(tx: Tx, tenantId: string, ruleId: string, by: string) {
  const r = await tx.query("UPDATE bank_rule SET retired_at=now(), retired_by=$3 WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL", [tenantId, ruleId, by]);
  if (r.rowCount) await log(tx, tenantId, "bank_rule", ruleId, "turned off", by);
}
export async function enableRule(tx: Tx, tenantId: string, ruleId: string, by: string) {
  const r = await tx.query("UPDATE bank_rule SET retired_at=NULL, retired_by=NULL WHERE tenant_id=$1 AND id=$2 AND retired_at IS NOT NULL AND deleted_at IS NULL", [tenantId, ruleId]);
  if (r.rowCount) await log(tx, tenantId, "bank_rule", ruleId, "turned on", by);
}
/** Removes a rule from the list. It stays in the history (and in the books' record of lines it sorted). */
export async function deleteRule(tx: Tx, tenantId: string, ruleId: string, by: string) {
  const r = await tx.query("UPDATE bank_rule SET retired_at=coalesce(retired_at, now()), retired_by=coalesce(retired_by,$3), deleted_at=now(), deleted_by=$3 WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL",
    [tenantId, ruleId, by]);
  if (r.rowCount) await log(tx, tenantId, "bank_rule", ruleId, "deleted", by);
}

/** Rules (on, and turned off unless replaced or deleted) with how many lines each one sorts. */
export async function listRules(tx: Tx, tenantId: string, opts: { includeOff?: boolean } = {}) {
  const rules = (await tx.query(
    `SELECT r.id, r.name, r.match_text, r.match_mode, r.direction, r.treatment, r.party_id, r.property_id, r.splits, r.amount_min_minor, r.amount_max_minor,
            r.financial_account_id, r.note, r.priority, r.example, r.created_by, r.created_at::date::text AS created, r.learned_from IS NOT NULL AS learned,
            r.retired_at IS NOT NULL AS off, r.retired_by, fa.label || ' …' || fa.last4 AS account, pa.display_name AS owner, p.display_name AS home
       FROM bank_rule r LEFT JOIN party pa ON pa.tenant_id=r.tenant_id AND pa.id=r.party_id
       LEFT JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
       LEFT JOIN financial_account fa ON fa.tenant_id=r.tenant_id AND fa.id=r.financial_account_id
      WHERE r.tenant_id=$1 AND r.deleted_at IS NULL AND (r.retired_at IS NULL OR ($2 AND NOT EXISTS (SELECT 1 FROM bank_rule n WHERE n.tenant_id=r.tenant_id AND n.replaces=r.id)))
      ORDER BY r.retired_at IS NOT NULL, r.priority, r.created_at DESC`, [tenantId, !!opts.includeOff])).rows;
  const lines = (await tx.query(
    `SELECT b.id, b.description, b.amount_minor, b.financial_account_id FROM bank_transaction b
      WHERE b.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.tenant_id=b.tenant_id AND d.bank_transaction_id=b.id)`,
    [tenantId])).rows;
  const homes = new Map((await tx.query("SELECT id, display_name FROM property WHERE tenant_id=$1", [tenantId])).rows.map((p) => [p.id, p.display_name]));
  return rules.map((r) => ({
    ...r, label: TREATMENTS[r.treatment as Treatment]?.label ?? r.treatment,
    splitText: (r.splits as Split[] | null)?.map((s) => `${homes.get(s.propertyId) ?? "?"} ${((s.bps ?? 0) / 100).toFixed(s.bps! % 100 ? 2 : 0)}%`).join(", ") ?? null,
    uses: r.off ? 0 : lines.filter((l) => ruleFits(r, { description: l.description, amountMinor: BigInt(l.amount_minor), accountId: l.financial_account_id })).length,
  }));
}

export async function changeHistory(tx: Tx, tenantId: string, subjectType: string, subjectId: string) {
  return (await tx.query(`SELECT action, detail, by_name, at FROM change_log WHERE tenant_id=$1 AND subject_type=$2 AND subject_id=$3 ORDER BY at DESC LIMIT 20`,
    [tenantId, subjectType, subjectId])).rows;
}
