/**
 * Universal property identity (DATABASE_SCHEMA.md §3).
 * Rule: a record is auto-assigned to a property only through an exact crosswalk hit
 * (property_external_id) or an approved rule. Anything else becomes an exception for a person.
 */
import type { Tx } from "../db/pool.js";
import { newId } from "../db/ids.js";

export interface ExternalRef { provider: string; externalType: string; externalId: string }

export async function createProperty(
  tx: Tx, tenantId: string,
  p: { displayName: string; timezone: string; address?: unknown; status?: "onboarding" | "active" | "inactive" | "offboarded" },
): Promise<string> {
  const id = newId();
  await tx.query(
    `INSERT INTO property (tenant_id, id, display_name, address, timezone, status) VALUES ($1,$2,$3,$4,$5,$6)`,
    [tenantId, id, p.displayName, p.address === undefined ? null : JSON.stringify(p.address), p.timezone, p.status ?? "active"],
  );
  return id;
}

/** Adds a crosswalk mapping. The database rejects a mapping that overlaps an existing one in time. */
export async function mapExternalId(
  tx: Tx, tenantId: string, propertyId: string, ref: ExternalRef,
  m: { validFrom: string; validTo?: string | null; confirmedBy: string; evidence: unknown },
): Promise<string> {
  const id = newId();
  await tx.query(
    `INSERT INTO property_external_id (tenant_id, id, property_id, provider, external_type, external_id, valid_from, valid_to, confirmed_by, evidence)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [tenantId, id, propertyId, ref.provider, ref.externalType, ref.externalId, m.validFrom, m.validTo ?? null, m.confirmedBy, JSON.stringify(m.evidence)],
  );
  return id;
}

/** Exact crosswalk lookup as of a date. Returns null when nothing maps (caller opens an exception). */
export async function resolveProperty(tx: Tx, tenantId: string, ref: ExternalRef, asOf: string): Promise<string | null> {
  const r = await tx.query(
    `SELECT property_id FROM property_external_id
      WHERE tenant_id=$1 AND provider=$2 AND external_type=$3 AND external_id=$4
        AND valid_from <= $5 AND (valid_to IS NULL OR valid_to > $5)`,
    [tenantId, ref.provider, ref.externalType, ref.externalId, asOf],
  );
  return r.rows[0]?.property_id ?? null;
}

/** Any mapping regardless of dates (used to recognise a listing we already know). */
export async function findPropertyByExternal(tx: Tx, tenantId: string, ref: ExternalRef): Promise<string | null> {
  const r = await tx.query(
    `SELECT property_id FROM property_external_id WHERE tenant_id=$1 AND provider=$2 AND external_type=$3 AND external_id=$4
      ORDER BY valid_from DESC LIMIT 1`,
    [tenantId, ref.provider, ref.externalType, ref.externalId],
  );
  return r.rows[0]?.property_id ?? null;
}

export async function addAlias(
  tx: Tx, tenantId: string, propertyId: string, a: { alias: string; kind: string; source: string; validFrom: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO property_alias (tenant_id, id, property_id, alias, alias_kind, source, valid_from)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [tenantId, newId(), propertyId, a.alias, a.kind, a.source, a.validFrom],
  );
}

export async function createParty(
  tx: Tx, tenantId: string, kind: "OWNER" | "GUEST" | "VENDOR" | "OTA" | "TAX_AUTHORITY" | "LANDLORD" | "ENTITY", displayName: string,
): Promise<string> {
  const id = newId();
  await tx.query("INSERT INTO party (tenant_id, id, kind, display_name) VALUES ($1,$2,$3,$4)", [tenantId, id, kind, displayName]);
  return id;
}

export async function createOwnership(
  tx: Tx, tenantId: string, o: { propertyId: string; ownerPartyId: string; shareBps: number; validFrom: string; validTo?: string | null },
): Promise<string> {
  const id = newId();
  await tx.query(
    `INSERT INTO ownership (tenant_id, id, property_id, owner_party_id, share_bps, valid_from, valid_to) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, id, o.propertyId, o.ownerPartyId, o.shareBps, o.validFrom, o.validTo ?? null],
  );
  return id;
}

/** Owners of a property on a date. Shares must total 100% or recognition refuses to post. */
export async function ownersOn(tx: Tx, tenantId: string, propertyId: string, date: string) {
  const r = await tx.query(
    `SELECT id, owner_party_id, share_bps FROM ownership
      WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)
      ORDER BY owner_party_id`,
    [tenantId, propertyId, date],
  );
  const owners = r.rows.map((x) => ({ ownershipId: x.id as string, ownerPartyId: x.owner_party_id as string, shareBps: x.share_bps as number }));
  const total = owners.reduce((s, o) => s + o.shareBps, 0);
  return { owners, complete: total === 10000 };
}

export type OperatingModel = "CUSTODIAL" | "NON_CUSTODIAL_SPLIT" | "NON_CUSTODIAL_INVOICE" | "ARBITRAGE" | "EXCLUDED";

export async function setOperatingModel(
  tx: Tx, tenantId: string,
  a: { propertyId: string; legalEntityId: string; model: OperatingModel; validFrom: string; validTo?: string | null; confirmedBy: string },
): Promise<string> {
  const id = newId();
  await tx.query(
    `INSERT INTO management_agreement (tenant_id, id, property_id, legal_entity_id, operating_model, valid_from, valid_to, confirmed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [tenantId, id, a.propertyId, a.legalEntityId, a.model, a.validFrom, a.validTo ?? null, a.confirmedBy],
  );
  return id;
}

export async function operatingModelOn(tx: Tx, tenantId: string, propertyId: string, date: string) {
  const r = await tx.query(
    `SELECT id, operating_model, legal_entity_id FROM management_agreement
      WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)`,
    [tenantId, propertyId, date],
  );
  const row = r.rows[0];
  return row ? { agreementId: row.id as string, model: row.operating_model as OperatingModel, legalEntityId: row.legal_entity_id as string } : null;
}

/** Opens an exception unless an OPEN one with the same dedupe key exists. Returns true when newly opened. */
export async function openException(
  tx: Tx, tenantId: string,
  e: { kind: string; severity: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"; title: string; subjectType: string; subjectId: string;
       dedupeKey: string; propertyId?: string | null; amountAtRiskMinor?: bigint | null; detail?: unknown },
): Promise<boolean> {
  const r = await tx.query(
    `INSERT INTO exception (tenant_id, id, kind, severity, property_id, subject_type, subject_id, amount_at_risk_minor, title, detail, status, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'OPEN',$11)
     ON CONFLICT (tenant_id, dedupe_key) WHERE status = 'OPEN' DO NOTHING`,
    [tenantId, newId(), e.kind, e.severity, e.propertyId ?? null, e.subjectType, e.subjectId,
      e.amountAtRiskMinor?.toString() ?? null, e.title, JSON.stringify(e.detail ?? {}), e.dedupeKey],
  );
  return r.rowCount === 1;
}

/** Opens a problem only if it was never raised before, so one a person already closed doesn't come back on a routine re-check. */
export async function openNewException(tx: Tx, tenantId: string, e: Parameters<typeof openException>[2]): Promise<boolean> {
  if ((await tx.query("SELECT 1 FROM exception WHERE tenant_id=$1 AND dedupe_key=$2 LIMIT 1", [tenantId, e.dedupeKey])).rowCount) return false;
  return openException(tx, tenantId, e);
}
