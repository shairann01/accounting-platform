/**
 * Ownership shares from the owners linked to a listing in Guesty.
 * One owner → 100%. Several owners → equal shares as a working default (largest remainder, stable order),
 * with a low-priority problem asking someone to confirm the split. Existing ownership is never rewritten.
 */
import type { Tx } from "../db/pool.js";
import { allocate } from "../money/money.js";
import { createOwnership, openException } from "./registry.js";

export async function syncOwnershipFromLinks(
  tx: Tx, tenantId: string, a: { propertyId: string; displayName: string; ownerPartyIds: string[]; validFrom: string },
): Promise<{ created: number; exceptionOpened: boolean }> {
  const ids = [...new Set(a.ownerPartyIds)].sort();
  if (ids.length === 0) return { created: 0, exceptionOpened: false };
  const exists = await tx.query("SELECT 1 FROM ownership WHERE tenant_id=$1 AND property_id=$2", [tenantId, a.propertyId]);
  if (exists.rowCount) return { created: 0, exceptionOpened: false };
  const shares = allocate(10000n, ids.map((id) => ({ key: id, weight: 1n })));
  for (const s of shares) {
    await createOwnership(tx, tenantId, { propertyId: a.propertyId, ownerPartyId: s.key, shareBps: Number(s.amountMinor), validFrom: a.validFrom });
  }
  let exceptionOpened = false;
  if (ids.length > 1) {
    exceptionOpened = await openException(tx, tenantId, {
      kind: "ownership_shares_assumed", severity: "LOW", propertyId: a.propertyId, subjectType: "property", subjectId: a.propertyId,
      dedupeKey: `property:${a.propertyId}:ownership_shares_assumed`,
      title: `${a.displayName}: ${ids.length} owners in Guesty, split equally for now. Confirm if the split is different.`,
    });
  }
  return { created: shares.length, exceptionOpened };
}

/**
 * Rebuilds missing ownership from the listings and owners already landed from Guesty (no API calls).
 * Also closes problems that the earlier connector raised by mistake for jointly owned homes.
 */
export async function reconcileOwnershipFromLanded(tx: Tx, tenantId: string): Promise<{ created: number }> {
  const listings = (await tx.query(
    `SELECT DISTINCT ON (r.provider_object_id) r.provider_object_id AS listing_id, r.payload, x.property_id, p.display_name, x.valid_from::text
       FROM raw_object r
       JOIN property_external_id x ON x.tenant_id=r.tenant_id AND x.provider='guesty' AND x.external_type='listing_id' AND x.external_id=r.provider_object_id
       JOIN property p ON p.tenant_id=x.tenant_id AND p.id=x.property_id
      WHERE r.tenant_id=$1 AND r.provider='guesty' AND r.object_type='listing'
      ORDER BY r.provider_object_id, r.version DESC`, [tenantId])).rows;
  let created = 0;
  for (const l of listings) {
    const guestyOwners: string[] = Array.isArray(l.payload?.owners) ? l.payload.owners.map(String) : [];
    if (!guestyOwners.length) continue;
    const parties = (await tx.query(
      `SELECT party_id FROM party_external_id WHERE tenant_id=$1 AND provider='guesty' AND external_type='owner_id' AND external_id = ANY($2)`,
      [tenantId, guestyOwners])).rows.map((r) => r.party_id as string);
    created += (await syncOwnershipFromLinks(tx, tenantId, { propertyId: l.property_id, displayName: l.display_name, ownerPartyIds: parties, validFrom: l.valid_from })).created;
  }
  await tx.query(
    `UPDATE exception e SET status='DISMISSED', resolved_at=now(), resolution='{"reason":"raised in error: owners are linked in Guesty"}'
      WHERE e.tenant_id=$1 AND e.status='OPEN' AND e.kind IN ('owner_missing','ownership_shares_needed')
        AND EXISTS (SELECT 1 FROM ownership o WHERE o.tenant_id=e.tenant_id AND o.property_id=e.property_id)`, [tenantId]);
  return { created };
}
