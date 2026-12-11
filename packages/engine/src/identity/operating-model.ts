import type { Tx } from "../db/pool.js";
import { newId } from "../db/ids.js";
import { recordAudit } from "../ledger/setup.js";
import { setOperatingModel, type OperatingModel } from "./registry.js";

export const OPERATING_MODELS: OperatingModel[] = ["CUSTODIAL", "NON_CUSTODIAL_SPLIT", "NON_CUSTODIAL_INVOICE", "ARBITRAGE"];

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
  a: { propertyId: string; model: OperatingModel; validFrom: string; userName: string },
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
  await setOperatingModel(tx, tenantId, { propertyId: a.propertyId, legalEntityId: entity.id, model: a.model, validFrom: a.validFrom, confirmedBy: actorId });
  await tx.query(
    `UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution=$3
      WHERE tenant_id=$1 AND property_id=$2 AND kind='operating_model_missing' AND status='OPEN'`,
    [tenantId, a.propertyId, JSON.stringify({ by: a.userName, model: a.model, validFrom: a.validFrom })]);
  await recordAudit(tx, tenantId, { actorKind: "USER", actorId: a.userName, action: "property.set_operating_model",
    objectType: "property", objectId: a.propertyId, detail: { model: a.model, validFrom: a.validFrom } });
}
