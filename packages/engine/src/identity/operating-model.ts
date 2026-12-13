import type { Tx } from "../db/pool.js";
import { newId } from "../db/ids.js";
import { recordAudit } from "../ledger/setup.js";
import { setOperatingModel, type OperatingModel } from "./registry.js";

export const OPERATING_MODELS: OperatingModel[] = ["CUSTODIAL", "NON_CUSTODIAL_SPLIT", "NON_CUSTODIAL_INVOICE", "ARBITRAGE", "EXCLUDED"];

/** Finds or creates the USER actor for a named person (until real accounts exist). */
export async function userActor(tx: Tx, tenantId: string, name: string): Promise<string> {
  const r = await tx.query("SELECT id FROM actor WHERE tenant_id=$1 AND kind='USER' AND name=$2", [tenantId, name]);
  if (r.rows[0]) return r.rows[0].id;
  const id = newId();
  await tx.query("INSERT INTO actor (tenant_id, id, kind, name) VALUES ($1,$2,'USER',$3)", [tenantId, id, name]);
  return id;
}

/**
 * A person records how a home works from a date. Any open-ended earlier setting is ended the day before
 * (history is kept, never overwritten). Closes the "operating model missing" problem for that home.
 */
export async function recordOperatingModel(
  tx: Tx, tenantId: string,
  a: { propertyId: string; model: OperatingModel; validFrom: string; validTo?: string | null; userName: string },
): Promise<void> {
  if (!OPERATING_MODELS.includes(a.model)) throw new Error(`Unknown operating model ${a.model}`);
  const actorId = await userActor(tx, tenantId, a.userName);
  const entity = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenantId])).rows[0];
  if (!entity) throw new Error("No legal entity");
  const later = await tx.query(
    "SELECT 1 FROM management_agreement WHERE tenant_id=$1 AND property_id=$2 AND valid_from >= $3", [tenantId, a.propertyId, a.validFrom]);
  if (later.rowCount) throw new Error("A setting already starts on or after that date; pick a later date");
  await tx.query(
    "UPDATE management_agreement SET valid_to=$3 WHERE tenant_id=$1 AND property_id=$2 AND valid_to IS NULL AND valid_from < $3",
    [tenantId, a.propertyId, a.validFrom]);
  await setOperatingModel(tx, tenantId, { propertyId: a.propertyId, legalEntityId: entity.id, model: a.model, validFrom: a.validFrom, validTo: a.validTo ?? null, confirmedBy: actorId });
  await tx.query(
    `UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution=$3
      WHERE tenant_id=$1 AND property_id=$2 AND kind='operating_model_missing' AND status='OPEN'`,
    [tenantId, a.propertyId, JSON.stringify({ by: a.userName, model: a.model, validFrom: a.validFrom })]);
  await recordAudit(tx, tenantId, { actorKind: "USER", actorId: a.userName, action: "property.set_operating_model",
    objectType: "property", objectId: a.propertyId, detail: { model: a.model, validFrom: a.validFrom } });
}

/**
 * Applies a home-name → model map (the person's answers). Homes that already have a setting are left alone,
 * so re-running never rewrites history. Each setting starts on the listing's Guesty start date.
 */
export async function applyOperatingModels(
  tx: Tx, tenantId: string, homes: Record<string, OperatingModel | { model: OperatingModel; until?: string }>, userName: string,
): Promise<{ applied: string[]; alreadySet: string[]; unknown: string[] }> {
  const out = { applied: [] as string[], alreadySet: [] as string[], unknown: [] as string[] };
  for (const [name, setting] of Object.entries(homes)) {
    // A home can be given as just its model, or with the day after its last day ("until", exclusive) when it ended.
    const model = typeof setting === "string" ? setting : setting.model;
    const until = typeof setting === "string" ? null : setting.until ?? null;
    const p = (await tx.query(
      `SELECT p.id, (SELECT min(valid_from)::text FROM property_external_id x WHERE x.tenant_id=p.tenant_id AND x.property_id=p.id AND x.provider='guesty') AS since,
              EXISTS (SELECT 1 FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id) AS has_model
         FROM property p WHERE p.tenant_id=$1 AND p.display_name=$2`, [tenantId, name])).rows;
    if (p.length !== 1) { out.unknown.push(name); continue; }
    if (p[0].has_model) { out.alreadySet.push(name); continue; }
    await recordOperatingModel(tx, tenantId, { propertyId: p[0].id, model, validFrom: p[0].since ?? new Date().toISOString().slice(0, 10), validTo: until, userName });
    out.applied.push(name);
  }
  return out;
}

/** Setup gaps that block correct postings, raised as problems for a person (never guessed). */
export async function checkPropertySetup(tx: Tx, tenantId: string): Promise<number> {
  const { openException } = await import("./registry.js");
  let opened = 0;
  const rows = (await tx.query(
    `SELECT p.id, p.display_name, m.operating_model,
            (SELECT count(*) FROM ownership o WHERE o.tenant_id=p.tenant_id AND o.property_id=p.id
               AND o.valid_from <= current_date AND (o.valid_to IS NULL OR o.valid_to > current_date))::int AS owners
       FROM property p JOIN management_agreement m ON m.tenant_id=p.tenant_id AND m.property_id=p.id
        AND m.valid_from <= current_date AND (m.valid_to IS NULL OR m.valid_to > current_date)
      WHERE p.tenant_id=$1`, [tenantId])).rows;
  for (const r of rows) {
    const needsOwner = ["CUSTODIAL", "NON_CUSTODIAL_SPLIT", "NON_CUSTODIAL_INVOICE"].includes(r.operating_model);
    if (needsOwner && r.owners === 0) {
      if (await openException(tx, tenantId, {
        kind: "owner_missing", severity: "MEDIUM", propertyId: r.id, subjectType: "property", subjectId: r.id,
        dedupeKey: `property:${r.id}:owner_missing`,
        title: `${r.display_name}: managed for an owner, but no owner is linked in Guesty. Link the owner in Guesty so their statement can be built.`,
      })) opened++;
    }
  }
  // Problems on excluded homes are not Lumina's to fix: close them.
  await tx.query(
    `UPDATE exception e SET status='DISMISSED', resolved_at=now(), resolution='{"reason":"home excluded from Lumina books"}'
      FROM management_agreement m
     WHERE e.tenant_id=$1 AND e.status='OPEN' AND m.tenant_id=e.tenant_id AND m.property_id=e.property_id
       AND m.operating_model='EXCLUDED' AND m.valid_to IS NULL`, [tenantId]);
  return opened;
}
