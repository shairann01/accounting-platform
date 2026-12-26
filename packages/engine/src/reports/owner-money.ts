/**
 * Per-stay money split for reports, statement drafts and payout previews. READ-ONLY: computes from Guesty
 * reservations and the recorded commission terms with the same fee engine the ledger uses; posts nothing.
 * Before the books start these numbers are previews ("what the statement would say"), never payable amounts.
 */
import type { Tx } from "../db/pool.js";
import { allocate } from "../money/money.js";
import { computeCustodialSplit, PayoutVariance } from "../rules/reservation.js";
import { termsForReservation } from "../identity/terms.js";

export interface StayMoney {
  reservationId: string; propertyId: string; home: string; photoUrl: string | null; model: string | null;
  channel: string; code: string | null; checkIn: string; checkOut: string; nights: number;
  payout: bigint; taxes: bigint;
  /** Guest security deposit billed inside the booking: held for the guest, never revenue, left out of every split. */
  deposit: bigint; ownerGross: bigint; channelFeeOwner: bigint; commission: bigint; ownerNet: bigint; luminaNet: bigint;
  rateBps: number | null;
  /** What the commission rate was applied to, and the statement-level parts of this stay's terms. */
  commissionBase: bigint;
  lessChargeSections: string[];
  cleaningCostPerStay: bigint | null;
  /** The guest paid the owner directly: shown for information, adds nothing to trust or to what Lumina owes. */
  ownerCollected: boolean;
  /** Why the split couldn't be worked out, in plain words (no terms, payout doesn't add up). */
  issue: string | null;
  /** The booking was cancelled; only returned when asked for (includeCanceled). */
  canceled?: boolean;
  owners: Array<{ partyId: string; name: string; shareBps: number; amount: bigint }>;
}

/** Confirmed stays checking out in [from, to), with each one's owner/Lumina split. */
export async function stayMoney(
  tx: Tx, tenantId: string, from: string, to: string, opts: { propertyId?: string; reservationIds?: string[]; includeCanceled?: boolean } = {},
): Promise<StayMoney[]> {
  const propertyId = opts.propertyId;
  const rows = (await tx.query(
    `SELECT r.id, r.confirmation_code, r.channel, r.check_in::text AS ci, r.check_out::text AS co, r.nights, r.booked_on::text AS bo, r.status,
            r.property_id, p.display_name, p.photo_url, v.components, v.expected_payout_minor,
            (SELECT collected_by FROM stay_collection sc WHERE sc.tenant_id=r.tenant_id AND sc.reservation_id=r.id) AS collected_by,
            (SELECT operating_model FROM management_agreement m WHERE m.tenant_id=r.tenant_id AND m.property_id=r.property_id
               AND m.valid_from <= r.check_in AND (m.valid_to IS NULL OR m.valid_to > r.check_in)) AS model
       FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
       JOIN reservation_version v ON v.tenant_id=r.tenant_id AND v.reservation_id=r.id AND v.version=r.current_version
      WHERE r.tenant_id=$1 AND (r.status='confirmed' OR ($6 AND r.status IN ('canceled','cancelled'))) AND r.check_out >= $2 AND r.check_out < $3 AND ($4::uuid IS NULL OR r.property_id=$4)
        AND ($5::uuid[] IS NULL OR r.id = ANY($5::uuid[]))
      ORDER BY r.check_out, r.id`, [tenantId, from, to, propertyId ?? null, opts.reservationIds ?? null, !!opts.includeCanceled])).rows;
  const out: StayMoney[] = [];
  for (const r of rows) {
    const c = r.components ?? {};
    const comps = Object.fromEntries(Object.entries((c.components ?? {}) as Record<string, string>).map(([k, v]) => [k, BigInt(v)]));
    const deposit = comps.security_deposit ?? 0n;
    delete comps.security_deposit;
    const payout = BigInt(r.expected_payout_minor ?? 0) - deposit;
    const taxes = BigInt(c.taxesInPayout ?? 0);
    const base: StayMoney = {
      reservationId: r.id, propertyId: r.property_id, home: r.display_name, photoUrl: r.photo_url, model: r.model,
      channel: r.channel, code: r.confirmation_code, checkIn: r.ci, checkOut: r.co, nights: r.nights ?? 0,
      payout, taxes, deposit, ownerGross: 0n, channelFeeOwner: 0n, commission: 0n, ownerNet: 0n, luminaNet: 0n, rateBps: null, issue: null, owners: [],
      commissionBase: 0n, lessChargeSections: [], cleaningCostPerStay: null, ownerCollected: false,
      ...(r.status === "confirmed" ? {} : { canceled: true }),
    };
    if (r.model === "ARBITRAGE") { out.push({ ...base, luminaNet: payout - taxes }); continue; }
    if (r.model === "EXCLUDED") continue;
    if (r.collected_by === "OWNER") {
      // Not Lumina's money: no payout to trust, no commission (until the person says otherwise), nothing owed.
      const gross = Object.entries(comps).filter(([k]) => !k.startsWith("ota_resolution")).reduce((a, [, v]) => a + v, 0n);
      out.push({ ...base, payout: 0n, taxes: 0n, ownerGross: gross, ownerCollected: true });
      continue;
    }
    if (!r.model) { out.push({ ...base, issue: "Home not set up yet" }); continue; }
    const t = await termsForReservation(tx, tenantId, { propertyId: r.property_id, checkIn: r.ci, bookedOn: r.bo });
    if (!t) { out.push({ ...base, issue: "No commission set for this stay" }); continue; }
    try {
      const s = computeCustodialSplit({
        reservationId: r.id, propertyId: r.property_id, currency: "USD", checkIn: r.ci, checkOut: r.co,
        components: comps, otaHostFee: BigInt(c.otaHostFee ?? 0), taxesInPayout: taxes, expectedPayout: payout,
      }, t.terms);
      const ex = s.explanation as any;
      const owners = (await tx.query(
        `SELECT o.owner_party_id, pa.display_name, o.share_bps FROM ownership o JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
          WHERE o.tenant_id=$1 AND o.property_id=$2 AND o.valid_from <= $3 AND (o.valid_to IS NULL OR o.valid_to > $3) ORDER BY pa.display_name, o.owner_party_id`,
        [tenantId, r.property_id, r.ci])).rows;
      const parts = owners.length ? allocate(s.ownerNet, owners.map((o: any) => ({ key: String(o.owner_party_id), weight: BigInt(o.share_bps) }))) : [];
      out.push({
        ...base, ownerGross: BigInt(ex.ownerNet.ownerGross), channelFeeOwner: BigInt(ex.ownerNet.lessOtaFee), commission: s.commission,
        ownerNet: s.ownerNet, luminaNet: s.managerNet, rateBps: t.terms.commission.rateBps,
        commissionBase: BigInt(ex.commission.base), lessChargeSections: t.terms.commission.lessChargeSections,
        cleaningCostPerStay: t.terms.cleaningCostPerStayMinor != null ? BigInt(t.terms.cleaningCostPerStayMinor) : null,
        owners: owners.map((o: any, i: number) => ({ partyId: o.owner_party_id, name: String(o.display_name).replace(/\s+/g, " "), shareBps: o.share_bps, amount: parts[i]!.amountMinor })),
      });
    } catch (e) {
      if (e instanceof PayoutVariance) out.push({ ...base, issue: "Payout doesn't add up in Guesty" });
      else out.push({ ...base, issue: "Has a negative line in Guesty; needs a look" });
    }
  }
  return out;
}
