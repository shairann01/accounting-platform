/**
 * Two-person approval: anything over a set amount needs a second, different person before it is booked. Applies to
 * purchases, vendor bills and cleaner pay runs. With no amount set, one approval is enough. Records decisions only.
 */
import type { Tx } from "../db/pool.js";

export async function twoPeopleOver(tx: Tx, tenantId: string): Promise<bigint | null> {
  const r = (await tx.query(`SELECT two_people_over_minor FROM approval_setting WHERE tenant_id=$1 ORDER BY set_at DESC LIMIT 1`, [tenantId])).rows[0];
  return r?.two_people_over_minor != null ? BigInt(r.two_people_over_minor) : null;
}

export async function setTwoPeopleOver(tx: Tx, tenantId: string, overMinor: bigint | null, by: string) {
  if (overMinor != null && overMinor <= 0n) throw new Error("The amount has to be more than $0, or leave it empty for one approver.");
  await tx.query(`INSERT INTO approval_setting (tenant_id, two_people_over_minor, set_by) VALUES ($1,$2,$3)`, [tenantId, overMinor?.toString() ?? null, by]);
}

export async function needsTwoPeople(tx: Tx, tenantId: string, amountMinor: bigint): Promise<boolean> {
  const over = await twoPeopleOver(tx, tenantId);
  const a = amountMinor < 0n ? -amountMinor : amountMinor;
  return over != null && a > over;
}
