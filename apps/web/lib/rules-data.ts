import "server-only";
import { inTenant, maybeTenantId } from "./db";
import { homesForPickers } from "./spend";
import { listRules, loadAnswers, TREATMENTS, MATCH_MODES, changeHistory } from "@lumina/engine/bank/rules";
import { howToPost } from "@lumina/engine/ledger/trust-month";
import { listExpenseRules, CATEGORIES } from "@lumina/engine/expenses/expenses";

async function pickers(tx: any, t: string) {
  const owners = (await tx.query("SELECT id, display_name AS name FROM party WHERE tenant_id=$1 AND kind='OWNER' ORDER BY display_name", [t])).rows;
  const homes = await homesForPickers(tx, t);
  const accounts = (await tx.query("SELECT id, label || ' …' || last4 AS name, purpose FROM financial_account WHERE tenant_id=$1 ORDER BY purpose, label", [t])).rows;
  const choices = Object.entries(TREATMENTS).map(([key, v]) => ({ key, ...v }));
  return { owners, homes, accounts, choices, modes: Object.entries(MATCH_MODES).map(([key, label]) => ({ key, label })) };
}

/** Rules page: bank rules (trust account) and card purchase rules, on and off, with who made them. */
export async function rulesPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const bank = await listRules(tx, t, { includeOff: true });
    const card = await listExpenseRules(tx, t);
    const history = new Map<string, any[]>();
    for (const r of bank) history.set(r.id, await changeHistory(tx, t, "bank_rule", r.id));
    return { bank, card, history, categories: CATEGORIES, ...(await pickers(tx, t)) };
  });
}

export type LineStatus = "AIRBNB" | "YOU" | "RULE" | "AUTO" | "NEEDS";
/** Bank lines workspace: every trust bank line since the books start and how it's sorted, editable one by one. */
export async function bankLinesPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const start = (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0]?.d as string | null;
    const rows = (await tx.query(
      `SELECT b.id, b.posted_on::text AS d, b.amount_minor, b.description, b.counterparty_kind, b.counterparty_party_id, b.financial_account_id,
              fa.label || ' …' || fa.last4 AS account, m.ota_payout_id, o.reference_code,
              dcs.decided_by, dcs.decided_at, dcs.note, dcs.splits AS decision_splits
         FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
         LEFT JOIN payout_bank_match m ON m.tenant_id=b.tenant_id AND m.bank_transaction_id=b.id
         LEFT JOIN ota_payout o ON o.tenant_id=b.tenant_id AND o.id=m.ota_payout_id
         LEFT JOIN bank_line_decision dcs ON dcs.tenant_id=b.tenant_id AND dcs.bank_transaction_id=b.id
        WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND ($2::date IS NULL OR b.posted_on >= $2)
        ORDER BY b.posted_on DESC, b.id`, [t, start])).rows;
    const answers = await loadAnswers(tx, t);
    const p = await pickers(tx, t);
    const ownerName = new Map(p.owners.map((o: any) => [o.id, o.name]));
    const homeName = new Map(p.homes.map((h: any) => [h.id, h.name]));
    const ruleName = new Map((await tx.query("SELECT id, coalesce(name, example) AS n FROM bank_rule WHERE tenant_id=$1", [t])).rows.map((r: any) => [r.id, r.n]));
    const lines = rows.map((b: any) => {
      const amt = BigInt(b.amount_minor);
      if (b.ota_payout_id) return { ...b, amt, status: "AIRBNB" as LineStatus, how: `Airbnb payout${b.reference_code ? ` ${b.reference_code}` : ""}, split by booking`, answer: null };
      const a = howToPost(b, answers);
      const status: LineStatus = !a ? "NEEDS" : a.source === "decision" ? "YOU" : a.source === "rule" ? "RULE" : "AUTO";
      const target = a ? (a.splits?.length
        ? a.splits.map((s: any) => `${homeName.get(s.propertyId) ?? "?"} ${s.amountMinor != null ? `$${(Number(s.amountMinor) / 100).toFixed(2)}` : `${(s.bps ?? 0) / 100}%`}`).join(", ")
        : a.partyId ? ownerName.get(a.partyId) : a.propertyId ? homeName.get(a.propertyId) : null) : null;
      const how = a ? `${TREATMENTS[a.treatment as keyof typeof TREATMENTS].label}${target ? `: ${target}` : ""}` : "Not sorted yet. It's held in trust suspense.";
      return { ...b, amt, status, how, answer: a, ruleLabel: a?.source === "rule" && a.ruleId ? ruleName.get(a.ruleId) : null };
    });
    return { start, lines, ...p };
  });
}
