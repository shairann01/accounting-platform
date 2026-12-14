import "server-only";
import { inTenant, maybeTenantId } from "./db";
import { todayKey } from "./ledger";

/** Days after check-out by which a security deposit should be refunded or a claim decided. */
export const DEPOSIT_DECIDE_DAYS = 14;

/** Guest security deposits billed inside Guesty bookings, with what was decided for each. Guest names are never stored. */
export async function deposits() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const rows = (await tx.query(
      `SELECT r.id, r.confirmation_code, r.channel, r.check_in::text AS ci, r.check_out::text AS co, p.id AS property_id, p.display_name AS home, p.photo_url,
              (v.components->'components'->>'security_deposit')::bigint AS amount,
              d.outcome, d.kept_minor, d.note, d.decided_by, d.decided_at
         FROM reservation r JOIN reservation_version v ON v.tenant_id=r.tenant_id AND v.reservation_id=r.id AND v.version=r.current_version
         JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
         LEFT JOIN deposit_decision d ON d.tenant_id=r.tenant_id AND d.reservation_id=r.id
        WHERE r.tenant_id=$1 AND r.status='confirmed' AND (v.components->'components'->>'security_deposit') IS NOT NULL
        ORDER BY r.check_out DESC`, [t])).rows;
    const today = todayKey();
    const due = (co: string) => new Date(Date.parse(co) + DEPOSIT_DECIDE_DAYS * 86400000).toISOString().slice(0, 10);
    const list = rows.map((r: any) => ({
      ...r, amount: BigInt(r.amount), kept: r.kept_minor != null ? BigInt(r.kept_minor) : 0n, dueBy: due(r.co),
      state: r.outcome ? "decided" : r.ci > today ? "upcoming" : r.co > today ? "in_stay" : due(r.co) < today ? "overdue" : "to_decide",
    }));
    const held = list.filter((d) => !d.outcome).reduce((s, d) => s + d.amount, 0n);
    return { list, held, overdue: list.filter((d) => d.state === "overdue").length, toDecide: list.filter((d) => d.state === "to_decide" || d.state === "overdue").length };
  });
}

/**
 * Late or missing money, worked out from what we already have:
 *  - Airbnb bookings that checked in a while ago (Airbnb pays about a day after check-in) but aren't in any payout,
 *    counted only inside the dates the Airbnb file covers.
 *  - Airbnb payouts to the trust account that never showed up in the bank, inside the dates the bank lines cover.
 */
export async function payoutAlerts() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const cover = (await tx.query("SELECT min(payout_date)::text AS a, max(payout_date)::text AS b FROM ota_payout WHERE tenant_id=$1", [t])).rows[0];
    let missing: any[] = [];
    if (cover?.a) {
      missing = (await tx.query(
        `SELECT r.id, r.confirmation_code, r.check_in::text AS ci, r.check_out::text AS co, p.display_name AS home, p.id AS property_id, v.expected_payout_minor,
                m.operating_model AS model
           FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
           JOIN reservation_version v ON v.tenant_id=r.tenant_id AND v.reservation_id=r.id AND v.version=r.current_version
           LEFT JOIN management_agreement m ON m.tenant_id=r.tenant_id AND m.property_id=r.property_id AND m.valid_from <= r.check_in AND (m.valid_to IS NULL OR m.valid_to > r.check_in)
          WHERE r.tenant_id=$1 AND r.status='confirmed' AND r.channel ILIKE 'airbnb%' AND r.check_in >= $2::date AND r.check_in <= $3::date - 3
            AND coalesce(m.operating_model,'') NOT IN ('EXCLUDED','NON_CUSTODIAL_SPLIT','NON_CUSTODIAL_INVOICE')
            AND EXISTS (SELECT 1 FROM ota_payout_line l2 WHERE l2.tenant_id=r.tenant_id AND l2.property_id=r.property_id)
            AND v.expected_payout_minor > 0
            AND NOT EXISTS (SELECT 1 FROM ota_payout_line l WHERE l.tenant_id=r.tenant_id AND (l.reservation_id=r.id OR l.confirmation_code=r.confirmation_code))
          ORDER BY r.check_in DESC LIMIT 50`, [t, cover.a, cover.b])).rows;
    }
    const bankCover = (await tx.query(
      `SELECT min(b.posted_on)::text AS a, max(b.posted_on)::text AS b FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
        WHERE b.tenant_id=$1 AND fa.purpose='TRUST'`, [t])).rows[0];
    let notInBank: any[] = [];
    if (bankCover?.a) {
      notInBank = (await tx.query(
        `SELECT o.id, o.payout_date::text AS d, o.paid_out_minor, o.reference_code FROM ota_payout o JOIN financial_account fa ON fa.tenant_id=o.tenant_id AND fa.id=o.financial_account_id
          WHERE o.tenant_id=$1 AND fa.purpose='TRUST' AND o.payout_date >= $2::date AND o.payout_date <= $3::date - 5
            AND NOT EXISTS (SELECT 1 FROM payout_bank_match pm WHERE pm.tenant_id=o.tenant_id AND pm.ota_payout_id=o.id)
          ORDER BY o.payout_date DESC LIMIT 50`, [t, bankCover.a, bankCover.b])).rows;
    }
    return { missing, notInBank, cover, bankCover };
  });
}

/** Reserve target per managed home, for the Payouts page. */
export async function reserveRows() {
  return inTenant(async (tx, t) => (await tx.query(
    `SELECT p.id, p.display_name,
            (SELECT target_minor FROM owner_reserve r WHERE r.tenant_id=p.tenant_id AND r.property_id=p.id AND r.valid_from <= current_date ORDER BY valid_from DESC, created_at DESC LIMIT 1) AS target
       FROM property p JOIN management_agreement m ON m.tenant_id=p.tenant_id AND m.property_id=p.id AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date)
      WHERE p.tenant_id=$1 AND m.operating_model='CUSTODIAL' ORDER BY p.display_name`, [t])).rows);
}

/** An owner's recorded bank changes, newest first. */
export async function bankChanges(partyId: string) {
  return inTenant(async (tx, t) => (await tx.query(
    `SELECT id, bank_name, last4, recorded_by, created_at, verified_at, verified_by, verified_how FROM owner_bank_change
      WHERE tenant_id=$1 AND party_id=$2 ORDER BY created_at DESC`, [t, partyId])).rows);
}
