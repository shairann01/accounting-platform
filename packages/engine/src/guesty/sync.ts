/**
 * Read-only Guesty ingestion: listings → universal property identity, owners → parties,
 * reservations → versioned business objects. Lands every payload in raw_object first (immutable,
 * versioned on change), so every canonical record traces back to what Guesty sent.
 * Posts nothing to the ledger: a reservation is a memo until money arrives (A-1, cash-backed trust).
 */
import type pg from "pg";
import { withTenant, type Tx } from "../db/pool.js";
import { newId, sha256, canonicalJson } from "../db/ids.js";
import { recordAudit } from "../ledger/setup.js";
import {
  addAlias, createOwnership, createParty, createProperty, findPropertyByExternal, mapExternalId,
  openException, operatingModelOn, resolveProperty,
} from "../identity/registry.js";
import { CONNECTOR_VERSION, mapListing, mapReservation } from "./mapper.js";
import { checkPropertySetup } from "../identity/operating-model.js";
import type { TenantHandles } from "../tenant/bootstrap.js";

export interface GuestySource {
  listings(): AsyncIterable<any>;
  reservations(): AsyncIterable<any>;
  /** Owners projected to {_id, name, listings} only; no contact details are passed in. */
  owners(): Promise<Array<{ _id: string; name: string; listings?: string[] }>>;
}

export interface SyncStats {
  listings: number; propertiesCreated: number; propertiesUpdated: number;
  owners: number; ownersCreated: number; ownershipsCreated: number;
  reservations: number; reservationsCreated: number; reservationVersionsAdded: number; reservationsUnchanged: number;
  rawObjectsLanded: number; exceptionsOpened: number;
}

async function landRaw(
  tx: Tx, tenantId: string, a: { objectType: string; providerId: string; payload: unknown; runId: string; connectionId: string; fetchedAt: Date },
): Promise<{ rawId: string; version: number; changed: boolean }> {
  const hash = sha256(a.payload);
  const last = await tx.query(
    `SELECT id, version, sha256 FROM raw_object WHERE tenant_id=$1 AND provider='guesty' AND object_type=$2 AND provider_object_id=$3
      ORDER BY version DESC LIMIT 1`,
    [tenantId, a.objectType, a.providerId],
  );
  const prev = last.rows[0];
  if (prev && Buffer.from(prev.sha256).equals(hash)) return { rawId: prev.id, version: prev.version, changed: false };
  const id = newId();
  const version = (prev?.version ?? 0) + 1;
  await tx.query(
    `INSERT INTO raw_object (tenant_id, id, provider, object_type, provider_object_id, version, previous_id, sha256, payload, fetched_at, source_channel, sync_run_id, connection_id)
     VALUES ($1,$2,'guesty',$3,$4,$5,$6,$7,$8,$9,'api',$10,$11)`,
    [tenantId, id, a.objectType, a.providerId, version, prev?.id ?? null, hash, canonicalJson(a.payload), a.fetchedAt, a.runId, a.connectionId],
  );
  return { rawId: id, version, changed: true };
}

export async function syncGuesty(db: pg.Pool, t: TenantHandles, source: GuestySource, now = new Date()): Promise<SyncStats> {
  const tenantId = t.tenantId;
  const stats: SyncStats = {
    listings: 0, propertiesCreated: 0, propertiesUpdated: 0, owners: 0, ownersCreated: 0, ownershipsCreated: 0,
    reservations: 0, reservationsCreated: 0, reservationVersionsAdded: 0, reservationsUnchanged: 0, rawObjectsLanded: 0, exceptionsOpened: 0,
  };
  const today = now.toISOString().slice(0, 10);

  const { connectionId, runId } = await withTenant(db, tenantId, async (tx) => {
    let c = (await tx.query("SELECT id FROM connection WHERE tenant_id=$1 AND provider='guesty' AND label='Lumina Guesty'", [tenantId])).rows[0]?.id;
    if (!c) {
      c = newId();
      await tx.query("INSERT INTO connection (tenant_id, id, provider, label, mode) VALUES ($1,$2,'guesty','Lumina Guesty','READ_ONLY')", [tenantId, c]);
    }
    const run = newId();
    await tx.query("INSERT INTO sync_run (tenant_id, id, connection_id, kind, status, connector_version) VALUES ($1,$2,$3,'backfill','RUNNING',$4)", [tenantId, run, c, CONNECTOR_VERSION]);
    return { connectionId: c as string, runId: run };
  });

  try {
    // Collect source data first (network), then write in short transactions.
    const listings: any[] = []; for await (const l of source.listings()) listings.push(l);
    const owners = await source.owners();
    const reservations: any[] = []; for await (const r of source.reservations()) reservations.push(r);
    const fetchedAt = new Date();

    const ex = async (tx: Tx, e: Parameters<typeof openException>[2]) => { if (await openException(tx, tenantId, e)) stats.exceptionsOpened++; };

    // 1. Owners → parties (crosswalk on Guesty owner id).
    const ownerParty = new Map<string, string>();
    await withTenant(db, tenantId, async (tx) => {
      for (const o of owners) {
        stats.owners++;
        const raw = await landRaw(tx, tenantId, { objectType: "owner", providerId: o._id, payload: o, runId, connectionId, fetchedAt });
        if (raw.changed) stats.rawObjectsLanded++;
        const found = await tx.query(
          `SELECT party_id FROM party_external_id WHERE tenant_id=$1 AND provider='guesty' AND external_type='owner_id' AND external_id=$2`, [tenantId, o._id]);
        let partyId = found.rows[0]?.party_id as string | undefined;
        if (!partyId) {
          partyId = await createParty(tx, tenantId, "OWNER", o.name || `Guesty owner ${o._id}`);
          await tx.query(`INSERT INTO party_external_id (tenant_id, id, party_id, provider, external_type, external_id) VALUES ($1,$2,$3,'guesty','owner_id',$4)`,
            [tenantId, newId(), partyId, o._id]);
          stats.ownersCreated++;
        } else if (o.name) {
          await tx.query("UPDATE party SET display_name=$3 WHERE tenant_id=$1 AND id=$2 AND display_name<>$3", [tenantId, partyId, o.name]);
        }
        ownerParty.set(o._id, partyId);
      }
    });

    // 2. Listings → properties via the crosswalk. Exact Guesty listing id is the identity key.
    const listingProperty = new Map<string, string>();
    await withTenant(db, tenantId, async (tx) => {
      for (const raw of listings) {
        stats.listings++;
        const l = mapListing(raw);
        const landed = await landRaw(tx, tenantId, { objectType: "listing", providerId: l.listingId, payload: raw, runId, connectionId, fetchedAt });
        if (landed.changed) stats.rawObjectsLanded++;
        const validFrom = typeof raw.createdAt === "string" ? raw.createdAt.slice(0, 10) : today;
        const ref = { provider: "guesty", externalType: "listing_id", externalId: l.listingId };
        let propertyId = await findPropertyByExternal(tx, tenantId, ref);
        if (!propertyId) {
          propertyId = await createProperty(tx, tenantId, { displayName: l.displayName, timezone: l.timezone, address: l.address ?? undefined, status: l.status });
          await mapExternalId(tx, tenantId, propertyId, ref, {
            validFrom, confirmedBy: t.systemActorId,
            evidence: { layer: 1, rule: "property created from its own Guesty listing", raw_object_id: landed.rawId },
          });
          await recordAudit(tx, tenantId, { actorKind: "SYSTEM", actorId: CONNECTOR_VERSION, action: "property.create_from_guesty", objectType: "property", objectId: propertyId, detail: { listingId: l.listingId } });
          stats.propertiesCreated++;
        } else {
          const u = await tx.query(
            `UPDATE property SET display_name=$3, timezone=$4, address=$5, status=$6, updated_at=now()
              WHERE tenant_id=$1 AND id=$2 AND (display_name, timezone, address, status) IS DISTINCT FROM ($3, $4, $5::jsonb, $6)`,
            [tenantId, propertyId, l.displayName, l.timezone, l.address ? JSON.stringify(l.address) : null, l.status]);
          if (u.rowCount) stats.propertiesUpdated++;
        }
        listingProperty.set(l.listingId, propertyId);
        for (const a of l.aliases) await addAlias(tx, tenantId, propertyId, { alias: a.alias, kind: a.kind, source: "guesty", validFrom });
        for (const osId of l.luminaOsIds) {
          const osRef = { provider: "lumina_os", externalType: "property_id", externalId: osId };
          if (!(await findPropertyByExternal(tx, tenantId, osRef))) {
            await mapExternalId(tx, tenantId, propertyId, osRef, { validFrom, confirmedBy: t.systemActorId, evidence: { layer: 1, rule: "lumina-os-<id> tag on the Guesty listing", raw_object_id: landed.rawId } });
          }
        }

        // Ownership: one linked Guesty owner → 100% share from the listing's start; several → a person sets shares.
        const linked = l.ownerIds.filter((o) => ownerParty.has(o));
        if (linked.length === 1) {
          const exists = await tx.query("SELECT 1 FROM ownership WHERE tenant_id=$1 AND property_id=$2", [tenantId, propertyId]);
          if (!exists.rowCount) {
            await createOwnership(tx, tenantId, { propertyId, ownerPartyId: ownerParty.get(linked[0]!)!, shareBps: 10000, validFrom });
            stats.ownershipsCreated++;
          }
        } else if (linked.length > 1) {
          await ex(tx, { kind: "ownership_shares_needed", severity: "MEDIUM", propertyId, subjectType: "property", subjectId: propertyId,
            dedupeKey: `property:${propertyId}:ownership_shares`, title: `${l.displayName}: ${linked.length} owners linked in Guesty; ownership shares must be set` });
        }

        // Property-first: every active property needs its operating model before anything posts.
        if (l.status === "active" && !(await operatingModelOn(tx, tenantId, propertyId, today))) {
          await ex(tx, { kind: "operating_model_missing", severity: "MEDIUM", propertyId, subjectType: "property", subjectId: propertyId,
            dedupeKey: `property:${propertyId}:operating_model`,
            title: `${l.displayName}: set whether this home is managed for an owner (trust), co-hosted, or Lumina's own lease (arbitrage)`,
            detail: { guestyOwnersLinked: linked.length, hint: linked.length === 0 ? "No owner in Guesty: possibly an arbitrage unit" : "Owner linked in Guesty: managed or co-hosted" } });
        }
      }
    });

    // 3. Reservations → versioned business objects. A new version only when Guesty's payload changed.
    await withTenant(db, tenantId, async (tx) => {
      for (const raw of reservations) {
        stats.reservations++;
        const m = mapReservation(raw);
        const landed = await landRaw(tx, tenantId, { objectType: "reservation", providerId: m.reservationId, payload: raw, runId, connectionId, fetchedAt });
        if (landed.changed) stats.rawObjectsLanded++;
        const asOf = m.checkIn ?? today;
        const propertyId = await resolveProperty(tx, tenantId, { provider: "guesty", externalType: "listing_id", externalId: m.listingId }, asOf)
          ?? listingProperty.get(m.listingId) ?? null;

        const existing = (await tx.query("SELECT id, current_version FROM reservation WHERE tenant_id=$1 AND provider='guesty' AND provider_reservation_id=$2", [tenantId, m.reservationId])).rows[0];
        let reservationId: string;
        let version: number;
        if (!existing) {
          reservationId = newId();
          version = 1;
          await tx.query(
            `INSERT INTO reservation (tenant_id, id, property_id, provider, provider_reservation_id, confirmation_code, channel, check_in, check_out, nights, status, currency, current_version)
             VALUES ($1,$2,$3,'guesty',$4,$5,$6,$7,$8,$9,$10,$11,1)`,
            [tenantId, reservationId, propertyId, m.reservationId, m.confirmationCode, m.channel, m.checkIn, m.checkOut, m.nights, m.status, m.currency]);
          stats.reservationsCreated++;
        } else {
          reservationId = existing.id;
          const lastVersion = await tx.query("SELECT raw_object_id FROM reservation_version WHERE tenant_id=$1 AND reservation_id=$2 AND version=$3", [tenantId, reservationId, existing.current_version]);
          if (lastVersion.rows[0]?.raw_object_id === landed.rawId) { stats.reservationsUnchanged++; continue; }
          version = existing.current_version + 1;
          await tx.query(
            `UPDATE reservation SET property_id=$3, confirmation_code=$4, channel=$5, check_in=$6, check_out=$7, nights=$8, status=$9, currency=$10, current_version=$11, updated_at=now()
              WHERE tenant_id=$1 AND id=$2`,
            [tenantId, reservationId, propertyId, m.confirmationCode, m.channel, m.checkIn, m.checkOut, m.nights, m.status, m.currency, version]);
        }
        await tx.query(
          `INSERT INTO reservation_version (tenant_id, reservation_id, version, raw_object_id, captured_at, status, check_in, check_out, components, expected_payout_minor, settings_snapshot)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [tenantId, reservationId, version, landed.rawId, fetchedAt, m.status, m.checkIn, m.checkOut,
            canonicalJson({ components: m.components, otaHostFee: m.otaHostFee, taxesInPayout: m.taxesInPayout, lines: m.lines }),
            m.expectedPayout.toString(), m.settingsSnapshot === null ? null : canonicalJson(m.settingsSnapshot)]);
        stats.reservationVersionsAdded++;

        if (!propertyId) {
          await ex(tx, { kind: "reservation_property_unmapped", severity: "HIGH", subjectType: "reservation", subjectId: reservationId,
            dedupeKey: `reservation:${reservationId}:unmapped`, amountAtRiskMinor: m.expectedPayout,
            title: `Reservation ${m.confirmationCode ?? m.reservationId} is for a Guesty listing we don't know` });
        }
        for (const issue of m.issues) {
          await ex(tx, { kind: issue.kind, severity: issue.severity, propertyId, subjectType: "reservation", subjectId: reservationId,
            dedupeKey: `reservation:${reservationId}:${issue.kind}`, amountAtRiskMinor: m.expectedPayout,
            title: `${m.confirmationCode ?? m.reservationId}: ${issue.title}`, detail: issue.detail ?? {} });
        }
      }
    });

    stats.exceptionsOpened += await withTenant(db, tenantId, (tx) => checkPropertySetup(tx, tenantId));
    await withTenant(db, tenantId, (tx) => tx.query(
      "UPDATE sync_run SET status='SUCCEEDED', finished_at=now(), stats=$3 WHERE tenant_id=$1 AND id=$2", [tenantId, runId, JSON.stringify(stats)]));
    return stats;
  } catch (err: any) {
    await withTenant(db, tenantId, (tx) => tx.query(
      "UPDATE sync_run SET status='FAILED', finished_at=now(), error=$3, stats=$4 WHERE tenant_id=$1 AND id=$2",
      [tenantId, runId, String(err?.message ?? err).slice(0, 2000), JSON.stringify(stats)]));
    throw err;
  }
}
