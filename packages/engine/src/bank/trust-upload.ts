/**
 * The web upload path for the trust account: a Relay CSV goes through the same import and checks as a statement,
 * then the trust book is posted from it. Read-only towards Relay.
 */
import type pg from "pg";
import { withTenant } from "../db/pool.js";
import { parseRelayCsv } from "./relay-csv.js";
import { importRelayStatement, reconcileAccountPeriod, type BankImportStats } from "./import.js";
import { postTrustFromBank, trustBankBalanceAt, type TrustPostStats } from "../ledger/trust-month.js";
import { postedStreamLines } from "../ledger/posting.js";
import { OPENING_STREAM } from "../golive/opening.js";

const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

export async function uploadTrustCsv(db: pg.Pool, tenantId: string, text: string, fileName: string): Promise<{ bank: BankImportStats; trust: TrustPostStats; from: string; to: string }> {
  const ctx = await withTenant(db, tenantId, async (tx) => {
    const acct = (await tx.query("SELECT last4 FROM financial_account WHERE tenant_id=$1 AND purpose='TRUST' AND instrument IN ('CHECKING','SAVINGS')", [tenantId])).rows;
    if (acct.length !== 1) throw new Error("The trust account isn't set up yet");
    const le = (await tx.query("SELECT id, books_start::text AS d FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenantId])).rows[0];
    return { last4: acct[0].last4 as string, le: le.id as string, start: le.d as string | null };
  });
  // First pass only to learn the first date, so the opening balance can be looked up for the day before it.
  const from = parseRelayCsv(text, { accountLast4: ctx.last4, openingMinor: 0n }).periodStart;
  const opening = await withTenant(db, tenantId, async (tx) => {
    const atBank = await trustBankBalanceAt(tx, tenantId, dayBefore(from));
    if (atBank != null) return atBank;
    if (ctx.start && from >= ctx.start) {
      const t1010 = (await postedStreamLines(tx, tenantId, OPENING_STREAM)).filter((l) => l.account === "T1010").reduce((s, l) => s + l.amountMinor, 0n);
      const anyBefore = (await tx.query(
        `SELECT 1 FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
          WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND b.posted_on >= $2 AND b.posted_on < $3 LIMIT 1`, [tenantId, ctx.start, from])).rows.length;
      if (!anyBefore && t1010) return t1010;
    }
    return null;
  });
  const st = parseRelayCsv(text, { accountLast4: ctx.last4, openingMinor: opening });
  const bank = await importRelayStatement(db, tenantId, st, { fileName });
  const trust = await withTenant(db, tenantId, (tx) => postTrustFromBank(tx, tenantId, ctx.le));
  return { bank, trust, from: st.periodStart, to: st.periodEnd };
}

/** After new Airbnb payouts arrive: match them to trust bank lines already loaded (since the books started), then post. */
export async function rematchAndPostTrust(db: pg.Pool, tenantId: string): Promise<TrustPostStats> {
  return withTenant(db, tenantId, async (tx) => {
    const le = (await tx.query("SELECT id, books_start::text AS d FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenantId])).rows[0];
    const acct = (await tx.query("SELECT id, label, purpose FROM financial_account WHERE tenant_id=$1 AND purpose='TRUST' AND instrument IN ('CHECKING','SAVINGS')", [tenantId])).rows;
    if (le?.d && acct.length === 1) {
      const span = (await tx.query("SELECT min(posted_on)::text AS a, max(posted_on)::text AS b FROM bank_transaction WHERE tenant_id=$1 AND financial_account_id=$2 AND posted_on >= $3",
        [tenantId, acct[0].id, le.d])).rows[0];
      if (span?.a) await reconcileAccountPeriod(tx, tenantId, acct[0], span.a, span.b, { transactions: 0, new: 0, payoutsMatched: 0, airbnbDepositsUnmatched: 0, payoutsNotInBank: 0, ownerPayments: 0, transfersOut: 0, problemsOpened: 0 });
    }
    return postTrustFromBank(tx, tenantId, le.id);
  });
}
