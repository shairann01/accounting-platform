/**
 * Plaid bank feed: connect a bank (read-only), pull posted transactions and balances, and run the same
 * reconciliation as bank statements. Pending transactions are skipped until they post. Nothing is posted
 * to the books here.
 */
import type pg from "pg";
import { withTenant, type Tx } from "../db/pool.js";
import { newId, sha256, canonicalJson } from "../db/ids.js";
import { openException } from "../identity/registry.js";
import { jsonNumberToMinor, formatMinor } from "../money/money.js";
import { classify, reconcileAccountPeriod, type BankImportStats } from "../bank/import.js";
import { seal, unseal } from "./secret-box.js";
import type { PlaidAccount, PlaidClient, PlaidTxn } from "./client.js";

/** Matches a Plaid account to a known Lumina account by its last four digits and kind. */
async function mapAccount(tx: Tx, tenantId: string, a: PlaidAccount, env: string): Promise<string | null> {
  // Plaid's sandbox test bank uses made-up numbers (its checking account ends 0000, like our real trust account), so sandbox accounts are never linked to real ones.
  if (env !== "production" || !a.mask) return null;
  const instrument = a.subtype === "savings" ? "SAVINGS" : a.type === "depository" ? "CHECKING" : null;
  if (!instrument) return null;
  const r = (await tx.query("SELECT id FROM financial_account WHERE tenant_id=$1 AND last4=$2 AND instrument=$3", [tenantId, a.mask, instrument])).rows;
  return r.length === 1 ? r[0].id : null;
}

async function upsertAccounts(tx: Tx, tenantId: string, itemRowId: string, accounts: PlaidAccount[], env: string) {
  for (const a of accounts) {
    const fa = await mapAccount(tx, tenantId, a, env);
    const cur = a.balances.current === null ? null : jsonNumberToMinor(a.balances.current, a.balances.iso_currency_code ?? "USD").amountMinor;
    const avail = a.balances.available === null ? null : jsonNumberToMinor(a.balances.available, a.balances.iso_currency_code ?? "USD").amountMinor;
    await tx.query(
      `INSERT INTO plaid_account (tenant_id, plaid_item_id, account_id, mask, name, subtype, financial_account_id, current_balance_minor, available_balance_minor, balance_as_of)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
       ON CONFLICT (tenant_id, account_id) DO UPDATE SET mask=EXCLUDED.mask, name=EXCLUDED.name, subtype=EXCLUDED.subtype,
         financial_account_id=coalesce(plaid_account.financial_account_id, EXCLUDED.financial_account_id),
         current_balance_minor=EXCLUDED.current_balance_minor, available_balance_minor=EXCLUDED.available_balance_minor, balance_as_of=now()`,
      [tenantId, itemRowId, a.account_id, a.mask, a.name, a.subtype, fa, cur, avail]);
    if (!fa && env === "production") {
      await openException(tx, tenantId, { kind: "plaid_account_unknown", severity: "LOW", subjectType: "plaid_account", subjectId: a.account_id,
        dedupeKey: `plaid_account_unknown:${a.account_id}`,
        title: `A connected bank account "${a.name}" ending ${a.mask ?? "?"} isn't on our list of accounts, so its transactions are ignored. Tell us what it's for if it matters.` });
    }
  }
}

/** Exchanges Plaid Link's one-time token, stores the access token encrypted, and records the accounts. */
export async function connectPlaidItem(db: pg.Pool, tenantId: string, client: PlaidClient, publicToken: string, by: string) {
  const { access_token, item_id } = await client.exchangePublicToken(publicToken);
  const acc = await client.accounts(access_token);
  return withTenant(db, tenantId, async (tx) => {
    const existing = (await tx.query("SELECT id FROM plaid_item WHERE tenant_id=$1 AND environment=$2 AND item_id=$3", [tenantId, client.env, item_id])).rows[0];
    const id = existing?.id ?? newId();
    if (existing) await tx.query("UPDATE plaid_item SET access_token_enc=$3 WHERE tenant_id=$1 AND id=$2", [tenantId, id, seal(access_token)]);
    else await tx.query(
      "INSERT INTO plaid_item (tenant_id, id, environment, item_id, institution_name, access_token_enc, connected_by) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [tenantId, id, client.env, item_id, acc.item?.institution_name ?? acc.item?.institution_id ?? null, seal(access_token), by]);
    await upsertAccounts(tx, tenantId, id, acc.accounts, client.env);
    return { plaidItemId: id, accounts: acc.accounts.map((a) => ({ name: a.name, mask: a.mask })) };
  });
}

export interface PlaidSyncStats extends BankImportStats { seenAtBank: number; pendingSkipped: number; attachedToStatementLines: number; removedByBank: number; changedByBank: number }

/** Pulls everything new since the last sync for one connection. Safe to run as often as needed. */
export async function syncPlaidItem(db: pg.Pool, tenantId: string, client: PlaidClient, plaidItemId: string, now = new Date()): Promise<PlaidSyncStats> {
  const item = await withTenant(db, tenantId, async (tx) => (await tx.query("SELECT access_token_enc, cursor FROM plaid_item WHERE tenant_id=$1 AND id=$2", [tenantId, plaidItemId])).rows[0]);
  if (!item) throw new Error("Unknown bank connection");
  const token = unseal(Buffer.from(item.access_token_enc));

  // Page through changes; if the data shifts mid-way Plaid asks us to restart from the original cursor.
  let added: PlaidTxn[] = [], modified: PlaidTxn[] = [], removed: { transaction_id: string }[] = [], cursor: string | null = item.cursor;
  for (let restart = 0; ; restart++) {
    try {
      added = []; modified = []; removed = []; cursor = item.cursor;
      for (;;) {
        const page = await client.syncPage(token, cursor);
        added.push(...page.added); modified.push(...page.modified); removed.push(...page.removed);
        cursor = page.next_cursor;
        if (!page.has_more) break;
      }
      break;
    } catch (e: any) {
      if (e?.code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && restart < 3) continue;
      throw e;
    }
  }
  const balances = await client.balances(token);

  return withTenant(db, tenantId, async (tx) => {
    const stats: PlaidSyncStats = { seenAtBank: added.length + modified.length, transactions: 0, new: 0, payoutsMatched: 0, airbnbDepositsUnmatched: 0, payoutsNotInBank: 0, ownerPayments: 0,
      transfersOut: 0, problemsOpened: 0, pendingSkipped: 0, attachedToStatementLines: 0, removedByBank: 0, changedByBank: 0 };
    await upsertAccounts(tx, tenantId, plaidItemId, balances.accounts, client.env);
    const accountMap = new Map((await tx.query(
      `SELECT pa.account_id, fa.id, fa.label, fa.purpose FROM plaid_account pa JOIN financial_account fa ON fa.tenant_id=pa.tenant_id AND fa.id=pa.financial_account_id
        WHERE pa.tenant_id=$1 AND pa.plaid_item_id=$2`, [tenantId, plaidItemId])).rows.map((r) => [r.account_id as string, r]));
    const span = new Map<string, { account: any; from: string; to: string }>();

    for (const t of [...added, ...modified]) {
      const account = accountMap.get(t.account_id);
      if (!account) continue;
      if (t.pending) { stats.pendingSkipped++; continue; }
      stats.transactions++;
      const amount = -jsonNumberToMinor(t.amount, t.iso_currency_code ?? "USD").amountMinor; // Plaid: positive = money out
      const description = (t.name ?? t.merchant_name ?? "").trim() || "(no description)";
      const known = (await tx.query("SELECT id, posted_on::text AS d, amount_minor FROM bank_transaction WHERE tenant_id=$1 AND provider_txn_id=$2", [tenantId, t.transaction_id])).rows[0];
      if (known) {
        if (known.d !== t.date || BigInt(known.amount_minor) !== amount) {
          stats.changedByBank++;
          await openException(tx, tenantId, { kind: "bank_transaction_changed", severity: "MEDIUM", subjectType: "bank_transaction", subjectId: known.id,
            dedupeKey: `bank_transaction:${known.id}:changed:${t.date}:${amount}`,
            title: `The bank changed a transaction we already had (${known.d}, ${formatMinor(BigInt(known.amount_minor))}) to ${t.date}, ${formatMinor(amount)}. Please check it.` });
        }
        continue;
      }
      // The same line may already be here from a statement: attach Plaid's id instead of duplicating it.
      const twin = (await tx.query(
        `SELECT id FROM bank_transaction WHERE tenant_id=$1 AND financial_account_id=$2 AND provider_txn_id IS NULL AND amount_minor=$3
            AND posted_on BETWEEN $4::date - 2 AND $4::date + 2 ORDER BY abs(posted_on - $4::date), posted_on LIMIT 2`,
        [tenantId, account.id, amount, t.date])).rows;
      if (twin.length >= 1) {
        await tx.query("UPDATE bank_transaction SET provider_txn_id=$3 WHERE tenant_id=$1 AND id=$2", [tenantId, twin[0].id, t.transaction_id]);
        stats.attachedToStatementLines++;
      } else {
        const payload = { ...t };
        const rawId = newId();
        await tx.query(
          `INSERT INTO raw_object (tenant_id, id, provider, object_type, provider_object_id, version, sha256, payload, fetched_at, source_channel)
           VALUES ($1,$2,'plaid','transaction',$3,1,$4,$5,$6,'api')
           ON CONFLICT (tenant_id, provider, object_type, provider_object_id, version) DO NOTHING`,
          [tenantId, rawId, t.transaction_id, sha256(payload), canonicalJson(payload), now]);
        const raw = (await tx.query("SELECT id FROM raw_object WHERE tenant_id=$1 AND provider='plaid' AND object_type='transaction' AND provider_object_id=$2 AND version=1", [tenantId, t.transaction_id])).rows[0].id;
        const c = await classify(tx, tenantId, description);
        await tx.query(
          `INSERT INTO bank_transaction (tenant_id, id, financial_account_id, posted_on, description, status, amount_minor, balance_after_minor,
             currency, source, raw_object_id, counterparty_kind, counterparty_account_id, counterparty_party_id, provider_txn_id)
           VALUES ($1,$2,$3,$4,$5,'Posted',$6,NULL,$7,'plaid',$8,$9,$10,$11,$12)`,
          [tenantId, newId(), account.id, t.date, description, amount, t.iso_currency_code ?? "USD", raw, c.kind,
            (c as any).accountId ?? null, (c as any).partyId ?? null, t.transaction_id]);
        stats.new++;
      }
      const s = span.get(account.id) ?? { account, from: t.date, to: t.date };
      if (t.date < s.from) s.from = t.date; if (t.date > s.to) s.to = t.date;
      span.set(account.id, s);
    }

    for (const r of removed) {
      const known = (await tx.query("SELECT id FROM bank_transaction WHERE tenant_id=$1 AND provider_txn_id=$2", [tenantId, r.transaction_id])).rows[0];
      if (!known) continue;
      stats.removedByBank++;
      await openException(tx, tenantId, { kind: "bank_transaction_removed", severity: "MEDIUM", subjectType: "bank_transaction", subjectId: known.id,
        dedupeKey: `bank_transaction:${known.id}:removed`, title: "The bank says a transaction we had was removed. Please check whether it really happened." });
    }

    // Look back two weeks so payouts whose deposits came just before this batch still find them.
    const back = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 14 * 86400000).toISOString().slice(0, 10);
    for (const s of span.values()) await reconcileAccountPeriod(tx, tenantId, s.account, back(s.from), s.to, stats);
    await tx.query("UPDATE plaid_item SET cursor=$3, last_synced_at=now() WHERE tenant_id=$1 AND id=$2", [tenantId, plaidItemId, cursor]);
    return stats;
  });
}
