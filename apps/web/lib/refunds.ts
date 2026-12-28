import "server-only";
import { inTenant, maybeTenantId } from "./db";
import { listArrangements } from "@lumina/engine/identity/arrangements";

export interface HeldLine { payout_id: string; line_no: number; kind: string; code: string | null; home: string | null; payout_date: string; amount: bigint; why: string; canShare: boolean; canOwner: boolean }

/** Everything the Refunds page shows: Airbnb money waiting for an answer, answers given, and refunds recorded on other stays. */
export async function refundsPage() {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const held: HeldLine[] = (await tx.query(
      `SELECT DISTINCT ON (l.payout_id, l.line_no) l.payout_id, l.line_no, l.kind, l.confirmation_code AS code, p.display_name AS home, o.payout_date::text, e.title AS why,
              coalesce(e.amount_at_risk_minor, abs(l.amount_minor)) AS risk, l.amount_minor,
              l.reservation_id IS NOT NULL AS can_share, (l.property_id IS NOT NULL AND l.operating_model='CUSTODIAL') AS can_owner
         FROM exception e JOIN ota_payout_line l ON l.tenant_id=e.tenant_id AND l.payout_id=(e.detail->>'payoutId')::uuid AND l.line_no=(e.detail->>'lineNo')::int
         JOIN ota_payout o ON o.tenant_id=l.tenant_id AND o.id=l.payout_id LEFT JOIN property p ON p.tenant_id=l.tenant_id AND p.id=l.property_id
        WHERE e.tenant_id=$1 AND e.status='OPEN' AND e.kind IN ('trust_payout_before_books','trust_line_unsplit','trust_stay_cash_differs') AND e.detail ? 'payoutId'
        ORDER BY l.payout_id, l.line_no, e.opened_at DESC`, [t])).rows
      .map((r: any) => ({ ...r, amount: BigInt(r.risk), canShare: r.can_share, canOwner: r.can_owner }))
      .sort((a: any, b: any) => (a.payout_date < b.payout_date ? 1 : -1));
    const decided = (await tx.query(
      `SELECT d.payout_id, d.line_no, d.line_kind, d.confirmation_code AS code, d.amount_minor, d.goes_to, d.decided_by, d.note, p.display_name AS home, o.payout_date::text
         FROM payout_line_decision d JOIN ota_payout o ON o.tenant_id=d.tenant_id AND o.id=d.payout_id
         LEFT JOIN ota_payout_line l ON l.tenant_id=d.tenant_id AND l.payout_id=d.payout_id AND l.line_no=d.line_no LEFT JOIN property p ON p.tenant_id=l.tenant_id AND p.id=l.property_id
        WHERE d.tenant_id=$1 ORDER BY d.decided_at DESC LIMIT 100`, [t])).rows;
    const records = (await tx.query(
      `SELECT a.id, a.kind, a.state, a.amount_minor, a.borne_by, a.on_date::text, a.settled_on::text, a.note, a.created_by, a.voided_by, r.confirmation_code AS code, p.display_name AS home
         FROM stay_adjustment a JOIN reservation r ON r.tenant_id=a.tenant_id AND r.id=a.reservation_id JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
        WHERE a.tenant_id=$1 ORDER BY (a.state='OPEN' AND a.voided_at IS NULL) DESC, a.on_date DESC, a.created_at DESC LIMIT 200`, [t])).rows;
    const stays = (await tx.query(
      `SELECT r.id, r.confirmation_code AS code, r.channel, r.check_in::text AS ci, r.status, p.display_name AS home
         FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
         JOIN management_agreement m ON m.tenant_id=r.tenant_id AND m.property_id=r.property_id AND m.operating_model='CUSTODIAL' AND m.valid_from <= r.check_in AND (m.valid_to IS NULL OR m.valid_to > r.check_in)
        WHERE r.tenant_id=$1 AND r.channel NOT ILIKE 'airbnb%' AND r.status IN ('confirmed','canceled','cancelled') AND r.check_in > current_date - 200
        ORDER BY p.display_name, r.check_in DESC LIMIT 500`, [t])).rows;
    return { held, decided, records, stays };
  });
}

/** Homes this owner shares with someone, and any arrangement for one payment to cover both. */
export async function coOwners(partyId: string) {
  return inTenant(async (tx, t) => {
    const pairs = (await tx.query(
      `SELECT DISTINCT p.id AS property_id, p.display_name AS home, y.owner_party_id AS party_id, pa.display_name AS name
         FROM ownership x JOIN ownership y ON y.tenant_id=x.tenant_id AND y.property_id=x.property_id AND y.owner_party_id<>x.owner_party_id AND (y.valid_to IS NULL OR y.valid_to > current_date)
         JOIN property p ON p.tenant_id=x.tenant_id AND p.id=x.property_id JOIN party pa ON pa.tenant_id=y.tenant_id AND pa.id=y.owner_party_id
        WHERE x.tenant_id=$1 AND x.owner_party_id=$2 AND (x.valid_to IS NULL OR x.valid_to > current_date) ORDER BY 2, 4`, [t, partyId])).rows as Array<{ property_id: string; home: string; party_id: string; name: string }>;
    const arrangements = (await listArrangements(tx, t, partyId)).map((a: any) => ({ ...a, active: !a.valid_to })) as Array<any>;
    return { pairs, arrangements };
  });
}
