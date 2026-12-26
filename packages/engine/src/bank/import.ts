/**
 * Lands bank statement transactions as evidence, says what each one is (rules, never guesses between
 * several candidates), and links Airbnb deposits to the Airbnb payouts they prove. Posts nothing.
 *
 * Problems raised:
 *  - bank_statement_gap                HIGH    this statement's opening balance isn't the previous statement's closing
 *  - airbnb_payout_not_in_bank         HIGH    Airbnb says it sent a payout to this account, no matching deposit
 *  - airbnb_deposit_not_in_export      MEDIUM  an Airbnb deposit with no payout in the Airbnb export we have
 *  - bank_match_ambiguous              MEDIUM  a deposit fits more than one payout (or the reverse)
 *  - trust_transfer_to_own_account     MEDIUM  money moved out of trust to another Lumina/personal account
 *  - trust_withdrawal_unidentified     HIGH    money left trust and we can't tell who received it
 */
import type pg from "pg";
import { withTenant, type Tx } from "../db/pool.js";
import { newId, sha256, canonicalJson } from "../db/ids.js";
import { openException, openNewException } from "../identity/registry.js";
import { formatMinor } from "../money/money.js";
import type { RelayStatement } from "./relay-statement.js";

export interface BankImportStats {
  transactions: number; new: number; payoutsMatched: number; airbnbDepositsUnmatched: number;
  payoutsNotInBank: number; ownerPayments: number; transfersOut: number; problemsOpened: number;
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** Who is on the other side of a bank line. Owner names match only when exactly one owner fits. */
export async function classify(tx: Tx, tenantId: string, description: string) {
  const d = description.trim();
  if (/^AIRBNB\b/i.test(d)) return { kind: "AIRBNB" };
  if (/^STRIPE\b/i.test(d)) return { kind: "STRIPE" };
  if (/^WANDER\b/i.test(d)) return { kind: "WANDER" };
  const last4 = /\((\d{4})\)\s*$/.exec(d)?.[1];
  if (last4) {
    const own = (await tx.query("SELECT id FROM financial_account WHERE tenant_id=$1 AND last4=$2", [tenantId, last4])).rows;
    if (own.length === 1) return { kind: "OWN_ACCOUNT", accountId: own[0].id as string };
  }
  const name = d.replace(/\(\d{4}\)\s*$/, "").replace(/\s+/g, " ").trim();
  if (name) {
    const owners = (await tx.query(
      `SELECT id FROM party WHERE tenant_id=$1 AND kind='OWNER' AND (norm_name(display_name)=norm_name($2) OR norm_name(display_name) LIKE norm_name($2) || ' %')`,
      [tenantId, name])).rows;
    if (owners.length === 1) return { kind: "OWNER", partyId: owners[0].id as string };
  }
  return { kind: "UNKNOWN" };
}

export async function importRelayStatement(db: pg.Pool, tenantId: string, st: RelayStatement, opts: { fileName: string; now?: Date }): Promise<BankImportStats> {
  const now = opts.now ?? new Date();
  return withTenant(db, tenantId, async (tx) => {
    const stats: BankImportStats = { transactions: st.txns.length, new: 0, payoutsMatched: 0, airbnbDepositsUnmatched: 0, payoutsNotInBank: 0, ownerPayments: 0, transfersOut: 0, problemsOpened: 0 };
    const ex = async (e: Parameters<typeof openException>[2]) => { if (await openException(tx, tenantId, e)) stats.problemsOpened++; };

    const acct = (await tx.query("SELECT id, label, purpose FROM financial_account WHERE tenant_id=$1 AND last4=$2 AND instrument IN ('CHECKING','SAVINGS')", [tenantId, st.accountLast4])).rows;
    if (acct.length !== 1) throw new Error(`No single known checking account ending ${st.accountLast4}; add it to config/lumina-financial-accounts.json first`);
    const account = acct[0];

    // Land the statement itself (period summary and rows) as evidence.
    const key = `${st.accountLast4}:${st.periodStart}:${st.periodEnd}`;
    const payload = { ...st, fileName: opts.fileName };
    const hash = sha256(payload);
    let conn = (await tx.query("SELECT id FROM connection WHERE tenant_id=$1 AND provider='relay' AND label='Relay statements'", [tenantId])).rows[0]?.id;
    if (!conn) { conn = newId(); await tx.query("INSERT INTO connection (tenant_id, id, provider, label, mode) VALUES ($1,$2,'relay','Relay statements','READ_ONLY')", [tenantId, conn]); }
    const prev = (await tx.query(
      "SELECT id, version, sha256 FROM raw_object WHERE tenant_id=$1 AND provider='relay' AND object_type='statement' AND provider_object_id=$2 ORDER BY version DESC LIMIT 1",
      [tenantId, key])).rows[0];
    let rawId: string = prev?.id;
    if (!prev || !Buffer.from(prev.sha256).equals(hash)) {
      rawId = newId();
      await tx.query(
        `INSERT INTO raw_object (tenant_id, id, provider, object_type, provider_object_id, version, previous_id, sha256, payload, fetched_at, source_channel, connection_id)
         VALUES ($1,$2,'relay','statement',$3,$4,$5,$6,$7,$8,'file',$9)`,
        [tenantId, rawId, key, (prev?.version ?? 0) + 1, prev?.id ?? null, hash, canonicalJson(payload), now, conn]);
    }

    // Continuity with the statement before it, when we have it.
    const before = (await tx.query(
      `SELECT payload->>'closingMinor' AS closing, payload->>'periodEnd' AS pe FROM raw_object
        WHERE tenant_id=$1 AND provider='relay' AND object_type='statement' AND payload->>'accountLast4'=$2 AND payload->>'periodEnd'=$3
        ORDER BY version DESC LIMIT 1`, [tenantId, st.accountLast4, addDays(st.periodStart, -1)])).rows[0];
    if (before && BigInt(before.closing) !== st.openingMinor) {
      await ex({ kind: "bank_statement_gap", severity: "HIGH", subjectType: "financial_account", subjectId: account.id,
        dedupeKey: `bank_statement_gap:${account.id}:${st.periodStart}`, amountAtRiskMinor: st.openingMinor - BigInt(before.closing),
        title: `${account.label}: the ${st.periodStart} statement opens at ${formatMinor(st.openingMinor)} but the previous one closed at ${formatMinor(BigInt(before.closing))}.` });
    }

    for (const t of st.txns) {
      const c = await classify(tx, tenantId, t.description);
      const r = await tx.query(
        `INSERT INTO bank_transaction (tenant_id, id, financial_account_id, posted_on, description, status, amount_minor, balance_after_minor,
           source, raw_object_id, counterparty_kind, counterparty_account_id, counterparty_party_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'relay_statement',$9,$10,$11,$12)
         ON CONFLICT (tenant_id, financial_account_id, posted_on, amount_minor, balance_after_minor) DO UPDATE
           SET counterparty_kind=EXCLUDED.counterparty_kind, counterparty_account_id=EXCLUDED.counterparty_account_id,
               counterparty_party_id=EXCLUDED.counterparty_party_id
           WHERE bank_transaction.counterparty_kind = 'UNKNOWN' AND EXCLUDED.counterparty_kind <> 'UNKNOWN'
         RETURNING id, (xmax = 0) AS inserted`,
        [tenantId, newId(), account.id, t.postedOn, t.description, t.status, t.amountMinor, t.balanceAfterMinor, rawId,
          c.kind, (c as any).accountId ?? null, (c as any).partyId ?? null]);
      if (r.rows[0]?.inserted) stats.new++;
      else if (r.rowCount) {
        // Now recognised: close the "can't tell who" problem it had.
        await tx.query(`UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution='{"reason":"recognised on re-import"}'
          WHERE tenant_id=$1 AND subject_id=$2 AND kind='trust_withdrawal_unidentified' AND status='OPEN'`, [tenantId, r.rows[0].id]);
      }
    }

    await reconcileAccountPeriod(tx, tenantId, account, st.periodStart, st.periodEnd, stats);
    return stats;
  });
}


/**
 * Says what the bank lines in a period are and links Airbnb deposits to payouts. Shared by statements and Plaid.
 */
export async function reconcileAccountPeriod(
  tx: Tx, tenantId: string, account: { id: string; label: string; purpose: string }, from: string, to: string, stats: BankImportStats,
  opts: { recheck?: boolean } = {}, // recheck: a routine second look, which doesn't bring back problems a person closed
): Promise<void> {
  const st = { periodStart: from, periodEnd: to };
  const settle = (kinds: string[], subjectId: string) => tx.query(
    `UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution='{"reason":"matched since"}' WHERE tenant_id=$1 AND status='OPEN' AND kind=ANY($2) AND subject_id=$3`,
    [tenantId, kinds, subjectId]);
  const ex = async (e: Parameters<typeof openException>[2]) => { if (await (opts.recheck ? openNewException : openException)(tx, tenantId, e)) stats.problemsOpened++; };
  // Lines nobody could name when they landed: an owner or account may have been added since.
  for (const u of (await tx.query(
    "SELECT id, description FROM bank_transaction WHERE tenant_id=$1 AND financial_account_id=$2 AND counterparty_kind='UNKNOWN' AND posted_on BETWEEN $3 AND $4",
    [tenantId, account.id, from, to])).rows) {
    const c = await classify(tx, tenantId, u.description);
    if (c.kind === "UNKNOWN") continue;
    await tx.query("UPDATE bank_transaction SET counterparty_kind=$3, counterparty_account_id=$4, counterparty_party_id=$5 WHERE tenant_id=$1 AND id=$2",
      [tenantId, u.id, c.kind, (c as any).accountId ?? null, (c as any).partyId ?? null]);
    await settle(["trust_withdrawal_unidentified"], u.id);
  }
  // Classified withdrawals out of trust.
  if (account.purpose === "TRUST") {
    const outs = (await tx.query(
      `SELECT b.id, b.posted_on::text AS d, b.description, b.amount_minor, b.counterparty_kind, fa.label AS to_label
         FROM bank_transaction b LEFT JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.counterparty_account_id
        WHERE b.tenant_id=$1 AND b.financial_account_id=$2 AND b.amount_minor < 0 AND b.posted_on BETWEEN $3 AND $4`,
      [tenantId, account.id, st.periodStart, st.periodEnd])).rows;
    for (const o of outs) {
      const amt = -BigInt(o.amount_minor);
      if (o.counterparty_kind === "OWNER") stats.ownerPayments++;
      else if (o.counterparty_kind === "OWN_ACCOUNT") {
        stats.transfersOut++;
        await ex({ kind: "trust_transfer_to_own_account", severity: "MEDIUM", subjectType: "bank_transaction", subjectId: o.id,
          dedupeKey: `bank_transaction:${o.id}:transfer_out`, amountAtRiskMinor: amt,
          title: `${formatMinor(amt)} moved from the trust account to ${o.to_label} on ${o.d}. Once the books are live this must be Lumina's earned fees for that period, or it's owners' money leaving trust.` });
      } else {
        await ex({ kind: "trust_withdrawal_unidentified", severity: "HIGH", subjectType: "bank_transaction", subjectId: o.id,
          dedupeKey: `bank_transaction:${o.id}:unidentified`, amountAtRiskMinor: amt,
          title: `${formatMinor(amt)} left the trust account on ${o.d} to "${o.description}", and we can't tell who that is. Say which owner or vendor it paid.` });
      }
    }
  }

  // Link Airbnb deposits to Airbnb payouts: exact amount, deposit between the payout day (−1) and arriving-by day (+3),
  // and only when the pairing is unique both ways.
  const deposits = (await tx.query(
    `SELECT b.id, b.posted_on::text AS d, b.amount_minor, b.description FROM bank_transaction b
      WHERE b.tenant_id=$1 AND b.financial_account_id=$2 AND b.counterparty_kind='AIRBNB' AND b.amount_minor > 0
        AND b.posted_on BETWEEN $3 AND $4
        AND NOT EXISTS (SELECT 1 FROM payout_bank_match m WHERE m.tenant_id=b.tenant_id AND m.bank_transaction_id=b.id)`,
    [tenantId, account.id, st.periodStart, st.periodEnd])).rows;
  const candidatesFor = async (dep: any) => (await tx.query(
    `SELECT o.id FROM ota_payout o WHERE o.tenant_id=$1 AND o.financial_account_id=$2 AND o.paid_out_minor=$3
        AND $4::date BETWEEN o.payout_date - 1 AND coalesce(o.arriving_date, o.payout_date + 7) + 3
        AND NOT EXISTS (SELECT 1 FROM payout_bank_match m WHERE m.tenant_id=o.tenant_id AND m.ota_payout_id=o.id)`,
    [tenantId, account.id, dep.amount_minor, dep.d])).rows.map((r) => r.id as string);
  for (const dep of deposits) {
    const cands = await candidatesFor(dep);
    if (cands.length === 1) {
      const back = deposits.filter((o) => o.amount_minor === dep.amount_minor && o.id !== dep.id);
      let rivals = 0;
      for (const o of back) if ((await candidatesFor(o)).includes(cands[0]!)) rivals++;
      if (rivals === 0) {
        await tx.query("INSERT INTO payout_bank_match (tenant_id, ota_payout_id, bank_transaction_id, method) VALUES ($1,$2,$3,'exact_amount_in_window')",
          [tenantId, cands[0], dep.id]);
        stats.payoutsMatched++;
        await settle(["airbnb_deposit_not_in_export", "bank_match_ambiguous"], dep.id);
        await settle(["airbnb_payout_not_in_bank", "payout_amount_revised"], cands[0]!);
        continue;
      }
    }
    if (cands.length > 1) {
      await ex({ kind: "bank_match_ambiguous", severity: "MEDIUM", subjectType: "bank_transaction", subjectId: dep.id,
        dedupeKey: `bank_transaction:${dep.id}:ambiguous`, amountAtRiskMinor: BigInt(dep.amount_minor),
        title: `The ${formatMinor(BigInt(dep.amount_minor))} Airbnb deposit on ${dep.d} fits ${cands.length} Airbnb payouts. Pick the right one.` });
      continue;
    }
    stats.airbnbDepositsUnmatched++;
    const other = /AIRBNB\s+(\d{4})/i.exec(dep.description)?.[1];
    await ex({ kind: "airbnb_deposit_not_in_export", severity: "MEDIUM", subjectType: "bank_transaction", subjectId: dep.id,
      dedupeKey: `bank_transaction:${dep.id}:not_in_export`, amountAtRiskMinor: BigInt(dep.amount_minor),
      title: `${formatMinor(BigInt(dep.amount_minor))} from Airbnb ("${dep.description}") reached the trust account on ${dep.d}, but it isn't in the Airbnb export we have${other ? ` (it looks like a second Airbnb account, ending ${other})` : ""}. Upload that account's export so we can tell which home it's for.` });
  }

  // Payouts Airbnb says it sent to this account during the statement, with no deposit.
  const missing = (await tx.query(
    `SELECT o.id, o.payout_date::text AS pd, o.arriving_date::text AS ad, o.paid_out_minor FROM ota_payout o
      WHERE o.tenant_id=$1 AND o.financial_account_id=$2 AND o.payout_date >= $3::date - 1
        AND coalesce(o.arriving_date, o.payout_date + 7) + 3 <= $4
        AND NOT EXISTS (SELECT 1 FROM payout_bank_match m WHERE m.tenant_id=o.tenant_id AND m.ota_payout_id=o.id)`,
    [tenantId, account.id, st.periodStart, st.periodEnd])).rows;
  for (const m of missing) {
    stats.payoutsNotInBank++;
    await ex({ kind: "airbnb_payout_not_in_bank", severity: "HIGH", subjectType: "ota_payout", subjectId: m.id,
      dedupeKey: `ota_payout:${m.id}:not_in_bank`, amountAtRiskMinor: BigInt(m.paid_out_minor),
      title: `Airbnb says it sent ${formatMinor(BigInt(m.paid_out_minor))} to ${account.label} on ${m.pd} (due by ${m.ad}), but no matching deposit is on the bank statement.` });
  }
}
