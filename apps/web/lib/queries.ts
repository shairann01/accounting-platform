import "server-only";
import { inTenant } from "./db";

export const MODEL_LABELS: Record<string, string> = {
  CUSTODIAL: "Managed for owner (payouts into Lumina trust)",
  NON_CUSTODIAL_SPLIT: "Co-hosted (owner paid directly, Lumina gets its split)",
  NON_CUSTODIAL_INVOICE: "Co-hosted (owner paid directly, Lumina invoices its fee)",
  ARBITRAGE: "Lumina's own lease (arbitrage)",
  EXCLUDED: "Not Lumina's money (kept out of the books)",
};

export interface PropertyRow {
  id: string; name: string; state: string | null; status: string; model: string | null; photoUrl: string | null;
  owners: number; stays: number; payoutMinor: bigint; upcoming: number; problems: number;
}

export async function listProperties(year: number): Promise<PropertyRow[]> {
  return inTenant(async (tx, t) => {
    const r = await tx.query(
      `SELECT p.id, p.display_name, p.address->>'state' AS state, p.status, p.photo_url,
              (SELECT operating_model FROM management_agreement m WHERE m.tenant_id = p.tenant_id AND m.property_id = p.id
                 AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date)) AS model,
              (SELECT count(*) FROM ownership o WHERE o.tenant_id = p.tenant_id AND o.property_id = p.id
                 AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date))::int AS owners,
              count(r.id) FILTER (WHERE r.status = 'confirmed' AND extract(year FROM r.check_out) = $2)::int AS stays,
              COALESCE(sum(rv.expected_payout_minor) FILTER (WHERE r.status = 'confirmed' AND extract(year FROM r.check_out) = $2), 0) AS payout,
              count(r.id) FILTER (WHERE r.status = 'confirmed' AND r.check_out > current_date)::int AS upcoming,
              (SELECT count(*) FROM exception e WHERE e.tenant_id = p.tenant_id AND e.property_id = p.id AND e.status = 'OPEN')::int AS problems
         FROM property p
         LEFT JOIN reservation r ON r.tenant_id = p.tenant_id AND r.property_id = p.id
         LEFT JOIN reservation_version rv ON rv.tenant_id = r.tenant_id AND rv.reservation_id = r.id AND rv.version = r.current_version
        WHERE p.tenant_id = $1
        GROUP BY p.tenant_id, p.id
        ORDER BY (p.status = 'active') DESC, payout DESC, p.display_name`,
      [t, year],
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.display_name, state: x.state, status: x.status, model: x.model, photoUrl: x.photo_url, owners: x.owners,
      stays: x.stays, payoutMinor: BigInt(x.payout), upcoming: x.upcoming, problems: x.problems,
    }));
  });
}

export async function getProperty(id: string) {
  return inTenant(async (tx, t) => {
    const p = (await tx.query("SELECT * FROM property WHERE tenant_id=$1 AND id=$2", [t, id])).rows[0];
    if (!p) return null;
    const ids = (await tx.query(
      "SELECT provider, external_type, external_id, valid_from::text, valid_to::text FROM property_external_id WHERE tenant_id=$1 AND property_id=$2 ORDER BY provider", [t, id])).rows;
    const aliases = (await tx.query(
      "SELECT alias, alias_kind, source FROM property_alias WHERE tenant_id=$1 AND property_id=$2 ORDER BY alias_kind", [t, id])).rows;
    const owners = (await tx.query(
      `SELECT pa.display_name, o.share_bps, o.valid_from::text, o.valid_to::text FROM ownership o
         JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
        WHERE o.tenant_id=$1 AND o.property_id=$2 ORDER BY o.valid_from`, [t, id])).rows;
    const models = (await tx.query(
      `SELECT m.operating_model, m.valid_from::text, m.valid_to::text, a.name AS confirmed_by, m.created_at
         FROM management_agreement m JOIN actor a ON a.tenant_id=m.tenant_id AND a.id=m.confirmed_by
        WHERE m.tenant_id=$1 AND m.property_id=$2 ORDER BY m.valid_from`, [t, id])).rows;
    const reservations = (await tx.query(
      `SELECT r.id, r.confirmation_code, r.channel, r.status, r.check_in::text, r.check_out::text, r.nights, r.current_version,
              rv.expected_payout_minor, rv.components
         FROM reservation r JOIN reservation_version rv ON rv.tenant_id=r.tenant_id AND rv.reservation_id=r.id AND rv.version=r.current_version
        WHERE r.tenant_id=$1 AND r.property_id=$2 AND r.status IN ('confirmed','canceled','closed')
        ORDER BY r.check_in DESC LIMIT 60`, [t, id])).rows;
    const problems = (await tx.query(
      "SELECT kind, severity, title, opened_at FROM exception WHERE tenant_id=$1 AND property_id=$2 AND status='OPEN' ORDER BY severity, opened_at", [t, id])).rows;
    const terms = (await tx.query(
      `SELECT t.terms, t.valid_from::text FROM management_agreement_terms t JOIN management_agreement m ON m.tenant_id=t.tenant_id AND m.id=t.agreement_id
        WHERE t.tenant_id=$1 AND m.property_id=$2 ORDER BY t.valid_from, t.version`, [t, id])).rows;
    const year = (await tx.query(
      `SELECT count(*) FILTER (WHERE r.status='confirmed' AND extract(year FROM r.check_out)=extract(year FROM current_date))::int AS stays,
              COALESCE(sum(rv.expected_payout_minor) FILTER (WHERE r.status='confirmed' AND extract(year FROM r.check_out)=extract(year FROM current_date)),0) AS payout,
              COALESCE(sum(r.nights) FILTER (WHERE r.status='confirmed' AND extract(year FROM r.check_out)=extract(year FROM current_date)),0)::int AS nights,
              count(*) FILTER (WHERE r.status='confirmed' AND r.check_out > current_date)::int AS upcoming
         FROM reservation r JOIN reservation_version rv ON rv.tenant_id=r.tenant_id AND rv.reservation_id=r.id AND rv.version=r.current_version
        WHERE r.tenant_id=$1 AND r.property_id=$2`, [t, id])).rows[0];
    return { p, ids, aliases, owners, models, reservations, problems, terms, year };
  });
}

export async function listProblems() {
  return inTenant(async (tx, t) => {
    const summary = (await tx.query(
      `SELECT kind, severity, count(*)::int AS n, COALESCE(sum(amount_at_risk_minor), 0) AS at_risk
         FROM exception WHERE tenant_id=$1 AND status='OPEN' GROUP BY 1,2
        ORDER BY CASE severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3 ELSE 4 END, n DESC`, [t])).rows;
    const items = (await tx.query(
      `SELECT e.id, e.kind, e.severity, e.title, e.amount_at_risk_minor, e.property_id, p.display_name AS property
         FROM exception e LEFT JOIN property p ON p.tenant_id=e.tenant_id AND p.id=e.property_id
        WHERE e.tenant_id=$1 AND e.status='OPEN'
        ORDER BY CASE e.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3 ELSE 4 END, e.kind, e.opened_at
        LIMIT 300`, [t])).rows;
    return { summary, items };
  });
}

export async function booksOverview() {
  const { trialBalance, checkInvariants } = await import("@lumina/engine/ledger/invariants");
  return inTenant(async (tx, t) => {
    const entities = (await tx.query("SELECT id, name FROM legal_entity WHERE tenant_id=$1 ORDER BY name", [t])).rows;
    const out = [];
    for (const e of entities) out.push({ entity: e.name as string, rows: await trialBalance(tx, t, e.id) });
    const violations = await checkInvariants(tx, t);
    const lastSync = (await tx.query(
      "SELECT status, started_at, finished_at, stats FROM sync_run WHERE tenant_id=$1 ORDER BY started_at DESC LIMIT 1", [t])).rows[0];
    return { books: out, violations, lastSync };
  });
}

export const PURPOSE_LABELS: Record<string, string> = {
  TRUST: "Trust account (owners' money)",
  OPERATING: "Lumina operating account",
  PERSONAL: "Personal account",
  THIRD_PARTY: "Someone else's account",
};

/** Airbnb payouts by the account they landed in, split by how each home works. */
export async function payoutsOverview() {
  return inTenant(async (tx, t) => {
    const accounts = (await tx.query(
      `SELECT coalesce(a.label, 'Unknown account …' || coalesce(o.destination_last4,'?')) AS label, a.purpose, o.destination_last4 AS last4,
              count(*)::int AS payouts, sum(o.paid_out_minor) AS paid, min(o.payout_date)::text AS first, max(o.payout_date)::text AS last
         FROM ota_payout o LEFT JOIN financial_account a ON a.tenant_id=o.tenant_id AND a.id=o.financial_account_id
        WHERE o.tenant_id=$1 GROUP BY 1,2,3 ORDER BY sum(o.paid_out_minor) DESC`, [t])).rows;
    const split = (await tx.query(
      `SELECT o.destination_last4 AS last4,
              CASE WHEN l.operating_model IS NOT NULL THEN l.operating_model
                   WHEN l.confirmation_code IS NOT NULL THEN 'NOT_IN_GUESTY' ELSE 'NO_BOOKING' END AS model,
              sum(l.amount_minor) AS amount
         FROM ota_payout_line l JOIN ota_payout o ON o.tenant_id=l.tenant_id AND o.id=l.payout_id
        WHERE l.tenant_id=$1 GROUP BY 1,2 ORDER BY 1, 3 DESC`, [t])).rows;
    const homes = (await tx.query(
      `SELECT coalesce(p.display_name, 'Not in Guesty: ' || coalesce(l.listing_title,'(no listing)')) AS home, l.property_id,
              l.operating_model AS model, o.destination_last4 AS last4, a.purpose, sum(l.amount_minor) AS amount, count(DISTINCT o.id)::int AS payouts
         FROM ota_payout_line l JOIN ota_payout o ON o.tenant_id=l.tenant_id AND o.id=l.payout_id
         LEFT JOIN financial_account a ON a.tenant_id=o.tenant_id AND a.id=o.financial_account_id
         LEFT JOIN property p ON p.tenant_id=l.tenant_id AND p.id=l.property_id
        WHERE l.tenant_id=$1 GROUP BY 1,2,3,4,5 ORDER BY 1, 6 DESC`, [t])).rows;
    return { accounts, split, homes };
  });
}

/** Opening balances form data: the start day, each managed home's owners, and what has been entered so far. */
export async function openingData() {
  const { openingOwnerRows, openingSummary } = await import("@lumina/engine/golive/opening");
  const { suggestedOpening, trustBankBalanceAt } = await import("@lumina/engine/ledger/trust-month");
  const { moveLuminaBooksStartTx } = await import("@lumina/engine/jobs/lumina-setup");
  return inTenant(async (tx, t) => {
    await moveLuminaBooksStartTx(tx, t);
    const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t])).rows[0].id as string;
    const summary = await openingSummary(tx, t, le);
    const start = summary.booksStart ?? "2026-12-01";
    const asOf = new Date(Date.parse(start) - 86400000).toISOString().slice(0, 10);
    const rows = await openingOwnerRows(tx, t, asOf);
    const suggested = await suggestedOpening(tx, t, start);
    const bankAtStart = await trustBankBalanceAt(tx, t, asOf);
    const bankLineOnDay = (await tx.query(
      `SELECT 1 FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
        WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND b.posted_on <= $2 AND b.posted_on > ($2::date - 40) LIMIT 1`, [t, asOf])).rows.length > 0;
    return { summary, rows, asOf, start, suggested, bankAtStart: bankLineOnDay ? bankAtStart : null };
  });
}

/** Bank page: connections, balances, and recent bank lines with what each one was matched to. */
export async function bankOverview() {
  return inTenant(async (tx, t) => {
    const connections = (await tx.query(
      `SELECT i.environment, i.institution_name, i.last_synced_at, a.name, a.mask, a.current_balance_minor, a.balance_as_of, fa.label
         FROM plaid_item i JOIN plaid_account a ON a.tenant_id=i.tenant_id AND a.plaid_item_id=i.id
         LEFT JOIN financial_account fa ON fa.tenant_id=a.tenant_id AND fa.id=a.financial_account_id
        WHERE i.tenant_id=$1 ORDER BY i.created_at, a.mask`, [t])).rows;
    const lines = (await tx.query(
      `SELECT b.posted_on::text AS d, b.description, b.amount_minor, b.source, b.provider_txn_id IS NOT NULL AS via_plaid, b.counterparty_kind,
              fa.label AS account, p.display_name AS owner, o.reference_code, o.payout_date::text AS payout_date, to_fa.label AS to_account
         FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
         LEFT JOIN party p ON p.tenant_id=b.tenant_id AND p.id=b.counterparty_party_id
         LEFT JOIN financial_account to_fa ON to_fa.tenant_id=b.tenant_id AND to_fa.id=b.counterparty_account_id
         LEFT JOIN payout_bank_match m ON m.tenant_id=b.tenant_id AND m.bank_transaction_id=b.id
         LEFT JOIN ota_payout o ON o.tenant_id=m.tenant_id AND o.id=m.ota_payout_id
        WHERE b.tenant_id=$1 ORDER BY b.posted_on DESC, b.amount_minor DESC LIMIT 200`, [t])).rows;
    const coverage = (await tx.query(
      `SELECT min(b.posted_on)::text AS first, max(b.posted_on)::text AS last,
              max(b.posted_on) FILTER (WHERE b.provider_txn_id IS NOT NULL)::text AS plaid_last
         FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
        WHERE b.tenant_id=$1 AND fa.purpose='TRUST'`, [t])).rows[0];
    const liveBank = connections.some((c: any) => c.environment === "production" && c.label);
    return { connections, lines, coverage, liveBank, plaidReady: Boolean(process.env.PLAID_CLIENT_ID && (process.env.PLAID_SECRET ?? process.env.PLAID_CLIENT_SECRET) && process.env.LUMINA_SECRET_KEY), plaidEnv: process.env.PLAID_ENV ?? "sandbox" };
  });
}

/** Counts for the left menu. Never throws: an empty or brand-new database just shows no counts. */
export async function shellCounts(): Promise<{ homes: number; owners: number; inbox: number; ready: boolean }> {
  const { maybeTenantId } = await import("./db");
  const t = await maybeTenantId();
  if (!t) return { homes: 0, owners: 0, inbox: 0, ready: false };
  try {
    return await inTenant(async (tx) => {
      const r = (await tx.query(
        `SELECT (SELECT count(*) FROM property WHERE tenant_id=$1 AND status='active')::int AS homes,
                (SELECT count(DISTINCT o.owner_party_id) FROM ownership o WHERE o.tenant_id=$1
                   AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date))::int AS owners,
                (SELECT count(*) FROM exception WHERE tenant_id=$1 AND status='OPEN' AND severity IN ('CRITICAL','HIGH','MEDIUM'))::int AS inbox,
                (SELECT count(*) FROM property WHERE tenant_id=$1)::int AS any_homes`, [t])).rows[0];
      return { homes: r.homes, owners: r.owners, inbox: r.inbox, ready: r.any_homes > 0 };
    });
  } catch { return { homes: 0, owners: 0, inbox: 0, ready: false }; }
}

/** Everything the Today page shows. */
export async function todayOverview() {
  const { maybeTenantId } = await import("./db");
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const k = (await tx.query(
      `SELECT (SELECT count(*) FROM property WHERE tenant_id=$1 AND status='active')::int AS active,
              (SELECT count(*) FROM property WHERE tenant_id=$1)::int AS homes,
              (SELECT count(*) FROM property p WHERE p.tenant_id=$1 AND p.status='active' AND NOT EXISTS (
                 SELECT 1 FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id
                   AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date)))::int AS unset,
              (SELECT count(*) FROM reservation WHERE tenant_id=$1 AND status='confirmed' AND check_in <= current_date AND check_out > current_date)::int AS in_house,
              (SELECT count(*) FROM reservation WHERE tenant_id=$1 AND status='confirmed' AND check_in > current_date AND check_in <= current_date + 30)::int AS arriving,
              (SELECT COALESCE(sum(rv.expected_payout_minor),0) FROM reservation r JOIN reservation_version rv ON rv.tenant_id=r.tenant_id AND rv.reservation_id=r.id AND rv.version=r.current_version
                 WHERE r.tenant_id=$1 AND r.status='confirmed' AND r.check_out >= date_trunc('month', current_date) AND r.check_out < date_trunc('month', current_date) + interval '1 month') AS month_payout,
              (SELECT count(*) FROM exception WHERE tenant_id=$1 AND status='OPEN')::int AS open_items,
              (SELECT count(*) FROM exception WHERE tenant_id=$1 AND status='OPEN' AND severity IN ('HIGH','CRITICAL'))::int AS urgent,
              (SELECT COALESCE(sum(amount_at_risk_minor),0) FROM exception WHERE tenant_id=$1 AND status='OPEN') AS at_risk,
              (SELECT books_start::text FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1) AS books_start`, [t])).rows[0];
    const top = (await tx.query(
      `SELECT e.id, e.kind, e.severity, e.title, e.amount_at_risk_minor, e.property_id, p.display_name AS property
         FROM exception e LEFT JOIN property p ON p.tenant_id=e.tenant_id AND p.id=e.property_id
        WHERE e.tenant_id=$1 AND e.status='OPEN'
        ORDER BY CASE e.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3 ELSE 4 END, e.amount_at_risk_minor DESC NULLS LAST, e.opened_at
        LIMIT 5`, [t])).rows;
    const arrivals = (await tx.query(
      `SELECT r.check_in::text, r.check_out::text, r.nights, r.channel, p.display_name AS home, p.id AS property_id, rv.expected_payout_minor
         FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
         JOIN reservation_version rv ON rv.tenant_id=r.tenant_id AND rv.reservation_id=r.id AND rv.version=r.current_version
        WHERE r.tenant_id=$1 AND r.status='confirmed' AND r.check_in >= current_date ORDER BY r.check_in LIMIT 6`, [t])).rows;
    const lastSync = (await tx.query(
      "SELECT status, started_at, finished_at FROM sync_run WHERE tenant_id=$1 ORDER BY started_at DESC LIMIT 1", [t])).rows[0] ?? null;
    const plaid = (await tx.query(
      "SELECT environment, institution_name, last_synced_at FROM plaid_item WHERE tenant_id=$1 ORDER BY last_synced_at DESC NULLS LAST LIMIT 3", [t])).rows;
    return { k, top, arrivals, lastSync, plaid };
  });
}

/** Owners with the homes they own today. */
export async function listOwners() {
  return inTenant(async (tx, t) => (await tx.query(
    `SELECT pa.id, pa.display_name,
            json_agg(json_build_object('id', p.id, 'name', p.display_name, 'share', o.share_bps, 'status', p.status,
              'model', (SELECT operating_model FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id
                 AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date))) ORDER BY p.display_name) AS homes
       FROM ownership o JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
       JOIN property p ON p.tenant_id=o.tenant_id AND p.id=o.property_id
      WHERE o.tenant_id=$1 AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date)
      GROUP BY pa.id, pa.display_name ORDER BY pa.display_name`, [t])).rows);
}

export type StayWhen = "now" | "upcoming" | "past";

/** Confirmed stays for the Stays page. Guest names are never stored, so stays are shown by home, dates and code. */
export async function listStays(when: StayWhen, channel: string | null, propertyId: string | null) {
  return inTenant(async (tx, t) => {
    const cond = when === "now" ? "r.check_in <= current_date AND r.check_out > current_date"
      : when === "upcoming" ? "r.check_in > current_date" : "r.check_out <= current_date";
    const order = when === "past" ? "r.check_out DESC" : "r.check_in";
    const rows = (await tx.query(
      `SELECT r.id, r.confirmation_code, r.channel, r.check_in::text, r.check_out::text, r.nights, p.id AS property_id, p.display_name AS home,
              rv.expected_payout_minor,
              (SELECT operating_model FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id
                 AND m.valid_from <= r.check_in AND (m.valid_to IS NULL OR m.valid_to > r.check_in)) AS model
         FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
         JOIN reservation_version rv ON rv.tenant_id=r.tenant_id AND rv.reservation_id=r.id AND rv.version=r.current_version
        WHERE r.tenant_id=$1 AND r.status='confirmed' AND ${cond}
          AND ($2::text IS NULL OR r.channel=$2) AND ($3::uuid IS NULL OR r.property_id=$3)
        ORDER BY ${order} LIMIT 150`, [t, channel, propertyId])).rows;
    const counts = (await tx.query(
      `SELECT count(*) FILTER (WHERE check_in <= current_date AND check_out > current_date)::int AS now,
              count(*) FILTER (WHERE check_in > current_date)::int AS upcoming,
              count(*) FILTER (WHERE check_out <= current_date)::int AS past
         FROM reservation WHERE tenant_id=$1 AND status='confirmed'`, [t])).rows[0];
    const channels = (await tx.query("SELECT channel, count(*)::int AS n FROM reservation WHERE tenant_id=$1 AND status='confirmed' GROUP BY 1 ORDER BY 2 DESC", [t])).rows;
    const homes = (await tx.query("SELECT id, display_name FROM property WHERE tenant_id=$1 ORDER BY (status='active') DESC, display_name", [t])).rows;
    return { rows, counts, channels, homes };
  });
}

/** One owner: their homes, this year's stays and expected payouts per home. */
export async function getOwner(id: string) {
  return inTenant(async (tx, t) => {
    const o = (await tx.query("SELECT id, display_name FROM party WHERE tenant_id=$1 AND id=$2 AND kind='OWNER'", [t, id])).rows[0];
    if (!o) return null;
    const homes = (await tx.query(
      `SELECT p.id, p.display_name, p.status, o.share_bps, o.valid_from::text,
              (SELECT operating_model FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id
                 AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date)) AS model,
              (SELECT count(*) FROM reservation r WHERE r.tenant_id=p.tenant_id AND r.property_id=p.id AND r.status='confirmed'
                 AND extract(year FROM r.check_out)=extract(year FROM current_date))::int AS stays,
              (SELECT count(*) FROM reservation r WHERE r.tenant_id=p.tenant_id AND r.property_id=p.id AND r.status='confirmed' AND r.check_out > current_date)::int AS upcoming,
              (SELECT COALESCE(sum(rv.expected_payout_minor),0) FROM reservation r JOIN reservation_version rv ON rv.tenant_id=r.tenant_id AND rv.reservation_id=r.id AND rv.version=r.current_version
                 WHERE r.tenant_id=p.tenant_id AND r.property_id=p.id AND r.status='confirmed' AND extract(year FROM r.check_out)=extract(year FROM current_date)) AS payout
         FROM ownership o JOIN property p ON p.tenant_id=o.tenant_id AND p.id=o.property_id
        WHERE o.tenant_id=$1 AND o.owner_party_id=$2 AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date)
        ORDER BY p.display_name`, [t, id])).rows;
    const upcoming = (await tx.query(
      `SELECT r.check_in::text, r.check_out::text, r.nights, r.channel, p.display_name AS home, p.id AS property_id, rv.expected_payout_minor
         FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
         JOIN reservation_version rv ON rv.tenant_id=r.tenant_id AND rv.reservation_id=r.id AND rv.version=r.current_version
         JOIN ownership o ON o.tenant_id=p.tenant_id AND o.property_id=p.id AND o.owner_party_id=$2
           AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date)
        WHERE r.tenant_id=$1 AND r.status='confirmed' AND r.check_out > current_date ORDER BY r.check_in LIMIT 12`, [t, id])).rows;
    return { o, homes, upcoming };
  });
}
