/**
 * Payment arrangements: a co-owner has agreed in writing that another owner of the same home is paid for both. Without
 * one, a payment to an owner never touches anyone else's balance (audit finding 3).
 */
import type { Tx } from "../db/pool.js";
import { newId } from "../db/ids.js";

const day = /^\d{4}-\d{2}-\d{2}$/;

async function log(tx: Tx, tenantId: string, id: string, action: string, by: string, detail: unknown) {
  await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, detail, by_name) VALUES ($1,'payment_arrangement',$2,$3,$4,$5)`, [tenantId, id, action, JSON.stringify(detail), by]);
}

export async function addArrangement(tx: Tx, tenantId: string, a: { propertyId: string; payeePartyId: string; onBehalfOfPartyId: string; validFrom: string; evidence: string }, by: string): Promise<string> {
  if (!by.trim()) throw new Error("Add your name.");
  if (a.payeePartyId === a.onBehalfOfPartyId) throw new Error("Pick two different owners.");
  if (!day.test(a.validFrom)) throw new Error("Add the date it starts, like 2026-12-01.");
  const evidence = a.evidence.replace(/\s+/g, " ").trim().slice(0, 300);
  if (evidence.length < 3) throw new Error("Say where the co-owner agreed to this, like the signed letter and its date.");
  const both = (await tx.query(
    `SELECT count(DISTINCT owner_party_id)::int AS n FROM ownership WHERE tenant_id=$1 AND property_id=$2 AND owner_party_id = ANY($3) AND (valid_to IS NULL OR valid_to > $4)`,
    [tenantId, a.propertyId, [a.payeePartyId, a.onBehalfOfPartyId], a.validFrom])).rows[0].n;
  if (both !== 2) throw new Error("Both people have to own this home.");
  if ((await tx.query(
    "SELECT 1 FROM payment_arrangement WHERE tenant_id=$1 AND property_id=$2 AND payee_party_id=$3 AND on_behalf_of_party_id=$4 AND (valid_to IS NULL OR valid_to > $5)",
    [tenantId, a.propertyId, a.payeePartyId, a.onBehalfOfPartyId, a.validFrom])).rowCount) throw new Error("This arrangement is already recorded.");
  const id = newId();
  await tx.query(
    `INSERT INTO payment_arrangement (tenant_id, id, property_id, payee_party_id, on_behalf_of_party_id, valid_from, evidence, authorized_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [tenantId, id, a.propertyId, a.payeePartyId, a.onBehalfOfPartyId, a.validFrom, evidence, by]);
  await log(tx, tenantId, id, "recorded", by, { ...a, evidence });
  return id;
}

/** Ends an arrangement: payments on or after `on` no longer use it. Payments before that keep it. */
export async function endArrangement(tx: Tx, tenantId: string, id: string, on: string, by: string) {
  if (!by.trim()) throw new Error("Add your name.");
  if (!day.test(on)) throw new Error("Add the date it ends, like 2026-12-31.");
  const r = await tx.query("UPDATE payment_arrangement SET valid_to=greatest($3::date, valid_from), ended_by=$4 WHERE tenant_id=$1 AND id=$2 AND valid_to IS NULL", [tenantId, id, on, by]);
  if (!r.rowCount) throw new Error("That arrangement wasn't found or has already ended.");
  await log(tx, tenantId, id, "ended", by, { on });
}

export async function listArrangements(tx: Tx, tenantId: string, partyId: string) {
  return (await tx.query(
    `SELECT a.id, a.property_id, a.payee_party_id, a.on_behalf_of_party_id, a.valid_from::text, a.valid_to::text, a.evidence, a.authorized_by, a.ended_by,
            p.display_name AS home, pa.display_name AS payee, ob.display_name AS on_behalf_of
       FROM payment_arrangement a JOIN property p ON p.tenant_id=a.tenant_id AND p.id=a.property_id
       JOIN party pa ON pa.tenant_id=a.tenant_id AND pa.id=a.payee_party_id JOIN party ob ON ob.tenant_id=a.tenant_id AND ob.id=a.on_behalf_of_party_id
      WHERE a.tenant_id=$1 AND (a.payee_party_id=$2 OR a.on_behalf_of_party_id=$2) ORDER BY a.valid_from DESC, a.created_at DESC`, [tenantId, partyId])).rows;
}
