/**
 * Lands an Airbnb transaction export: payouts and their items as evidence, matched to Guesty
 * reservations by confirmation code (layer 1, exact). Raises problems for a person; posts nothing.
 *
 * Problems raised (never guessed or auto-fixed):
 *  - payout_does_not_tie         HIGH    items minus fast-pay fee differ from the amount paid out
 *  - owner_money_outside_trust   HIGH    a managed-for-owner home's money was paid to an account that is not the trust account
 *  - non_owner_money_in_trust    MEDIUM  Lumina's own or a family home's money was paid into the trust account
 *  - payout_account_unknown      MEDIUM  a payout went to an account we have no record of
 *  - airbnb_listing_not_in_guesty MEDIUM confirmation codes we cannot find in Guesty (grouped by listing)
 *  - airbnb_code_ambiguous       MEDIUM  one code matches more than one reservation
 *  - airbnb_amount_differs       LOW     what Airbnb paid for a finished stay differs from Guesty's expected payout
 *  - owner_payouts_not_seen      MEDIUM  a managed home had Airbnb stays but none of its payouts are in the export
 *  - payout_changed_in_export    LOW     a payout we already have came back different in a later export
 */
import type pg from "pg";
import { withTenant, type Tx } from "../db/pool.js";
import { newId, sha256, canonicalJson } from "../db/ids.js";
import { addAlias, openException, operatingModelOn } from "../identity/registry.js";
import { formatMinor } from "../money/money.js";
import type { AirbnbPayout, ParsedExport } from "./csv.js";

export const IMPORTER_VERSION = "airbnb-csv-1";

export interface FinancialAccountInput {
  label: string; last4: string; instrument: "CHECKING" | "SAVINGS" | "DEBIT_CARD" | "OTHER";
  purpose: "TRUST" | "OPERATING" | "PERSONAL" | "THIRD_PARTY"; sourceNote: string; lumina?: boolean;
}

/** Records (or corrects) the accounts payouts can land in. */
export async function recordFinancialAccounts(tx: Tx, tenantId: string, legalEntityId: string, accounts: FinancialAccountInput[]) {
  for (const a of accounts) {
    const le = a.lumina ? legalEntityId : null;
    await tx.query(
      `INSERT INTO financial_account (tenant_id, id, label, last4, instrument, purpose, legal_entity_id, source_note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, instrument, last4) DO UPDATE
         SET purpose=EXCLUDED.purpose, label=EXCLUDED.label, source_note=EXCLUDED.source_note, legal_entity_id=EXCLUDED.legal_entity_id
       WHERE (financial_account.purpose, financial_account.label, financial_account.source_note) IS DISTINCT FROM (EXCLUDED.purpose, EXCLUDED.label, EXCLUDED.source_note)`,
      [tenantId, newId(), a.label, a.last4, a.instrument, a.purpose, le, a.sourceNote],
    );
  }
}

export interface ImportStats {
  payoutsInFile: number; payoutsNew: number; payoutsAlreadyHad: number; payoutsNotTying: number;
  lines: number; linesMatched: number; linesUnmatched: number; linesNoCode: number;
  problemsOpened: number;
  byAccount: Record<string, Record<string, string>>; // "purpose last4" → model → total
}

const OWNER_MODELS = new Set(["CUSTODIAL"]);

/** Home for an Airbnb listing title a person has identified (property_alias kind airbnb_title). Exact match only. */
export async function propertyForAirbnbTitle(tx: Tx, tenantId: string, title: string): Promise<string | null> {
  const r = (await tx.query(
    `SELECT DISTINCT property_id FROM property_alias WHERE tenant_id=$1 AND alias_kind='airbnb_title' AND alias=$2 AND valid_to IS NULL`,
    [tenantId, title])).rows;
  return r.length === 1 ? r[0].property_id : null;
}

async function modelFor(tx: Tx, tenantId: string, propertyId: string, date: string): Promise<string | null> {
  // The model on the date; outside a home's recorded dates, the nearest one (earliest before, latest after).
  return (await operatingModelOn(tx, tenantId, propertyId, date))?.model
    ?? (await tx.query(
      `SELECT operating_model FROM management_agreement WHERE tenant_id=$1 AND property_id=$2
        ORDER BY CASE WHEN valid_from > $3 THEN valid_from - $3::date ELSE $3::date - coalesce(valid_to, $3::date) END LIMIT 1`,
      [tenantId, propertyId, date])).rows[0]?.operating_model ?? null;
}

/**
 * Records which home an Airbnb listing title is (from a person), then fills in the home for payout lines
 * that had none and closes the "not in Guesty" problem for that title.
 */
export async function identifyAirbnbListings(
  tx: Tx, tenantId: string, titles: Record<string, string>, by: string,
): Promise<{ linked: string[]; unknownHomes: string[]; linesUpdated: number }> {
  const out = { linked: [] as string[], unknownHomes: [] as string[], linesUpdated: 0 };
  for (const [title, home] of Object.entries(titles)) {
    const p = (await tx.query("SELECT id FROM property WHERE tenant_id=$1 AND display_name=$2", [tenantId, home])).rows;
    if (p.length !== 1) { out.unknownHomes.push(home); continue; }
    await addAlias(tx, tenantId, p[0].id, { alias: title, kind: "airbnb_title", source: `identified by ${by}`, validFrom: "2000-01-01" });
    const lines = (await tx.query(
      `SELECT l.payout_id, l.line_no, o.payout_date::text AS d FROM ota_payout_line l JOIN ota_payout o ON o.tenant_id=l.tenant_id AND o.id=l.payout_id
        WHERE l.tenant_id=$1 AND l.listing_title=$2 AND l.property_id IS NULL`, [tenantId, title])).rows;
    for (const l of lines) {
      await tx.query(
        `UPDATE ota_payout_line SET property_id=$4, operating_model=$5, match_method='listing_title_alias'
          WHERE tenant_id=$1 AND payout_id=$2 AND line_no=$3`,
        [tenantId, l.payout_id, l.line_no, p[0].id, await modelFor(tx, tenantId, p[0].id, l.d)]);
      out.linesUpdated++;
    }
    await tx.query(
      `UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution=$3, property_id=$4
        WHERE tenant_id=$1 AND kind='airbnb_listing_not_in_guesty' AND subject_id=$2 AND status='OPEN'`,
      [tenantId, title, JSON.stringify({ by, home }), p[0].id]);
    out.linked.push(title);
  }
  return out;
}

export async function importAirbnbExport(
  db: pg.Pool, tenantId: string, parsed: ParsedExport, opts: { fileName: string; fileSha256: string; now?: Date },
): Promise<ImportStats> {
  const now = opts.now ?? new Date();
  return withTenant(db, tenantId, async (tx) => {
    const stats: ImportStats = {
      payoutsInFile: parsed.payouts.length, payoutsNew: 0, payoutsAlreadyHad: 0, payoutsNotTying: 0,
      lines: 0, linesMatched: 0, linesUnmatched: 0, linesNoCode: 0, problemsOpened: 0, byAccount: {},
    };
    const ex = async (e: Parameters<typeof openException>[2]) => { if (await openException(tx, tenantId, e)) stats.problemsOpened++; };

    let conn = (await tx.query("SELECT id FROM connection WHERE tenant_id=$1 AND provider='airbnb' AND label='Airbnb transaction export'", [tenantId])).rows[0]?.id;
    if (!conn) {
      conn = newId();
      await tx.query("INSERT INTO connection (tenant_id, id, provider, label, mode) VALUES ($1,$2,'airbnb','Airbnb transaction export','READ_ONLY')", [tenantId, conn]);
    }
    const run = newId();
    await tx.query(
      "INSERT INTO sync_run (tenant_id, id, connection_id, kind, status, connector_version, stats) VALUES ($1,$2,$3,'file','RUNNING',$4,$5)",
      [tenantId, run, conn, IMPORTER_VERSION, JSON.stringify({ file: opts.fileName, sha256: opts.fileSha256, rows: parsed.rowCount })],
    );

    const accounts = (await tx.query("SELECT id, instrument, last4, purpose, label FROM financial_account WHERE tenant_id=$1", [tenantId])).rows;
    const accountFor = (d: AirbnbPayout["destination"]) =>
      accounts.find((a) => a.last4 === d.last4 && (a.instrument === d.instrument || (d.instrument === "CHECKING" && a.instrument === "SAVINGS")));

    const touchedReservations = new Set<string>();
    const unknownListings = new Map<string, { count: number; totalMinor: bigint; codes: string[]; first: string; last: string }>();

    for (const p of parsed.payouts) {
      const payload = { ...p, items: p.items }; // already free of guest data (see csv.ts)
      const hash = sha256(payload);
      const prev = (await tx.query(
        `SELECT id, version, sha256 FROM raw_object WHERE tenant_id=$1 AND provider='airbnb' AND object_type='payout' AND provider_object_id=$2
          ORDER BY version DESC LIMIT 1`, [tenantId, p.payoutKey])).rows[0];
      const existing = (await tx.query("SELECT id FROM ota_payout WHERE tenant_id=$1 AND provider='airbnb' AND payout_key=$2", [tenantId, p.payoutKey])).rows[0];
      let rawId: string = prev?.id;
      if (!prev || !Buffer.from(prev.sha256).equals(hash)) {
        rawId = newId();
        await tx.query(
          `INSERT INTO raw_object (tenant_id, id, provider, object_type, provider_object_id, version, previous_id, sha256, payload, fetched_at, source_channel, sync_run_id, connection_id)
           VALUES ($1,$2,'airbnb','payout',$3,$4,$5,$6,$7,$8,'file',$9,$10)`,
          [tenantId, rawId, p.payoutKey, (prev?.version ?? 0) + 1, prev?.id ?? null, hash, canonicalJson(payload), now, run, conn],
        );
        if (existing) {
          await ex({ kind: "payout_changed_in_export", severity: "LOW", subjectType: "ota_payout", subjectId: existing.id,
            dedupeKey: `ota_payout:${existing.id}:changed:${hash.toString("hex").slice(0, 12)}`,
            title: `Airbnb payout ${p.referenceCode ?? ""} of ${formatMinor(p.paidOutMinor)} on ${p.payoutDate} looks different in the newer export. The first version is kept; please compare.` });
        }
      }
      if (existing) { stats.payoutsAlreadyHad++; continue; }

      const account = accountFor(p.destination);
      const payoutId = newId();
      await tx.query(
        `INSERT INTO ota_payout (tenant_id, id, provider, payout_key, reference_code, payout_date, arriving_date, currency, paid_out_minor,
           fast_pay_fee_minor, items_total_minor, ties, destination_instrument, destination_last4, financial_account_id, raw_object_id)
         VALUES ($1,$2,'airbnb',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [tenantId, payoutId, p.payoutKey, p.referenceCode, p.payoutDate, p.arrivingDate, p.currency, p.paidOutMinor, p.fastPayFeeMinor,
          p.itemsTotalMinor, p.ties, p.destination.instrument, p.destination.last4, account?.id ?? null, rawId],
      );
      stats.payoutsNew++;
      const acctLabel = account ? `${account.purpose} ${account.last4}` : `UNKNOWN ${p.destination.last4 ?? "?"}`;
      const where = account ? `${account.label} (…${account.last4})` : `an unknown account ending ${p.destination.last4 ?? "?"}`;

      if (!p.ties) {
        stats.payoutsNotTying++;
        await ex({ kind: "payout_does_not_tie", severity: "HIGH", subjectType: "ota_payout", subjectId: payoutId,
          dedupeKey: `ota_payout:${payoutId}:ties`, amountAtRiskMinor: p.paidOutMinor - (p.itemsTotalMinor - p.fastPayFeeMinor),
          title: `Airbnb payout of ${formatMinor(p.paidOutMinor)} on ${p.payoutDate} doesn't add up: its items total ${formatMinor(p.itemsTotalMinor)}${p.fastPayFeeMinor ? ` less a ${formatMinor(p.fastPayFeeMinor)} fast-pay fee` : ""}.` });
      }
      if (!account) {
        await ex({ kind: "payout_account_unknown", severity: "MEDIUM", subjectType: "financial_account", subjectId: p.destination.last4 ?? "unknown",
          dedupeKey: `payout_account_unknown:${p.destination.instrument}:${p.destination.last4}`,
          title: `Airbnb paid into an account ending ${p.destination.last4 ?? "?"} that isn't on our list. Tell us what this account is for.` });
      }

      // Per home: which models' money went into this payout.
      const perHome = new Map<string, { model: string; name: string; totalMinor: bigint }>();
      for (const i of p.items) {
        stats.lines++;
        let reservationId: string | null = null, propertyId: string | null = null, model: string | null = null;
        if (!i.confirmationCode) stats.linesNoCode++;
        else {
          const m = (await tx.query(
            "SELECT id, property_id FROM reservation WHERE tenant_id=$1 AND confirmation_code=$2 AND channel='airbnb'", [tenantId, i.confirmationCode])).rows;
          if (m.length === 1) {
            reservationId = m[0].id; propertyId = m[0].property_id; stats.linesMatched++;
            touchedReservations.add(reservationId!);
          } else if (m.length > 1) {
            stats.linesUnmatched++;
            await ex({ kind: "airbnb_code_ambiguous", severity: "MEDIUM", subjectType: "confirmation_code", subjectId: i.confirmationCode,
              dedupeKey: `airbnb_code_ambiguous:${i.confirmationCode}`,
              title: `Airbnb booking ${i.confirmationCode} matches ${m.length} reservations in Guesty, so its money isn't assigned to a home. Pick the right one.` });
          } else if (i.listingTitle && (propertyId = await propertyForAirbnbTitle(tx, tenantId, i.listingTitle))) {
            // Booking not in Guesty, but a person told us which home this listing is.
            stats.linesUnmatched++;
          } else {
            stats.linesUnmatched++;
            const key = i.listingTitle ?? "(no listing)";
            const u = unknownListings.get(key) ?? { count: 0, totalMinor: 0n, codes: [], first: i.date, last: i.date };
            u.count++; u.totalMinor += i.amountMinor; if (u.codes.length < 20) u.codes.push(i.confirmationCode);
            if (i.date < u.first) u.first = i.date; if (i.date > u.last) u.last = i.date;
            unknownListings.set(key, u);
          }
        }
        if (propertyId) {
          model = await modelFor(tx, tenantId, propertyId, p.payoutDate);
          const name = (await tx.query("SELECT display_name FROM property WHERE tenant_id=$1 AND id=$2", [tenantId, propertyId])).rows[0].display_name;
          const h = perHome.get(propertyId) ?? { model: model ?? "UNKNOWN", name, totalMinor: 0n };
          h.totalMinor += i.amountMinor; perHome.set(propertyId, h);
        }
        await tx.query(
          `INSERT INTO ota_payout_line (tenant_id, payout_id, line_no, kind, confirmation_code, listing_title, stay_start, stay_end, nights,
             amount_minor, gross_minor, service_fee_minor, cleaning_fee_minor, management_fee_minor, pet_fee_minor, channel_remitted_tax_minor,
             note, reservation_id, property_id, operating_model, match_method)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
          [tenantId, payoutId, i.lineNo, i.kind, i.confirmationCode, i.listingTitle, i.stayStart, i.stayEnd, i.nights, i.amountMinor,
            i.grossMinor, i.serviceFeeMinor, i.cleaningFeeMinor, i.managementFeeMinor, i.petFeeMinor, i.channelRemittedTaxMinor,
            i.note, reservationId, propertyId, model,
            reservationId ? "confirmation_code" : propertyId ? "listing_title_alias" : null],
        );
        const bucket = (stats.byAccount[acctLabel] ??= {});
        const mk = model ?? (i.confirmationCode ? "NOT_IN_GUESTY" : "NO_BOOKING");
        bucket[mk] = (BigInt(bucket[mk] ?? "0") + i.amountMinor).toString();
      }

      for (const [propertyId, h] of perHome) {
        if (OWNER_MODELS.has(h.model) && account?.purpose !== "TRUST") {
          await ex({ kind: "owner_money_outside_trust", severity: "HIGH", propertyId, subjectType: "ota_payout", subjectId: payoutId,
            dedupeKey: `ota_payout:${payoutId}:${propertyId}:outside_trust`, amountAtRiskMinor: h.totalMinor,
            detail: { payout_date: p.payoutDate, reference_code: p.referenceCode, account_last4: p.destination.last4 },
            title: `${h.name} is managed for its owner, but Airbnb paid ${formatMinor(h.totalMinor)} of its money on ${p.payoutDate} into ${where}, not the trust account. Move it to the trust account or record why.` });
        }
        if (account?.purpose === "TRUST" && (h.model === "ARBITRAGE" || h.model === "EXCLUDED")) {
          await ex({ kind: "non_owner_money_in_trust", severity: "MEDIUM", propertyId, subjectType: "ota_payout", subjectId: payoutId,
            dedupeKey: `ota_payout:${payoutId}:${propertyId}:in_trust`, amountAtRiskMinor: h.totalMinor,
            title: `${h.name} ${h.model === "ARBITRAGE" ? "is Lumina's own rental" : "isn't Lumina's business"}, but Airbnb paid ${formatMinor(h.totalMinor)} of its money on ${p.payoutDate} into the trust account. Trust money must stay separate.` });
        }
      }
    }

    for (const [title, u] of unknownListings) {
      await ex({ kind: "airbnb_listing_not_in_guesty", severity: "MEDIUM", subjectType: "airbnb_listing", subjectId: title,
        dedupeKey: `airbnb_listing_not_in_guesty:${title}`, amountAtRiskMinor: u.totalMinor,
        detail: { items: u.count, first: u.first, last: u.last, codes: u.codes },
        title: `Airbnb paid ${formatMinor(u.totalMinor)} for "${title}" (${u.count} items, ${u.first} to ${u.last}), but these bookings aren't in Guesty. Tell us which home this is.` });
    }

    // Compare what Airbnb paid for finished stays with what Guesty expected.
    const cutoff = parsed.lastDate ?? now.toISOString().slice(0, 10);
    for (const reservationId of touchedReservations) {
      const r = (await tx.query(
        `SELECT r.confirmation_code, r.check_out::text AS check_out, r.property_id, p.display_name, v.expected_payout_minor,
                coalesce(sum(l.amount_minor),0)::bigint AS paid,
                coalesce(sum(l.amount_minor) FILTER (WHERE l.kind='Pass Through Tot'),0)::bigint AS pass_through
           FROM reservation r
           JOIN reservation_version v ON v.tenant_id=r.tenant_id AND v.reservation_id=r.id AND v.version=r.current_version
           LEFT JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
           JOIN ota_payout_line l ON l.tenant_id=r.tenant_id AND l.reservation_id=r.id
          WHERE r.tenant_id=$1 AND r.id=$2
          GROUP BY r.tenant_id, r.id, p.display_name, v.expected_payout_minor`, [tenantId, reservationId])).rows[0];
      if (!r || r.expected_payout_minor === null || !r.check_out || r.check_out >= cutoff) continue;
      const exp = BigInt(r.expected_payout_minor), paid = BigInt(r.paid), pt = BigInt(r.pass_through);
      if (paid === exp || paid - pt === exp) continue;
      await ex({ kind: "airbnb_amount_differs", severity: "LOW", propertyId: r.property_id, subjectType: "reservation", subjectId: reservationId,
        dedupeKey: `reservation:${reservationId}:airbnb_paid:${paid}:${exp}`, amountAtRiskMinor: paid - pt - exp,
        detail: { airbnb_paid_minor: paid.toString(), pass_through_tax_minor: pt.toString(), guesty_expected_minor: exp.toString() },
        title: `${r.display_name ?? "A home"}, booking ${r.confirmation_code}: Airbnb paid ${formatMinor(paid - pt)} (plus ${formatMinor(pt)} tax passed through) but Guesty expected ${formatMinor(exp)}.` });
    }

    // Managed homes with Airbnb stays in this export's dates but no payouts in it: their money goes somewhere
    // this export doesn't show (another Airbnb payout account), so trust can't be confirmed for them.
    if (parsed.firstDate && parsed.lastDate) {
      const missing = (await tx.query(
        `SELECT p.id, p.display_name, count(*)::int AS stays
           FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
           JOIN management_agreement m ON m.tenant_id=p.tenant_id AND m.property_id=p.id AND m.valid_to IS NULL AND m.operating_model='CUSTODIAL'
          WHERE r.tenant_id=$1 AND r.channel='airbnb' AND r.status='confirmed' AND r.check_in BETWEEN $2 AND $3
            AND NOT EXISTS (SELECT 1 FROM ota_payout_line l WHERE l.tenant_id=r.tenant_id AND l.property_id=p.id)
          GROUP BY p.id, p.display_name`, [tenantId, parsed.firstDate, parsed.lastDate])).rows;
      for (const m of missing) {
        await ex({ kind: "owner_payouts_not_seen", severity: "MEDIUM", propertyId: m.id, subjectType: "property", subjectId: m.id,
          dedupeKey: `property:${m.id}:airbnb_payouts_not_seen`,
          title: `${m.display_name} is managed for its owner (payouts belong in the trust account), but none of its ${m.stays} Airbnb stays were paid through this Airbnb account. Its payouts go to an account we can't see yet.` });
      }
    }

    await tx.query("UPDATE sync_run SET status='SUCCEEDED', finished_at=now(), stats = stats || $3::jsonb WHERE tenant_id=$1 AND id=$2",
      [tenantId, run, JSON.stringify({ ...stats, byAccount: undefined })]);
    return stats;
  });
}
