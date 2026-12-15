/**
 * Co-host invoices: at a co-hosted home the booking money goes to the owner, so what the owner owes Lumina is billed.
 * Each invoice is for one owner, one home and one month, and lists:
 *   - owner charges billed to them there (repairs, supplies, work orders; already booked as Dr O1200 by charges.ts)
 *   - Lumina's commission on the month's stays, only where Lumina invoices it (NON_CUSTODIAL_INVOICE). Where the
 *     booking site splits the payout (NON_CUSTODIAL_SPLIT) Lumina is paid its share directly, so it isn't billed.
 * Creating an invoice books that commission (Dr O1200 owner · Cr O4020 home); marking it paid books Dr O1000 · Cr O1200.
 * "Sent" is a record that someone sent it; this sends nothing. Each charge and stay goes on one live invoice only.
 */
import type { Tx } from "../db/pool.js";
import { postDesiredState, postedStreamLines, type LineSpec } from "../ledger/posting.js";
import { allocate } from "../money/money.js";
import { booksStart } from "../expenses/charges.js";
import { stayMoney } from "../reports/owner-money.js";

export const COHOST_RULE = "cohost-invoice@1";
const O = (account: string, amountMinor: bigint, dims: Partial<LineSpec> = {}): LineSpec => ({ book: "OPERATING", account, amountMinor, ...dims });
const day = /^\d{4}-\d{2}-\d{2}$/;

export interface InvoiceLine { kind: "CHARGE" | "COMMISSION"; ref: string; on: string; description: string; amountMinor: string }

const monthStart = (m: string) => { if (!/^\d{4}-\d{2}$/.test(m)) throw new Error("Pick a month."); return `${m}-01`; };
const nextMonth = (d: string) => { const [y, mo] = d.split("-").map(Number); return mo === 12 ? `${y! + 1}-01-01` : `${y}-${String(mo! + 1).padStart(2, "0")}-01`; };

async function invoiced(tx: Tx, tenantId: string): Promise<Set<string>> {
  const rows = (await tx.query(`SELECT party_id, lines FROM cohost_invoice WHERE tenant_id=$1 AND voided_at IS NULL`, [tenantId])).rows;
  const s = new Set<string>();
  for (const r of rows) for (const l of r.lines as InvoiceLine[]) s.add(`${r.party_id}|${l.kind}|${l.ref}`);
  return s;
}

/** What each co-hosted home's owners owe for a month that isn't on an invoice yet. */
export async function uninvoiced(tx: Tx, tenantId: string, month: string) {
  const from = monthStart(month), to = nextMonth(from);
  const homes = (await tx.query(
    `SELECT DISTINCT p.id, p.display_name AS home, m.operating_model AS model FROM property p
       JOIN management_agreement m ON m.tenant_id=p.tenant_id AND m.property_id=p.id
      WHERE p.tenant_id=$1 AND m.operating_model IN ('NON_CUSTODIAL_SPLIT','NON_CUSTODIAL_INVOICE') AND m.valid_from < $3 AND (m.valid_to IS NULL OR m.valid_to > $2)
      ORDER BY p.display_name`, [tenantId, from, to])).rows;
  const done = await invoiced(tx, tenantId);
  const out: Array<{ propertyId: string; home: string; model: string; partyId: string; owner: string; lines: InvoiceLine[]; total: bigint }> = [];
  for (const h of homes) {
    const per = new Map<string, InvoiceLine[]>();
    const add = (party: string, l: InvoiceLine) => { if (!done.has(`${party}|${l.kind}|${l.ref}`)) per.set(party, [...(per.get(party) ?? []), l]); };
    const charges = (await tx.query(
      `SELECT id, charge_on::text AS d, description FROM owner_charge WHERE tenant_id=$1 AND property_id=$2 AND voided_at IS NULL AND charge_on >= $3 AND charge_on < $4 ORDER BY charge_on, created_at`,
      [tenantId, h.id, from, to])).rows;
    for (const c of charges) {
      for (const l of await postedStreamLines(tx, tenantId, `owner-charge:${c.id}`)) {
        if (l.account === "O1200" && l.partyId && l.amountMinor > 0n) add(l.partyId, { kind: "CHARGE", ref: c.id, on: c.d, description: c.description, amountMinor: l.amountMinor.toString() });
      }
    }
    if (h.model === "NON_CUSTODIAL_INVOICE") {
      for (const s of await stayMoney(tx, tenantId, from, to, { propertyId: h.id })) {
        if (s.issue || s.commission <= 0n || s.model !== "NON_CUSTODIAL_INVOICE" || !s.owners.length) continue;
        const parts = allocate(s.commission, s.owners.map((o) => ({ key: o.partyId, weight: BigInt(o.shareBps) })));
        for (const p of parts) if (p.amountMinor > 0n) add(p.key, { kind: "COMMISSION", ref: s.reservationId, on: s.checkOut,
          description: `Commission, stay ${s.checkIn} to ${s.checkOut}${s.code ? ` (${s.code})` : ""}`, amountMinor: p.amountMinor.toString() });
      }
    }
    for (const [partyId, lines] of per) {
      const owner = (await tx.query(`SELECT display_name FROM party WHERE tenant_id=$1 AND id=$2`, [tenantId, partyId])).rows[0]?.display_name ?? "Owner";
      out.push({ propertyId: h.id, home: h.home, model: h.model, partyId, owner: String(owner).replace(/\s+/g, " "), lines, total: lines.reduce((a, l) => a + BigInt(l.amountMinor), 0n) });
    }
  }
  return { homes, open: out };
}

async function postInvoice(tx: Tx, tenantId: string, legalEntityId: string, id: string) {
  const i = (await tx.query(`SELECT *, month::text AS m, settled_on::text AS paid_d, created_at::date::text AS made_d FROM cohost_invoice WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0];
  const start = await booksStart(tx, tenantId, legalEntityId);
  const live = !i.voided_at && !!start;
  const comm = live ? BigInt(i.commission_minor) : 0n;
  const when = (d: string) => (start && d < start ? start : d);
  const base = { legalEntityId, subjectType: "cohost_invoice", subjectId: id, originatingSource: "cohost", actor: { kind: "RULE" as const, id: COHOST_RULE }, postingRule: COHOST_RULE };
  await postDesiredState(tx, tenantId, { ...base, type: "E-6 CoHostCommissionInvoiced", naturalDate: when(i.m), inputs: { invoice: id, voided: !!i.voided_at },
    memo: `Co-host invoice #${i.number}`, streamKey: `cohost-invoice:${id}` },
    comm ? [O("O1200", comm, { partyId: i.party_id }), O("O4020", -comm, { propertyId: i.property_id })] : []);
  const paid = live && i.paid_d ? BigInt(i.total_minor) : 0n;
  await postDesiredState(tx, tenantId, { ...base, type: "E-7 CoHostInvoicePaid", naturalDate: when(i.paid_d ?? i.m), inputs: { invoice: id, paid: i.paid_d },
    memo: `Co-host invoice #${i.number} paid`, streamKey: `cohost-paid:${id}` },
    paid ? [O("O1000", paid), O("O1200", -paid, { partyId: i.party_id })] : []);
}

/** Makes the invoice from what's open now for that owner, home and month. */
export async function createInvoice(tx: Tx, tenantId: string, legalEntityId: string, month: string, propertyId: string, partyId: string, by: string): Promise<{ id: string; number: number }> {
  const { open } = await uninvoiced(tx, tenantId, month);
  const o = open.find((x) => x.propertyId === propertyId && x.partyId === partyId);
  if (!o || o.total <= 0n) throw new Error("Nothing is open to invoice for that owner and month.");
  if (!(await booksStart(tx, tenantId, legalEntityId))) throw new Error("The books haven't started yet. Set Starting balances first.");
  const number = Number((await tx.query(`SELECT coalesce(max(number), 1000) + 1 AS n FROM cohost_invoice WHERE tenant_id=$1`, [tenantId])).rows[0].n);
  const commission = o.lines.filter((l) => l.kind === "COMMISSION").reduce((a, l) => a + BigInt(l.amountMinor), 0n);
  const id = (await tx.query(
    `INSERT INTO cohost_invoice (tenant_id, number, party_id, property_id, month, lines, total_minor, commission_minor, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [tenantId, number, partyId, propertyId, monthStart(month), JSON.stringify(o.lines), o.total.toString(), commission.toString(), by])).rows[0].id;
  await postInvoice(tx, tenantId, legalEntityId, id);
  return { id, number };
}

export async function markInvoiceSent(tx: Tx, tenantId: string, id: string, by: string) {
  await tx.query(`UPDATE cohost_invoice SET sent_by=$3, sent_at=now() WHERE tenant_id=$1 AND id=$2 AND sent_at IS NULL AND voided_at IS NULL`, [tenantId, id, by]);
}

export async function markInvoicePaid(tx: Tx, tenantId: string, legalEntityId: string, id: string, on: string, ref: string | null, by: string) {
  if (!day.test(on) || on > new Date().toISOString().slice(0, 10)) throw new Error("Add the date the owner paid (not in the future).");
  const r = await tx.query(`UPDATE cohost_invoice SET settled_on=$3, settled_ref=$4, settled_by=$5, settled_at=now() WHERE tenant_id=$1 AND id=$2 AND settled_on IS NULL AND voided_at IS NULL RETURNING id`,
    [tenantId, id, on, ref?.slice(0, 80) || null, by]);
  if (!r.rowCount) throw new Error("That invoice is already paid or voided.");
  await postInvoice(tx, tenantId, legalEntityId, id);
}

export async function voidInvoice(tx: Tx, tenantId: string, legalEntityId: string, id: string, by: string) {
  const i = (await tx.query(`SELECT settled_on FROM cohost_invoice WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0];
  if (!i) return;
  if (i.settled_on) throw new Error("This invoice was paid, so it can't be voided.");
  await tx.query(`UPDATE cohost_invoice SET voided_by=$3, voided_at=now() WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL`, [tenantId, id, by]);
  await postInvoice(tx, tenantId, legalEntityId, id);
}

export async function listInvoices(tx: Tx, tenantId: string) {
  return (await tx.query(
    `SELECT i.id, i.number, i.party_id, pa.display_name AS owner, i.property_id, p.display_name AS home, i.month::text AS month, i.lines, i.total_minor, i.commission_minor,
            i.created_by, i.created_at, i.sent_by, i.sent_at, i.settled_on::text AS settled_on, i.settled_ref, i.voided_at,
            CASE WHEN i.voided_at IS NOT NULL THEN 'VOID' WHEN i.settled_on IS NOT NULL THEN 'PAID' WHEN i.sent_at IS NOT NULL THEN 'SENT' ELSE 'DRAFT' END AS stage
       FROM cohost_invoice i JOIN party pa ON pa.tenant_id=i.tenant_id AND pa.id=i.party_id JOIN property p ON p.tenant_id=i.tenant_id AND p.id=i.property_id
      WHERE i.tenant_id=$1 ORDER BY i.number DESC LIMIT 500`, [tenantId])).rows;
}

export async function getInvoice(tx: Tx, tenantId: string, id: string) {
  return (await listInvoices(tx, tenantId)).find((i: any) => i.id === id) ?? null;
}
