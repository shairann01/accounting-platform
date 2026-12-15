/**
 * Supplies inventory: what's in stock where (each home, plus storage spots), what was used, and what runs low.
 * Stock is expensed when it's bought (an ordinary purchase on Expenses). Using stock at a home can bill the owner
 * (quantity × unit cost, plus the home's markup) through the normal owner charge, which recovers that cost. Stock
 * can never go below zero. Every change is a stock_move row, never edited.
 */
import type { Tx } from "../db/pool.js";
import { chargeDate, insertCharge, markupFor, whyNotBillable } from "../expenses/charges.js";

const key = (n: string) => n.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
const day = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);

export async function addItem(tx: Tx, tenantId: string, i: { name: string; unit?: string | null; unitCostMinor: bigint; reorderAt: number }, by: string): Promise<string> {
  const name = i.name.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) throw new Error("Add the item's name.");
  if (i.unitCostMinor < 0n) throw new Error("The cost can't be negative.");
  if (!Number.isInteger(i.reorderAt) || i.reorderAt < 0) throw new Error("The reorder level is a whole number.");
  const r = await tx.query(`INSERT INTO inventory_item (tenant_id, name, name_key, unit, unit_cost_minor, reorder_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
                            ON CONFLICT (tenant_id, name_key) DO NOTHING RETURNING id`,
    [tenantId, name, key(name), (i.unit?.trim() || "each").slice(0, 20), i.unitCostMinor.toString(), i.reorderAt, by]);
  if (!r.rowCount) throw new Error(`"${name}" is already on the list.`);
  return r.rows[0].id;
}

export async function updateItem(tx: Tx, tenantId: string, id: string, i: { unitCostMinor: bigint; reorderAt: number; retired?: boolean }) {
  if (i.unitCostMinor < 0n || !Number.isInteger(i.reorderAt) || i.reorderAt < 0) throw new Error("Check the cost and reorder level.");
  await tx.query(`UPDATE inventory_item SET unit_cost_minor=$3, reorder_at=$4, retired_at=CASE WHEN $5 THEN coalesce(retired_at, now()) ELSE NULL END WHERE tenant_id=$1 AND id=$2`,
    [tenantId, id, i.unitCostMinor.toString(), i.reorderAt, !!i.retired]);
}

/** The stock place for a home (made on first use), or a named storage spot. */
export async function locationFor(tx: Tx, tenantId: string, spec: { propertyId?: string | null; name?: string | null }, by: string): Promise<string> {
  if (spec.propertyId) {
    const got = (await tx.query(`SELECT id FROM stock_location WHERE tenant_id=$1 AND property_id=$2`, [tenantId, spec.propertyId])).rows[0];
    if (got) return got.id;
    const home = (await tx.query(`SELECT display_name FROM property WHERE tenant_id=$1 AND id=$2`, [tenantId, spec.propertyId])).rows[0];
    if (!home) throw new Error("Home not found.");
    return (await tx.query(`INSERT INTO stock_location (tenant_id, name, property_id, created_by) VALUES ($1,$2,$3,$4) RETURNING id`, [tenantId, String(home.display_name).slice(0, 80), spec.propertyId, by])).rows[0].id;
  }
  const name = spec.name?.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) throw new Error("Pick a home or name the storage spot.");
  const got = (await tx.query(`SELECT id FROM stock_location WHERE tenant_id=$1 AND property_id IS NULL AND lower(name)=lower($2)`, [tenantId, name])).rows[0];
  if (got) return got.id;
  return (await tx.query(`INSERT INTO stock_location (tenant_id, name, created_by) VALUES ($1,$2,$3) RETURNING id`, [tenantId, name, by])).rows[0].id;
}

async function onHand(tx: Tx, tenantId: string, itemId: string, locationId: string): Promise<number> {
  return Number((await tx.query(`SELECT coalesce(sum(qty),0)::int AS q FROM stock_move WHERE tenant_id=$1 AND item_id=$2 AND location_id=$3`, [tenantId, itemId, locationId])).rows[0].q);
}
async function item(tx: Tx, tenantId: string, id: string) {
  const r = (await tx.query(`SELECT * FROM inventory_item WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0];
  if (!r) throw new Error("Item not found.");
  return r;
}
const checkQty = (q: number) => { if (!Number.isInteger(q) || q <= 0) throw new Error("The quantity is a whole number above 0."); };

/** Stock arriving at a place, optionally tied to the purchase it came from. A cost updates the item's unit cost. */
export async function receive(tx: Tx, tenantId: string, r: { itemId: string; locationId: string; qty: number; unitCostMinor?: bigint | null; expenseId?: string | null; on?: string | null; note?: string | null }, by: string) {
  checkQty(r.qty);
  const it = await item(tx, tenantId, r.itemId);
  const cost = r.unitCostMinor != null && r.unitCostMinor > 0n ? r.unitCostMinor : BigInt(it.unit_cost_minor);
  if (r.unitCostMinor != null && r.unitCostMinor > 0n) await tx.query(`UPDATE inventory_item SET unit_cost_minor=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, r.itemId, cost.toString()]);
  await tx.query(`INSERT INTO stock_move (tenant_id, item_id, location_id, qty, kind, unit_cost_minor, moved_on, expense_id, note, created_by) VALUES ($1,$2,$3,$4,'RECEIVE',$5,$6,$7,$8,$9)`,
    [tenantId, r.itemId, r.locationId, r.qty, cost.toString(), r.on && day.test(r.on) ? r.on : today(), r.expenseId ?? null, r.note?.slice(0, 200) || null, by]);
}

/**
 * Stock used at a home. With billOwner, the owner is charged quantity × unit cost plus the home's markup (an
 * ordinary owner charge, on their statement). Returns the charge id when one was made.
 */
export async function use(tx: Tx, tenantId: string, legalEntityId: string, u: { itemId: string; propertyId: string; qty: number; billOwner: boolean; on?: string | null; note?: string | null }, by: string): Promise<string | null> {
  checkQty(u.qty);
  const it = await item(tx, tenantId, u.itemId);
  const loc = await locationFor(tx, tenantId, { propertyId: u.propertyId }, by);
  const have = await onHand(tx, tenantId, u.itemId, loc);
  if (u.qty > have) throw new Error(`Only ${have} ${it.unit} of ${it.name} at that home. Move some there first, or fix the count.`);
  const cost = BigInt(it.unit_cost_minor);
  if (u.billOwner) {
    if (!cost) throw new Error(`Set a unit cost for ${it.name} before billing it to an owner.`);
    const why = await whyNotBillable(tx, tenantId, u.propertyId, today());
    if (why) throw new Error(why);
  }
  const on = u.on && day.test(u.on) ? u.on : today();
  const m = (await tx.query(`INSERT INTO stock_move (tenant_id, item_id, location_id, qty, kind, unit_cost_minor, moved_on, bill_owner, note, created_by) VALUES ($1,$2,$3,$4,'USE',$5,$6,$7,$8,$9) RETURNING id`,
    [tenantId, u.itemId, loc, -u.qty, cost.toString(), on, u.billOwner, u.note?.slice(0, 200) || null, by])).rows[0].id;
  if (!u.billOwner) return null;
  const d = await chargeDate(tx, tenantId, legalEntityId, on);
  return insertCharge(tx, tenantId, legalEntityId, {
    propertyId: u.propertyId, on: d, description: `${it.name} × ${u.qty} from stock${u.note ? ` · ${u.note}` : ""}`.slice(0, 200),
    cost: cost * BigInt(u.qty), markupBps: await markupFor(tx, tenantId, u.propertyId, d), labor: 0n, sourceType: "INVENTORY", sourceId: m, sourceLine: null,
  }, by);
}

export async function move(tx: Tx, tenantId: string, m: { itemId: string; fromId: string; toId: string; qty: number; note?: string | null }, by: string) {
  checkQty(m.qty);
  if (m.fromId === m.toId) throw new Error("Pick two different places.");
  const it = await item(tx, tenantId, m.itemId);
  const have = await onHand(tx, tenantId, m.itemId, m.fromId);
  if (m.qty > have) throw new Error(`Only ${have} ${it.unit} there to move.`);
  const out = (await tx.query(`INSERT INTO stock_move (tenant_id, item_id, location_id, qty, kind, unit_cost_minor, moved_on, note, created_by) VALUES ($1,$2,$3,$4,'MOVE',$5,$6,$7,$8) RETURNING id`,
    [tenantId, m.itemId, m.fromId, -m.qty, it.unit_cost_minor, today(), m.note?.slice(0, 200) || null, by])).rows[0].id;
  await tx.query(`INSERT INTO stock_move (tenant_id, item_id, location_id, qty, kind, unit_cost_minor, moved_on, pair_id, note, created_by) VALUES ($1,$2,$3,$4,'MOVE',$5,$6,$7,$8,$9)`,
    [tenantId, m.itemId, m.toId, m.qty, it.unit_cost_minor, today(), out, m.note?.slice(0, 200) || null, by]);
}

/** Sets what a person actually counted; the difference is recorded as a correction. */
export async function count(tx: Tx, tenantId: string, c: { itemId: string; locationId: string; counted: number; note?: string | null }, by: string): Promise<number> {
  if (!Number.isInteger(c.counted) || c.counted < 0) throw new Error("The count is a whole number, 0 or more.");
  const it = await item(tx, tenantId, c.itemId);
  const diff = c.counted - (await onHand(tx, tenantId, c.itemId, c.locationId));
  if (diff) await tx.query(`INSERT INTO stock_move (tenant_id, item_id, location_id, qty, kind, unit_cost_minor, moved_on, note, created_by) VALUES ($1,$2,$3,$4,'COUNT',$5,$6,$7,$8)`,
    [tenantId, c.itemId, c.locationId, diff, it.unit_cost_minor, today(), c.note?.slice(0, 200) || "Count", by]);
  return diff;
}

/** Every item with stock by place, total, value at unit cost, and whether it's at or below its reorder level. */
export async function stock(tx: Tx, tenantId: string) {
  const items = (await tx.query(`SELECT id, name, unit, unit_cost_minor, reorder_at, retired_at FROM inventory_item WHERE tenant_id=$1 ORDER BY retired_at IS NOT NULL, name`, [tenantId])).rows;
  const levels = (await tx.query(
    `SELECT m.item_id, m.location_id, l.name AS place, l.property_id, sum(m.qty)::int AS qty FROM stock_move m JOIN stock_location l ON l.tenant_id=m.tenant_id AND l.id=m.location_id
      WHERE m.tenant_id=$1 GROUP BY 1,2,3,4 HAVING sum(m.qty) <> 0 ORDER BY l.name`, [tenantId])).rows;
  const used30 = (await tx.query(`SELECT item_id, -sum(qty)::int AS q FROM stock_move WHERE tenant_id=$1 AND kind='USE' AND moved_on >= current_date - 30 GROUP BY 1`, [tenantId])).rows;
  return items.map((i: any) => {
    const at = levels.filter((l: any) => l.item_id === i.id);
    const total = at.reduce((a: number, l: any) => a + l.qty, 0);
    return { ...i, places: at, total, value: BigInt(i.unit_cost_minor) * BigInt(total), low: !i.retired_at && i.reorder_at > 0 && total <= i.reorder_at,
      used30: Number(used30.find((u: any) => u.item_id === i.id)?.q ?? 0) };
  });
}

export async function locations(tx: Tx, tenantId: string) {
  return (await tx.query(`SELECT id, name, property_id FROM stock_location WHERE tenant_id=$1 ORDER BY property_id IS NOT NULL, name`, [tenantId])).rows;
}

export async function recentMoves(tx: Tx, tenantId: string, limit = 50) {
  return (await tx.query(
    `SELECT m.id, m.kind, m.qty, m.moved_on::text AS moved_on, m.bill_owner, m.note, m.created_by, i.name AS item, i.unit, l.name AS place, m.unit_cost_minor,
            (SELECT c.id FROM owner_charge c WHERE c.tenant_id=m.tenant_id AND c.source_type='INVENTORY' AND c.source_id=m.id AND c.voided_at IS NULL) AS charge_id
       FROM stock_move m JOIN inventory_item i ON i.tenant_id=m.tenant_id AND i.id=m.item_id JOIN stock_location l ON l.tenant_id=m.tenant_id AND l.id=m.location_id
      WHERE m.tenant_id=$1 ORDER BY m.created_at DESC LIMIT $2`, [tenantId, limit])).rows;
}
