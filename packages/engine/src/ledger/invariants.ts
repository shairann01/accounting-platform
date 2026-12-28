/**
 * Ledger invariants (ACCOUNTING_ENGINE.md §10). Run after every test step and nightly in production.
 * Returns a list of violations; an empty list means the books are consistent.
 */
import type { Tx } from "../db/pool.js";

export interface Violation { invariant: string; detail: Record<string, unknown> }

export async function checkInvariants(tx: Tx, tenantId: string): Promise<Violation[]> {
  const v: Violation[] = [];

  // 1. Every entry balances per book and currency.
  for (const r of (await tx.query(
    `SELECT entry_id, book_id, currency, SUM(amount_minor) AS s FROM journal_line WHERE tenant_id = $1
      GROUP BY 1,2,3 HAVING SUM(amount_minor) <> 0`, [tenantId])).rows) {
    v.push({ invariant: "entry_balanced", detail: r });
  }

  // 3. Trust books hold only assets and liabilities (no manager revenue, expense or equity).
  for (const r of (await tx.query(
    `SELECT a.code FROM account a JOIN book b ON b.tenant_id = a.tenant_id AND b.id = a.book_id
      WHERE a.tenant_id = $1 AND b.kind = 'TRUST' AND a.type NOT IN ('ASSET','LIABILITY')`, [tenantId])).rows) {
    v.push({ invariant: "trust_book_assets_liabilities_only", detail: r });
  }

  // 4. Owner subledgers: every owner-funds line names an owner (so Σ subledgers = control by construction).
  for (const r of (await tx.query(
    `SELECT l.id FROM journal_line l JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
      WHERE l.tenant_id = $1 AND a.system_role IN ('owner_funds','owner_reserves','owner_payouts_pending')
        AND l.party_id IS NULL`, [tenantId])).rows) {
    v.push({ invariant: "owner_line_has_party", detail: r });
  }

  // 5. Due to Operating (trust) mirrors Due from Trust (operating) per entity.
  for (const r of (await tx.query(
    `SELECT b.legal_entity_id,
            COALESCE(SUM(l.amount_minor) FILTER (WHERE a.system_role = 'due_to_operating'), 0) AS due_to,
            COALESCE(SUM(l.amount_minor) FILTER (WHERE a.system_role = 'due_from_trust'), 0) AS due_from
       FROM journal_line l
       JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
       JOIN book b ON b.tenant_id = l.tenant_id AND b.id = l.book_id
      WHERE l.tenant_id = $1 AND a.system_role IN ('due_to_operating','due_from_trust')
      GROUP BY b.legal_entity_id
     HAVING COALESCE(SUM(l.amount_minor) FILTER (WHERE a.system_role = 'due_to_operating'), 0)
          + COALESCE(SUM(l.amount_minor) FILTER (WHERE a.system_role = 'due_from_trust'), 0) <> 0`,
    [tenantId])).rows) {
    v.push({ invariant: "due_to_due_from_mirror", detail: r });
  }

  // TRUST §5: Due to Operating may never go debit (trust would be funding the manager).
  for (const r of (await tx.query(
    `SELECT b.legal_entity_id, SUM(l.amount_minor) AS balance
       FROM journal_line l
       JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
       JOIN book b ON b.tenant_id = l.tenant_id AND b.id = l.book_id
      WHERE l.tenant_id = $1 AND a.system_role = 'due_to_operating'
      GROUP BY 1 HAVING SUM(l.amount_minor) > 0`, [tenantId])).rows) {
    v.push({ invariant: "trust_shortfall_due_to_operating_debit", detail: r });
  }

  // 6. No owner's funds balance is a debit (an owner may never borrow from other owners' money).
  for (const r of (await tx.query(
    `SELECT l.party_id, b.legal_entity_id, a.code, SUM(l.amount_minor) AS balance
       FROM journal_line l
       JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
       JOIN book b ON b.tenant_id = l.tenant_id AND b.id = l.book_id
      WHERE l.tenant_id = $1 AND a.system_role IN ('owner_funds','owner_reserves','owner_payouts_pending')
      GROUP BY 1,2,3 HAVING SUM(l.amount_minor) > 0`, [tenantId])).rows) {
    v.push({ invariant: "owner_balance_not_debit", detail: r });
  }

  // Taxes and guest deposits held may never be overdrawn, and suspense may not hide a shortfall.
  for (const r of (await tx.query(
    `SELECT a.code, a.system_role, SUM(l.amount_minor) AS balance
       FROM journal_line l JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
      WHERE l.tenant_id = $1 AND a.system_role IN ('taxes_payable','guest_deposits','suspense')
      GROUP BY 1,2 HAVING SUM(l.amount_minor) > 0`, [tenantId])).rows) {
    v.push({ invariant: r.system_role === "suspense" ? "trust_suspense_not_debit" : "trust_held_not_debit", detail: r });
  }

  // Trust cash may never be negative.
  for (const r of (await tx.query(
    `SELECT a.code, SUM(l.amount_minor) AS balance
       FROM journal_line l JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
      WHERE l.tenant_id = $1 AND a.system_role IN ('trust_cash','trust_cash_deposits')
      GROUP BY 1 HAVING SUM(l.amount_minor) < 0`, [tenantId])).rows) {
    v.push({ invariant: "trust_cash_not_negative", detail: r });
  }

  // 8. Every journal entry has a business event (FK guarantees it) and every event has a source or actor.
  for (const r of (await tx.query(
    `SELECT id FROM business_event WHERE tenant_id = $1 AND (originating_source = '' OR actor_id = '')`,
    [tenantId])).rows) {
    v.push({ invariant: "event_has_source_and_actor", detail: r });
  }

  return v;
}

/** Balance by account code for one entity (debit +, credit −). */
export async function trialBalance(
  tx: Tx, tenantId: string, legalEntityId: string,
): Promise<Array<{ book: string; code: string; name: string; balance: bigint }>> {
  const r = await tx.query(
    `SELECT b.kind AS book, a.code, a.name, COALESCE(SUM(l.amount_minor), 0) AS balance
       FROM account a JOIN book b ON b.tenant_id = a.tenant_id AND b.id = a.book_id
       LEFT JOIN journal_line l ON l.tenant_id = a.tenant_id AND l.account_id = a.id
      WHERE a.tenant_id = $1 AND b.legal_entity_id = $2
      GROUP BY 1,2,3 ORDER BY 1 DESC, 2`,
    [tenantId, legalEntityId],
  );
  return r.rows.map((x) => ({ book: x.book, code: x.code, name: x.name, balance: BigInt(x.balance) }));
}

/** Map of account code → balance, handy in tests. Zero balances omitted. */
export async function balancesByCode(tx: Tx, tenantId: string, legalEntityId: string): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  for (const r of await trialBalance(tx, tenantId, legalEntityId)) if (r.balance !== 0n) out[r.code] = r.balance;
  return out;
}

/** Owner subledger: balance per owner on owner-funds accounts. */
export async function ownerBalances(tx: Tx, tenantId: string): Promise<Map<string, bigint>> {
  const r = await tx.query(
    `SELECT l.party_id, SUM(l.amount_minor) AS balance
       FROM journal_line l JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
      WHERE l.tenant_id = $1 AND a.system_role = 'owner_funds' GROUP BY 1`,
    [tenantId],
  );
  return new Map(r.rows.map((x) => [x.party_id, BigInt(x.balance)]));
}
