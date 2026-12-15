import "server-only";
import { inTenant, maybeTenantId } from "./db";
import type { Tx } from "@lumina/engine/db/pool";
import { stayMoney, type StayMoney } from "@lumina/engine/reports/owner-money";
import { trustBankBalanceAt, unsortedTrustLines } from "@lumina/engine/ledger/trust-month";
import { listRules, TREATMENTS } from "@lumina/engine/bank/rules";
import jurisdictionsFile from "../../../config/lumina-tax-jurisdictions.json";

/**
 * Read-only views for the Lumina | Ledger pages. Before the books start (legal_entity.books_start) every owner/Lumina amount here is a
 * preview worked out from Guesty bookings and the commission terms: nothing is posted and no money moves.
 */

export const TZ = "America/Los_Angeles";

export interface Month { key: string; from: string; to: string; label: string; short: string; }

export function todayKey(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: TZ });
}

/** "2026-12" → the month's bounds; anything else → the current month in Pacific time. */
export function month(key?: string | null): Month {
  const k = key && /^\d{4}-\d{2}$/.test(key) ? key : todayKey().slice(0, 7);
  const [y, m] = k.split("-").map(Number) as [number, number];
  const from = `${k}-01`;
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
  const d = new Date(Date.UTC(y, m - 1, 15));
  return {
    key: k, from, to: next,
    label: d.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }),
    short: d.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }),
  };
}

export function shiftMonth(key: string, by: number): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  const t = y * 12 + (m - 1) + by;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

export function daysIn(m: Month): number {
  return Math.round((Date.parse(m.to) - Date.parse(m.from)) / 86400000);
}

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

export interface HomeMonth {
  propertyId: string; home: string; photoUrl: string | null; model: string | null;
  stays: number; nights: number; gross: bigint; taxes: bigint; channelFees: bigint; commission: bigint; lumina: bigint; owner: bigint;
  issues: string[]; problems: number; problemTitle: string | null;
}

function byHome(stays: StayMoney[]): Map<string, HomeMonth> {
  const m = new Map<string, HomeMonth>();
  for (const s of stays) {
    const h = m.get(s.propertyId) ?? {
      propertyId: s.propertyId, home: s.home, photoUrl: s.photoUrl, model: s.model, stays: 0, nights: 0,
      gross: 0n, taxes: 0n, channelFees: 0n, commission: 0n, lumina: 0n, owner: 0n, issues: [], problems: 0, problemTitle: null,
    };
    h.stays++; h.nights += s.nights; h.gross += s.payout; h.taxes += s.taxes; h.channelFees += s.channelFeeOwner;
    h.commission += s.commission; h.lumina += s.luminaNet; h.owner += s.ownerNet;
    if (s.issue && !h.issues.includes(s.issue)) h.issues.push(s.issue);
    m.set(s.propertyId, h);
  }
  return m;
}

/** Short, friendly labels and the one-click fix each open problem kind points to. */
export const NEED_ACTIONS: Record<string, { label: string; href: string }> = {
  airbnb_deposit_not_in_export: { label: "Add Airbnb file", href: "/reconcile#upload" },
  security_deposit_in_invoice: { label: "Review deposit", href: "/problems" },
  trust_transfer_to_own_account: { label: "Explain transfer", href: "/problems" },
  owner_payouts_not_seen: { label: "Check payouts", href: "/problems" },
  airbnb_amount_differs: { label: "Compare", href: "/problems" },
  ownership_shares_assumed: { label: "Confirm shares", href: "/owners" },
  unknown_fee_type: { label: "Name the fee", href: "/problems" },
  plaid_account_unknown: { label: "Label account", href: "/bank" },
  ota_resolution_adjustment: { label: "Review", href: "/problems" },
  model_missing: { label: "Set up home", href: "/properties" },
};

async function trustBank(tx: Tx, t: string) {
  const live = (await tx.query(
    `SELECT a.current_balance_minor AS bal, a.balance_as_of AS asof FROM plaid_account a JOIN plaid_item i ON i.tenant_id=a.tenant_id AND i.id=a.plaid_item_id
       JOIN financial_account fa ON fa.tenant_id=a.tenant_id AND fa.id=a.financial_account_id
      WHERE a.tenant_id=$1 AND i.environment='production' AND fa.purpose='TRUST' ORDER BY a.balance_as_of DESC NULLS LAST LIMIT 1`, [t])).rows[0];
  if (live?.bal != null) return { balance: BigInt(live.bal), asOf: String(live.asof ?? "").slice(0, 10), source: "Relay, live" };
  const st = (await tx.query(
    `SELECT max(b.posted_on)::text AS d FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
      WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND b.balance_after_minor IS NOT NULL`, [t])).rows[0];
  if (st?.d) {
    const bal = await trustBankBalanceAt(tx, t, st.d);
    if (bal != null) return { balance: bal, asOf: st.d as string, source: "Relay" };
  }
  return null;
}

async function needs(tx: Tx, t: string, limit: number) {
  return (await tx.query(
    `SELECT e.id, e.kind, e.severity, e.title, e.amount_at_risk_minor, p.display_name AS home
       FROM exception e LEFT JOIN property p ON p.tenant_id=e.tenant_id AND p.id=e.property_id
      WHERE e.tenant_id=$1 AND e.status='OPEN' AND e.severity IN ('CRITICAL','HIGH','MEDIUM')
      ORDER BY CASE e.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 ELSE 2 END, e.amount_at_risk_minor DESC NULLS LAST, e.opened_at
      LIMIT $2`, [t, limit])).rows;
}

async function propertyProblems(tx: Tx, t: string) {
  const rows = (await tx.query(
    `SELECT property_id, count(*)::int AS n, (array_agg(kind ORDER BY severity, opened_at))[1] AS kind FROM exception
      WHERE tenant_id=$1 AND status='OPEN' AND property_id IS NOT NULL AND severity IN ('CRITICAL','HIGH','MEDIUM') GROUP BY 1`, [t])).rows;
  return new Map(rows.map((r: any) => [r.property_id as string, { n: r.n as number, kind: r.kind as string }]));
}

export async function ledgerToday(key?: string | null) {
  if (!(await maybeTenantId())) return null;
  const m = month(key);
  return inTenant(async (tx, t) => {
    const stays = await stayMoney(tx, t, m.from, m.to);
    const homes = [...byHome(stays).values()];
    const probs = await propertyProblems(tx, t);
    for (const h of homes) { const p = probs.get(h.propertyId); if (p) { h.problems = p.n; h.problemTitle = p.kind; } }
    homes.sort((a, b) => Number(b.gross - a.gross));
    const custodial = stays.filter((s) => s.model === "CUSTODIAL");
    const owners = new Set(custodial.flatMap((s) => s.owners.map((o) => o.partyId)));
    const clean = stays.filter((s) => !s.issue).length;
    const k = (await tx.query(
      `SELECT (SELECT count(*) FROM property WHERE tenant_id=$1)::int AS homes,
              (SELECT count(*) FROM exception WHERE tenant_id=$1 AND status='OPEN' AND severity IN ('CRITICAL','HIGH','MEDIUM'))::int AS needs,
              (SELECT count(*) FROM exception WHERE tenant_id=$1 AND status='OPEN')::int AS open_all,
              (SELECT books_start::text FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1) AS books_start,
              (SELECT count(*) FROM ota_payout_line l JOIN ota_payout o ON o.tenant_id=l.tenant_id AND o.id=l.payout_id
                 WHERE l.tenant_id=$1 AND o.payout_date >= $2 AND o.payout_date < $3 AND l.confirmation_code IS NOT NULL)::int AS lines,
              (SELECT count(*) FROM ota_payout_line l JOIN ota_payout o ON o.tenant_id=l.tenant_id AND o.id=l.payout_id
                 WHERE l.tenant_id=$1 AND o.payout_date >= $2 AND o.payout_date < $3 AND l.reservation_id IS NOT NULL)::int AS lines_matched,
              (SELECT count(*) FROM bank_transaction b WHERE b.tenant_id=$1 AND b.posted_on >= $2 AND b.posted_on < $3)::int AS bank_lines,
              (SELECT count(*) FROM bank_transaction b WHERE b.tenant_id=$1 AND b.posted_on >= $2 AND b.posted_on < $3 AND b.counterparty_kind IS NOT NULL)::int AS bank_known,
              (SELECT max(finished_at) FROM sync_run WHERE tenant_id=$1 AND status='SUCCEEDED') AS last_sync`, [t, m.from, m.to])).rows[0];
    const bank = await trustBank(tx, t);
    const { openingSummary } = await import("@lumina/engine/golive/opening");
    const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0]?.id as string | undefined;
    const opening = le ? await openingSummary(tx, t, le) : null;
    const tb = (await tx.query(
      `SELECT sum(l.amount_minor) FILTER (WHERE a.code='T1010') AS cash, -sum(l.amount_minor) FILTER (WHERE a.code IN ('T2100','T2200','T2010')) AS owed
         FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id WHERE l.tenant_id=$1`, [t])).rows[0];
    const books = { cash: BigInt(tb?.cash ?? 0), owed: BigInt(tb?.owed ?? 0) };
    return {
      m, homes, stays: stays.length, clean, autoPct: stays.length ? Math.round((clean / stays.length) * 100) : 100,
      owed: sum(custodial.map((s) => s.ownerNet)), owners: owners.size,
      lumina: sum(stays.map((s) => s.luminaNet)), commission: sum(stays.map((s) => s.commission)),
      needs: await needs(tx, t, 4), k, bank, opening, books, holds: (await bankHolds(tx, t)).size,
    };
  });
}

/** Airbnb deposits with their bookings, for the Reconcile page. */
export async function reconcileData(payoutId?: string | null) {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const recent = (await tx.query(
      `SELECT o.id, o.payout_date::text AS d, o.paid_out_minor, o.reference_code, o.destination_last4,
              fa.label AS account, fa.purpose,
              (SELECT count(*) FROM ota_payout_line l WHERE l.tenant_id=o.tenant_id AND l.payout_id=o.id AND l.confirmation_code IS NOT NULL)::int AS n,
              (SELECT count(*) FROM ota_payout_line l WHERE l.tenant_id=o.tenant_id AND l.payout_id=o.id AND l.reservation_id IS NOT NULL)::int AS matched,
              EXISTS (SELECT 1 FROM payout_bank_match pm WHERE pm.tenant_id=o.tenant_id AND pm.ota_payout_id=o.id) AS in_bank
         FROM ota_payout o LEFT JOIN financial_account fa ON fa.tenant_id=o.tenant_id AND fa.id=o.financial_account_id
        WHERE o.tenant_id=$1 ORDER BY o.payout_date DESC, o.paid_out_minor DESC LIMIT 40`, [t])).rows;
    const pick = recent.find((r: any) => r.id === payoutId)
      ?? recent.find((r: any) => r.purpose === "TRUST" && r.n >= 4) ?? recent.find((r: any) => r.purpose === "TRUST" && r.n > 1) ?? recent[0] ?? null;
    let lines: any[] = [];
    let where = { owners: 0n, commission: 0n, cleaning: 0n, lumina: 0n, other: 0n };
    if (pick) {
      lines = (await tx.query(
        `SELECT l.line_no, l.kind, l.confirmation_code, l.listing_title, l.stay_start::text AS s, l.stay_end::text AS e, l.nights,
                l.amount_minor, l.gross_minor, l.service_fee_minor, l.channel_remitted_tax_minor, l.reservation_id, l.operating_model,
                p.display_name AS home, p.photo_url
           FROM ota_payout_line l LEFT JOIN property p ON p.tenant_id=l.tenant_id AND p.id=l.property_id
          WHERE l.tenant_id=$1 AND l.payout_id=$2 ORDER BY l.line_no`, [t, pick.id])).rows;
      const ids = lines.map((l) => l.reservation_id).filter(Boolean);
      if (ids.length) {
        const sm = await stayMoney(tx, t, "1900-01-01", "2999-01-01", { reservationIds: ids });
        for (const s of sm) {
          if (s.model === "CUSTODIAL") { where.owners += s.ownerNet; where.commission += s.commission; where.cleaning += s.luminaNet - s.commission; }
          else if (s.model === "ARBITRAGE") where.lumina += s.luminaNet;
          else { where.commission += s.luminaNet; where.owners += s.ownerNet; }
        }
      }
      const explained = where.owners + where.commission + where.cleaning + where.lumina;
      where.other = BigInt(pick.paid_out_minor) - explained;
    }
    const k = (await tx.query(
      `SELECT (SELECT count(*) FROM ota_payout_line WHERE tenant_id=$1 AND confirmation_code IS NOT NULL)::int AS lines,
              (SELECT count(*) FROM ota_payout_line WHERE tenant_id=$1 AND reservation_id IS NOT NULL)::int AS matched,
              (SELECT count(*) FROM ota_payout WHERE tenant_id=$1)::int AS payouts,
              (SELECT max(payout_date)::text FROM ota_payout WHERE tenant_id=$1) AS latest,
              (SELECT count(*) FROM exception WHERE tenant_id=$1 AND status='OPEN')::int AS open_all,
              (SELECT count(*) FROM exception WHERE tenant_id=$1 AND status='OPEN' AND severity IN ('CRITICAL','HIGH','MEDIUM'))::int AS needs,
              (SELECT count(*) FROM bank_transaction WHERE tenant_id=$1)::int AS bank_lines,
              (SELECT count(*) FROM plaid_item WHERE tenant_id=$1 AND environment='production')::int AS live_banks,
              (SELECT max(finished_at) FROM sync_run WHERE tenant_id=$1 AND status='SUCCEEDED') AS last_sync`, [t])).rows[0];
    const rules = (await tx.query(
      `SELECT a.alias, a.source, p.display_name AS home FROM property_alias a JOIN property p ON p.tenant_id=a.tenant_id AND p.id=a.property_id
        WHERE a.tenant_id=$1 AND a.alias_kind='airbnb_title' AND NOT EXISTS (SELECT 1 FROM management_agreement m WHERE m.tenant_id=a.tenant_id
          AND m.property_id=a.property_id AND m.operating_model='EXCLUDED') ORDER BY a.alias LIMIT 4`, [t])).rows;
    const accounts = (await tx.query("SELECT label, purpose, last4 FROM financial_account WHERE tenant_id=$1 ORDER BY purpose, label", [t])).rows;
    const problems = (await tx.query(
      `SELECT kind, count(*)::int AS n FROM exception WHERE tenant_id=$1 AND status='OPEN' GROUP BY 1 ORDER BY 2 DESC LIMIT 6`, [t])).rows;
    const learned = await listRules(tx, t);
    return { recent, pick, lines, where, k, rules, accounts, problems, learned };
  });
}

export interface OwnerRun {
  partyId: string; name: string; homes: Array<{ id: string; name: string; photoUrl: string | null }>;
  amount: bigint; stays: number; issues: string[];
  /** Owner charges this month (repairs, supplies, work orders), already taken off amount. */
  charges?: bigint;
  /** Owner's money per home this month, for the reserve. */
  byHome?: Map<string, { amount: bigint; shareBps: number }>;
  reserve?: bigint; send?: bigint; hold?: string | null;
}

/** Runs above this total need two different people to approve. */
export const SECOND_APPROVER_OVER_MINOR = 2_500_000n;

/** What a payout run for the month would pay each owner of a managed (trust) home. Preview only. */
export async function payoutRun(key?: string | null) {
  if (!(await maybeTenantId())) return null;
  const m = month(key);
  return inTenant(async (tx, t) => {
    const stays = (await stayMoney(tx, t, m.from, m.to)).filter((s) => s.model === "CUSTODIAL");
    const map = new Map<string, OwnerRun>();
    const noOwner: StayMoney[] = [];
    for (const s of stays) {
      if (!s.owners.length) { noOwner.push(s); continue; }
      for (const o of s.owners) {
        const r: OwnerRun = map.get(o.partyId) ?? { partyId: o.partyId, name: o.name, homes: [], amount: 0n, stays: 0, issues: [] };
        if (!r.homes.some((h) => h.id === s.propertyId)) r.homes.push({ id: s.propertyId, name: s.home, photoUrl: s.photoUrl });
        r.amount += o.amount; r.stays++;
        r.byHome ??= new Map();
        const bh = r.byHome.get(s.propertyId) ?? { amount: 0n, shareBps: o.shareBps };
        bh.amount += o.amount; r.byHome.set(s.propertyId, bh);
        map.set(o.partyId, r);
      }
    }
    for (const s of stays.filter((x) => x.issue)) {
      const owners = (await tx.query(
        `SELECT o.owner_party_id, pa.display_name FROM ownership o JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
          WHERE o.tenant_id=$1 AND o.property_id=$2 AND o.valid_from <= $3 AND (o.valid_to IS NULL OR o.valid_to > $3)`, [t, s.propertyId, s.checkIn])).rows;
      for (const o of owners) {
        const r: OwnerRun = map.get(o.owner_party_id) ?? { partyId: o.owner_party_id, name: String(o.display_name).replace(/\s+/g, " "), homes: [], amount: 0n, stays: 0, issues: [] };
        if (!r.homes.some((h) => h.id === s.propertyId)) r.homes.push({ id: s.propertyId, name: s.home, photoUrl: s.photoUrl });
        if (!r.issues.includes(s.issue!)) r.issues.push(s.issue!);
        map.set(o.owner_party_id, r);
      }
    }
    // Owner charges this month (repairs, supplies, work orders) come off each owner's payout by their share.
    const { allocate } = await import("@lumina/engine/money/money");
    for (const c of (await tx.query(
      `SELECT c.property_id, (c.cost_minor + c.markup_minor + c.labor_minor) AS total, c.charge_on::text AS d FROM owner_charge c
        WHERE c.tenant_id=$1 AND c.voided_at IS NULL AND c.charge_on >= $2 AND c.charge_on < $3
          AND (SELECT operating_model FROM management_agreement m WHERE m.tenant_id=c.tenant_id AND m.property_id=c.property_id AND m.valid_from <= c.charge_on AND (m.valid_to IS NULL OR m.valid_to > c.charge_on)) = 'CUSTODIAL'`,
      [t, m.from, m.to])).rows) {
      const owners = (await tx.query(
        `SELECT o.owner_party_id, o.share_bps, pa.display_name FROM ownership o JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
          WHERE o.tenant_id=$1 AND o.property_id=$2 AND o.valid_from <= $3 AND (o.valid_to IS NULL OR o.valid_to > $3) ORDER BY o.owner_party_id`, [t, c.property_id, c.d])).rows;
      if (!owners.length) continue;
      const parts = allocate(BigInt(c.total), owners.map((o) => ({ key: o.owner_party_id as string, weight: BigInt(o.share_bps) })));
      for (const [i, o] of owners.entries()) {
        const r: OwnerRun = map.get(o.owner_party_id) ?? { partyId: o.owner_party_id, name: String(o.display_name).replace(/\s+/g, " "), homes: [], amount: 0n, stays: 0, issues: [] };
        const amt = parts[i]!.amountMinor;
        r.amount -= amt; r.charges = (r.charges ?? 0n) + amt;
        r.byHome ??= new Map();
        const bh = r.byHome.get(c.property_id) ?? { amount: 0n, shareBps: o.share_bps };
        bh.amount -= amt; r.byHome.set(c.property_id, bh);
        map.set(o.owner_party_id, r);
      }
    }
    const runs = [...map.values()].sort((a, b) => Number(b.amount - a.amount));
    const reserves = await reserveTargets(tx, t);
    const holds = await bankHolds(tx, t);
    for (const r of runs) {
      let kept = 0n;
      for (const [pid, h] of r.byHome ?? []) {
        const target = ((reserves.get(pid) ?? 0n) * BigInt(h.shareBps)) / 10000n;
        kept += h.amount > 0n ? (target < h.amount ? target : h.amount) : 0n;
      }
      r.reserve = kept; r.send = r.amount - kept;
      r.hold = holds.get(r.partyId) ?? null;
    }
    const bank = await trustBank(tx, t);
    const booksStart = (await tx.query("SELECT books_start::text AS b FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0]?.b ?? null;
    const total = sum(runs.map((r) => r.send ?? r.amount));
    const approvals = (await tx.query(
      "SELECT approver, approved_at FROM payout_run_approval WHERE tenant_id=$1 AND month=$2 AND total_minor=$3 ORDER BY approved_at", [t, m.key, total.toString()])).rows;
    const ok = (r: OwnerRun) => !r.issues.length && !r.hold && (r.send ?? 0n) > 0n;
    return {
      m, runs, total, reserveTotal: sum(runs.map((r) => r.reserve ?? 0n)), ready: runs.filter(ok).length,
      readyTotal: sum(runs.filter(ok).map((r) => r.send ?? 0n)), bank, booksStart, noOwner: noOwner.length,
      approvals, approvalsNeeded: total > SECOND_APPROVER_OVER_MINOR ? 2 : 1,
    };
  });
}

/** Current reserve target per home. */
export async function reserveTargets(tx: Tx, t: string): Promise<Map<string, bigint>> {
  const rows = (await tx.query(
    `SELECT DISTINCT ON (property_id) property_id, target_minor FROM owner_reserve WHERE tenant_id=$1 AND valid_from <= current_date
      ORDER BY property_id, valid_from DESC, created_at DESC`, [t])).rows;
  return new Map(rows.map((r: any) => [r.property_id as string, BigInt(r.target_minor)]));
}

/** Owners whose latest bank change hasn't been confirmed by phone: their payouts wait. */
export async function bankHolds(tx: Tx, t: string): Promise<Map<string, string>> {
  const rows = (await tx.query(
    `SELECT DISTINCT ON (party_id) party_id, bank_name, last4, verified_at, created_at FROM owner_bank_change WHERE tenant_id=$1
      ORDER BY party_id, created_at DESC`, [t])).rows;
  return new Map(rows.filter((r: any) => !r.verified_at).map((r: any) => [r.party_id as string, `New bank ${r.bank_name} …${r.last4}, not confirmed by phone`]));
}

/** Managed and co-hosted homes with their owners, for the statement picker. */
export async function statementHomes() {
  if (!(await maybeTenantId())) return [];
  return inTenant(async (tx, t) => (await tx.query(
    `SELECT p.id, p.display_name, p.photo_url, m.operating_model AS model,
            string_agg(pa.display_name, ' & ' ORDER BY pa.display_name) AS owners
       FROM property p JOIN management_agreement m ON m.tenant_id=p.tenant_id AND m.property_id=p.id
         AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date)
       LEFT JOIN ownership o ON o.tenant_id=p.tenant_id AND o.property_id=p.id AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date)
       LEFT JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
      WHERE p.tenant_id=$1 AND m.operating_model IN ('CUSTODIAL','NON_CUSTODIAL_SPLIT','NON_CUSTODIAL_INVOICE')
      GROUP BY p.id, p.display_name, p.photo_url, m.operating_model ORDER BY p.display_name`, [t])).rows);
}

/** One home's owner statement draft for a month, with the month before and the last 12 months for context. */
export async function statementData(propertyId: string, key?: string | null) {
  const m = month(key);
  const yearStart = `${m.key.slice(0, 4)}-01-01`;
  const first = month(shiftMonth(m.key, -11));
  return inTenant(async (tx, t) => {
    const p = (await tx.query("SELECT id, display_name, photo_url, address FROM property WHERE tenant_id=$1 AND id=$2", [t, propertyId])).rows[0];
    if (!p) return null;
    const from = first.from < yearStart ? first.from : yearStart;
    const all = await stayMoney(tx, t, from, shiftMonth(m.key, 2) + "-01", { propertyId }); // stays that start this month can end next month
    // A stay belongs to the month it starts in (how Lumina's owner statements have always counted it).
    const inM = (s: StayMoney, mm: Month) => s.checkIn >= mm.from && s.checkIn < mm.to;
    const cur = all.filter((s) => inM(s, m));
    const prevM = month(shiftMonth(m.key, -1));
    const prev = all.filter((s) => inM(s, prevM));
    const months: Array<{ key: string; short: string; owner: bigint }> = [];
    for (let i = 11; i >= 0; i--) {
      const mm = month(shiftMonth(m.key, -i));
      months.push({ key: mm.key, short: mm.short, owner: sum(all.filter((s) => inM(s, mm)).map((s) => s.ownerNet)) });
    }
    const owners = (await tx.query(
      `SELECT pa.id, pa.display_name, o.share_bps FROM ownership o JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
        WHERE o.tenant_id=$1 AND o.property_id=$2 AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date) ORDER BY pa.display_name`, [t, propertyId])).rows;
    const model = (await tx.query(
      `SELECT operating_model FROM management_agreement WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)`,
      [t, propertyId, m.from < todayKey() ? m.from : todayKey()])).rows[0]?.operating_model ?? null;
    const next = (await tx.query(
      `SELECT r.check_in::text AS ci, r.check_out::text AS co, r.nights, r.channel FROM reservation r
        WHERE r.tenant_id=$1 AND r.property_id=$2 AND r.status='confirmed' AND r.check_in >= current_date ORDER BY r.check_in LIMIT 3`, [t, propertyId])).rows;
    const ytd = sum(all.filter((s) => s.checkIn >= yearStart && s.checkIn < m.to).map((s) => s.ownerNet));
    const nextIds = next.length ? await stayMoney(tx, t, todayKey(), "2999-01-01", { propertyId }) : [];
    const { listCharges } = await import("@lumina/engine/expenses/charges");
    const charges = await listCharges(tx, t, { propertyId, from: m.from, to: m.to });
    const { getStatement, statementSettings, commissionAdjustment } = await import("@lumina/engine/reports/statements");
    const draft = await getStatement(tx, t, propertyId, m.key);
    const adjustment = commissionAdjustment(cur, draft.lines);
    // Homes charged a flat actual cleaning cost per stay (owner stays included): offer it as one line until one exists.
    const perStay = cur.find((s) => s.cleaningCostPerStay)?.cleaningCostPerStay ?? null;
    const cleaned = cur.filter((s) => !s.ownerCollected).length; // a stay the owner took payment for is the owner's to clean
    const cleaningSuggestion = perStay && cleaned && !draft.lines.some((l: any) => l.section === "CLEANING")
      ? { count: cleaned, eachMinor: perStay, totalMinor: perStay * BigInt(cleaned) } : null;
    const settings = await statementSettings(tx, t);
    const booksStart = (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0]?.d as string | null;
    return { p, m, prevM, cur, prev, months, owners, model, next, nextMoney: nextIds.filter((s) => s.checkIn >= todayKey()).slice(0, 3), ytd, daysInMonth: daysIn(m), charges, draft, settings, booksStart, adjustment, cleaningSuggestion };
  });
}

/** Occupancy-tax and 1099 preview. */
export async function taxData(year: number) {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const stays = await stayMoney(tx, t, `${year}-01-01`, `${year + 1}-01-01`);
    const addr = new Map((await tx.query("SELECT id, address->>'city' AS city, address->>'state' AS state FROM property WHERE tenant_id=$1", [t])).rows
      .map((r: any) => [r.id as string, { city: r.city as string | null, state: r.state as string | null }]));
    const homes = new Map<string, { home: string; city: string | null; state: string | null; photoUrl: string | null; model: string | null; byMonth: Map<string, bigint>; taxes: bigint; rent: bigint }>();
    for (const s of stays) {
      const a = addr.get(s.propertyId) ?? { city: null, state: null };
      const h = homes.get(s.propertyId) ?? { home: s.home, city: a.city, state: a.state, photoUrl: s.photoUrl, model: s.model, byMonth: new Map(), taxes: 0n, rent: 0n };
      const mk = s.checkOut.slice(0, 7);
      h.byMonth.set(mk, (h.byMonth.get(mk) ?? 0n) + s.taxes);
      h.taxes += s.taxes; h.rent += s.payout - s.taxes;
      homes.set(s.propertyId, h);
    }
    const remitted = (await tx.query(
      `SELECT coalesce(p.display_name, l.listing_title) AS home, sum(l.channel_remitted_tax_minor) AS amt
         FROM ota_payout_line l JOIN ota_payout o ON o.tenant_id=l.tenant_id AND o.id=l.payout_id LEFT JOIN property p ON p.tenant_id=l.tenant_id AND p.id=l.property_id
        WHERE l.tenant_id=$1 AND extract(year FROM o.payout_date)=$2 AND l.channel_remitted_tax_minor IS NOT NULL AND l.channel_remitted_tax_minor <> 0 AND coalesce(l.operating_model,'') <> 'EXCLUDED'
        GROUP BY 1 ORDER BY 2 DESC`, [t, year])).rows;
    const owners = new Map<string, { name: string; amount: bigint; homes: Set<string> }>();
    for (const s of stays) for (const o of s.owners) {
      const r = owners.get(o.partyId) ?? { name: o.name, amount: 0n, homes: new Set() };
      r.amount += o.amount; r.homes.add(s.home); owners.set(o.partyId, r);
    }
    return {
      homes: [...homes.values()].filter((h) => h.model !== "EXCLUDED").sort((a, b) => Number(b.taxes - a.taxes)),
      remitted, owners: [...owners.entries()].map(([id, o]) => ({ id, ...o, homes: [...o.homes] })).sort((a, b) => Number(b.amount - a.amount)),
    };
  });
}

/** Per-home P&L for a range of months plus the monthly totals. */
export async function reportData(fromKey: string, toKey: string) {
  if (!(await maybeTenantId())) return null;
  const a = month(fromKey), b = month(toKey);
  return inTenant(async (tx, t) => {
    const stays = await stayMoney(tx, t, a.from, b.to);
    const homes = [...byHome(stays).values()].sort((x, y) => Number(y.gross - x.gross));
    const months: Array<{ key: string; label: string; gross: bigint; lumina: bigint; owner: bigint; nights: number; stays: number }> = [];
    for (let k = a.key; k <= b.key; k = shiftMonth(k, 1)) {
      const mm = month(k);
      const xs = stays.filter((s) => s.checkOut >= mm.from && s.checkOut < mm.to);
      months.push({ key: k, label: mm.label, gross: sum(xs.map((s) => s.payout)), lumina: sum(xs.map((s) => s.luminaNet)), owner: sum(xs.map((s) => s.ownerNet)), nights: xs.reduce((n, s) => n + s.nights, 0), stays: xs.length });
    }
    const range = await tx.query("SELECT min(check_out)::text AS a, max(check_out)::text AS b FROM reservation WHERE tenant_id=$1 AND status='confirmed'", [t]);
    return { a, b, homes, months, dataFrom: range.rows[0]?.a ?? null, dataTo: range.rows[0]?.b ?? null };
  });
}

/** Everything Ask Ledger may quote: homes, owners, and stays in a range. */
export async function askContext(from: string, to: string) {
  return inTenant(async (tx, t) => {
    const homes = (await tx.query("SELECT id, display_name FROM property WHERE tenant_id=$1", [t])).rows as Array<{ id: string; display_name: string }>;
    const owners = (await tx.query("SELECT DISTINCT pa.id, pa.display_name FROM party pa JOIN ownership o ON o.tenant_id=pa.tenant_id AND o.owner_party_id=pa.id WHERE pa.tenant_id=$1", [t])).rows as Array<{ id: string; display_name: string }>;
    const stays = await stayMoney(tx, t, from, to);
    return { homes, owners, stays };
  });
}

/** Owners with their homes' photos and this month's preview payout. */
export async function ownersOverview(key?: string | null) {
  if (!(await maybeTenantId())) return null;
  const m = month(key);
  return inTenant(async (tx, t) => {
    const owners = (await tx.query(
      `SELECT pa.id, pa.display_name,
              json_agg(json_build_object('id', p.id, 'name', p.display_name, 'photo', p.photo_url, 'share', o.share_bps,
                'model', (SELECT operating_model FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id
                   AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date))) ORDER BY p.display_name) AS homes
         FROM ownership o JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
         JOIN property p ON p.tenant_id=o.tenant_id AND p.id=o.property_id
        WHERE o.tenant_id=$1 AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date)
        GROUP BY pa.id, pa.display_name ORDER BY pa.display_name`, [t])).rows;
    const stays = await stayMoney(tx, t, m.from, m.to);
    const pay = new Map<string, bigint>();
    for (const s of stays) for (const o of s.owners) pay.set(o.partyId, (pay.get(o.partyId) ?? 0n) + o.amount);
    const upcoming = new Map((await tx.query(
      `SELECT o.owner_party_id AS id, count(r.id)::int AS n FROM ownership o JOIN reservation r ON r.tenant_id=o.tenant_id AND r.property_id=o.property_id
        WHERE o.tenant_id=$1 AND r.status='confirmed' AND r.check_in >= current_date AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date)
        GROUP BY 1`, [t])).rows.map((r: any) => [r.id as string, r.n as number]));
    return { m, owners: owners.map((o: any) => ({ ...o, month: pay.get(o.id) ?? 0n, upcoming: upcoming.get(o.id) ?? 0 })) };
  });
}

/* ---------------- Tax calendar (config/lumina-tax-jurisdictions.json) ---------------- */


export interface Jurisdiction {
  id: string; match: { city?: string; state?: string; model?: string }; name: string;
  ratePct: number | null; frequency: "monthly" | "quarterly" | null;
  dueRule: "end_of_next_month" | "end_of_month_after_quarter" | "day_20_next_month" | null;
  files: string; platformCollects: boolean | null; confirmed: boolean; dueConfirmed: boolean; source: string | null; note: string;
}
export const JURISDICTIONS = (jurisdictionsFile as { jurisdictions: Jurisdiction[] }).jurisdictions;

const lastDay = (monthKey: string) => { const m = month(monthKey); return new Date(Date.parse(m.to) - 86400000).toISOString().slice(0, 10); };

/** The return period whose due date is the next one on or after `today`, with that due date. */
export function nextFiling(j: Jurisdiction, today: string): { from: string; to: string; label: string; due: string } | null {
  if (!j.frequency || !j.dueRule) return null;
  const cur = today.slice(0, 7);
  const candidates: Array<{ start: string; months: number }> = [];
  if (j.frequency === "monthly") for (let i = -2; i <= 1; i++) candidates.push({ start: shiftMonth(cur, i), months: 1 });
  else {
    const [y, m] = cur.split("-").map(Number) as [number, number];
    const qStart = `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, "0")}`;
    for (let i = -6; i <= 3; i += 3) candidates.push({ start: shiftMonth(qStart, i), months: 3 });
  }
  for (const c of candidates) {
    const endKey = shiftMonth(c.start, c.months - 1);
    const due = j.dueRule === "day_20_next_month" ? `${shiftMonth(endKey, 1)}-20` : lastDay(shiftMonth(endKey, 1));
    if (due >= today) {
      const a = month(c.start), b = month(endKey);
      const label = c.months === 1 ? a.label : `Q${Math.floor((Number(c.start.slice(5)) - 1) / 3) + 1} ${c.start.slice(0, 4)} (${a.short}–${b.short})`;
      return { from: a.from, to: b.to, label, due };
    }
  }
  return null;
}

export interface TaxCalendarRow {
  j: Jurisdiction | null; homes: string[]; label: string;
  period: { from: string; to: string; label: string; due: string } | null;
  daysLeft: number | null; collected: bigint; rent: bigint; expected: bigint | null; airbnbRemits: boolean;
}

/** One row per tax jurisdiction Lumina's homes fall in: rate, who files, next due date, tax collected vs. expected. */
export async function taxCalendar() {
  if (!(await maybeTenantId())) return null;
  const today = todayKey();
  return inTenant(async (tx, t) => {
    const props = (await tx.query(
      `SELECT p.id, p.display_name, p.address->>'city' AS city, p.address->>'state' AS state,
              (SELECT operating_model FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id AND m.valid_from <= $2::date AND (m.valid_to IS NULL OR m.valid_to > $2::date) ORDER BY valid_from DESC LIMIT 1) AS model
         FROM property p WHERE p.tenant_id=$1`, [t, today])).rows as Array<{ id: string; display_name: string; city: string | null; state: string | null; model: string | null }>;
    const rows = new Map<string, { j: Jurisdiction | null; label: string; ids: string[]; homes: string[] }>();
    for (const p of props) {
      if (!p.model || p.model === "EXCLUDED") continue;
      const j = JURISDICTIONS.find((x) => x.match.model ? x.match.model === p.model : x.match.city === p.city && x.match.state === p.state) ?? null;
      const key = j?.id ?? `unset:${p.city}|${p.state}`;
      const r = rows.get(key) ?? { j, label: j?.name ?? `${p.city ?? "Unknown city"}, ${p.state ?? ""}`, ids: [], homes: [] };
      r.ids.push(p.id); r.homes.push(p.display_name.replace(/ – .*$/, "").replace(/ - New$/, "")); rows.set(key, r);
    }
    const remitIds = new Set((await tx.query(
      `SELECT DISTINCT property_id FROM ota_payout_line WHERE tenant_id=$1 AND property_id IS NOT NULL AND coalesce(channel_remitted_tax_minor,0) <> 0`, [t])).rows.map((r: any) => r.property_id as string));
    const periods = [...rows.values()].map((r) => (r.j ? nextFiling(r.j, today) : null));
    const starts = periods.filter(Boolean).map((p) => p!.from).sort();
    const stays = starts.length ? await stayMoney(tx, t, starts[0]!, periods.filter(Boolean).map((p) => p!.to).sort().at(-1)!) : [];
    const out: TaxCalendarRow[] = [...rows.values()].map((r, i) => {
      const period = periods[i] ?? null;
      const xs = period ? stays.filter((s) => r.ids.includes(s.propertyId) && s.checkOut >= period.from && s.checkOut < period.to) : [];
      const collected = sum(xs.map((s) => s.taxes));
      const rent = sum(xs.map((s) => s.payout - s.taxes));
      const expected = period && r.j?.ratePct != null && !r.j.platformCollects ? (rent * BigInt(Math.round(r.j.ratePct * 100))) / 10000n : null;
      const daysLeft = period ? Math.round((Date.parse(period.due) - Date.parse(today)) / 86400000) : null;
      return { j: r.j, homes: r.homes.sort(), label: r.label, period, daysLeft, collected, rent, expected, airbnbRemits: r.ids.some((id) => remitIds.has(id)) };
    });
    const rank = (r: TaxCalendarRow) => (r.j?.files === "Owner" ? 2 : r.daysLeft == null ? 1 : 0);
    return out.sort((a, b) => rank(a) - rank(b) || (a.daysLeft ?? 0) - (b.daysLeft ?? 0));
  });
}

/* ---------------- Trust ledger (posted from the trust bank since the books started) ---------------- */

/** Trust account in the books vs the bank, what's owed to whom, and the entries posted since the books started. */
export async function trustLedger() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const le = (await tx.query("SELECT id, books_start::text AS d FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0];
    const bal = (await tx.query(
      `SELECT a.code, sum(l.amount_minor) AS amt FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
        JOIN book b ON b.tenant_id=l.tenant_id AND b.id=l.book_id WHERE l.tenant_id=$1 AND b.kind='TRUST' GROUP BY 1`, [t])).rows;
    const by = (c: string) => BigInt(bal.find((r: any) => r.code === c)?.amt ?? 0);
    const owners = (await tx.query(
      `SELECT pa.id, pa.display_name AS name, p.display_name AS home, p.photo_url, -sum(l.amount_minor) AS owed,
              -sum(l.amount_minor) FILTER (WHERE e.stream_key = 'opening-balances:trust') AS opening,
              -sum(l.amount_minor) FILTER (WHERE l.amount_minor < 0 AND coalesce(e.stream_key,'') <> 'opening-balances:trust') AS credited,
              sum(l.amount_minor) FILTER (WHERE l.amount_minor > 0 AND coalesce(e.stream_key,'') <> 'opening-balances:trust') AS paid
         FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
         JOIN journal_entry e ON e.tenant_id=l.tenant_id AND e.id=l.entry_id
         JOIN party pa ON pa.tenant_id=l.tenant_id AND pa.id=l.party_id LEFT JOIN property p ON p.tenant_id=l.tenant_id AND p.id=l.property_id
        WHERE l.tenant_id=$1 AND a.code='T2100' GROUP BY 1,2,3,4 ORDER BY 5 DESC`, [t])).rows.map((r: any) => ({
          id: r.id as string, name: r.name as string, home: r.home as string | null, photoUrl: r.photo_url as string | null,
          owed: BigInt(r.owed ?? 0), opening: BigInt(r.opening ?? 0), credited: BigInt(r.credited ?? 0), paid: BigInt(r.paid ?? 0) }));
    const entries = (await tx.query(
      `SELECT e.id, e.natural_date::text AS d, e.memo, e.kind, e.stream_key,
              sum(l.amount_minor) FILTER (WHERE a.code='T1010') AS cash,
              -sum(l.amount_minor) FILTER (WHERE a.code='T2100') AS owners,
              -sum(l.amount_minor) FILTER (WHERE a.code='T2300') AS lumina,
              -sum(l.amount_minor) FILTER (WHERE a.code IN ('T2200','T2010')) AS held,
              -sum(l.amount_minor) FILTER (WHERE a.code='T2900') AS suspense
         FROM journal_entry e JOIN journal_line l ON l.tenant_id=e.tenant_id AND l.entry_id=e.id
         JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id JOIN book b ON b.tenant_id=l.tenant_id AND b.id=l.book_id
        WHERE e.tenant_id=$1 AND b.kind='TRUST' GROUP BY 1,2,3,4,5, e.posted_at ORDER BY 2 DESC, e.posted_at DESC LIMIT 60`, [t])).rows.map((r: any) => ({
          id: r.id as string, d: r.d as string, memo: r.memo as string | null, kind: r.kind as string,
          cash: BigInt(r.cash ?? 0), owners: BigInt(r.owners ?? 0), lumina: BigInt(r.lumina ?? 0), held: BigInt(r.held ?? 0), suspense: BigInt(r.suspense ?? 0) }));
    const bank = await trustBank(tx, t);
    const lastBank = (await tx.query(
      `SELECT max(b.posted_on)::text AS d FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
        WHERE b.tenant_id=$1 AND fa.purpose='TRUST'`, [t])).rows[0]?.d ?? null;
    const { checkInvariants } = await import("@lumina/engine/ledger/invariants");
    const checks = await checkInvariants(tx, t);
    return {
      booksStart: le?.d as string | null, cash: by("T1010"), owed: -by("T2100"), lumina: -by("T2300"), taxes: -by("T2200"), deposits: -by("T2010"),
      suspense: -by("T2900"), owners, entries, bank, lastBank, checks,
      posted: entries.some((e) => e.kind !== "OPENING"),
    };
  });
}

/** Ledger page: trust bank lines waiting for a person to say what they were, with the choices for each. */
export async function sortingData() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const lines = await unsortedTrustLines(tx, t);
    const owners = (await tx.query("SELECT id, display_name AS name FROM party WHERE tenant_id=$1 AND kind='OWNER' ORDER BY display_name", [t])).rows;
    const homes = (await tx.query(
      `SELECT DISTINCT p.id, p.display_name AS name FROM property p JOIN ownership o ON o.tenant_id=p.tenant_id AND o.property_id=p.id
        WHERE p.tenant_id=$1 ORDER BY p.display_name`, [t])).rows;
    const choices = Object.entries(TREATMENTS).map(([key, v]) => ({ key, ...v }));
    const plaidLive = (await tx.query("SELECT count(*)::int AS n FROM plaid_item WHERE tenant_id=$1 AND environment='production'", [t])).rows[0].n > 0;
    return { lines, owners, homes, choices, plaidLive };
  });
}
