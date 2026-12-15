/**
 * Pulls Ramp card purchases onto Expenses. Read-only towards Ramp.
 *  - Only settled (cleared) purchases, from the books start on. Pending ones wait until they settle.
 *  - Each Ramp purchase lands once (keyed by its Ramp id). If the same purchase was already typed in or came from
 *    a card file, that line is linked to Ramp instead of a second line being added.
 *  - The memo and who used the card go in the note; the first receipt is copied over when the line has none.
 *  - Lines arrive for coding like any other purchase: rules fill in the home and category where they can.
 */
import type pg from "pg";
import { withTenant, type Tx } from "../db/pool.js";
import { parseDecimalToMinor } from "../money/money.js";
import { addExpense, attachReceipt, merchantKey, receiptMime } from "../expenses/expenses.js";
import type { RampClient, RampTransaction } from "./client.js";

export const RAMP_ACTOR = "Ramp feed";
const SETTLED = new Set(["CLEARED", "COMPLETION"]);
const MAX_RECEIPTS_PER_RUN = 60;

export interface RampLine { rampId: string; spentOn: string; merchant: string; amountMinor: bigint; note: string | null; receiptIds: string[]; settled: boolean }

/** A day in Lumina's time (Arizona), from Ramp's timestamp. */
function localDay(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: process.env.LUMINA_TZ || "America/Phoenix", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

function amountOf(t: RampTransaction): bigint | null {
  const a: any = t.amount;
  if (a == null) return null;
  // Newer API versions give { amount: <minor units>, currency_code }; older ones a plain dollar number.
  if (typeof a === "object") {
    if ((a.currency_code ?? "USD") !== "USD") return null;
    return BigInt(Math.round(Number(a.amount)));
  }
  if ((t.currency_code ?? "USD") !== "USD") return null;
  return parseDecimalToMinor(Number(a).toFixed(2), "USD").amountMinor;
}

export function toLine(t: RampTransaction): RampLine | null {
  const amountMinor = amountOf(t);
  const when = t.user_transaction_time ?? t.settlement_date;
  const merchant = (t.merchant_name || t.merchant_descriptor || "").replace(/\s+/g, " ").trim();
  if (!t.id || !amountMinor || !when || !merchant) return null;
  const who = [t.card_holder?.first_name, t.card_holder?.last_name].filter(Boolean).join(" ");
  const memo = t.memo?.replace(/\s+/g, " ").trim();
  const note = [memo, who ? `Ramp card: ${who}` : "Ramp card"].filter(Boolean).join(" · ").slice(0, 300);
  const receiptIds = (t.receipts ?? []).map((r: any) => (typeof r === "string" ? r : r?.id)).filter((x): x is string => typeof x === "string");
  return { rampId: t.id, spentOn: localDay(when), merchant: merchant.slice(0, 120), amountMinor, note, receiptIds, settled: SETTLED.has(String(t.state ?? "").toUpperCase()) };
}

/** Finds a purchase someone already added by hand or from a card file that is this Ramp purchase. */
async function findTwin(tx: Tx, tenantId: string, l: RampLine): Promise<{ id: string; note: string | null; receipt_id: string | null } | null> {
  const rows = (await tx.query(
    `SELECT id, merchant, note, receipt_id FROM expense
      WHERE tenant_id=$1 AND voided_at IS NULL AND ramp_id IS NULL AND paid_from='LUMINA_CARD' AND source IN ('MANUAL','CARD_FILE','RECEIPT_LINK')
        AND amount_minor=$2 AND abs(spent_on - $3::date) <= 2
      ORDER BY abs(spent_on - $3::date), created_at`, [tenantId, l.amountMinor.toString(), l.spentOn])).rows;
  const key = merchantKey(l.merchant).split(" ")[0];
  return rows.find((r) => merchantKey(r.merchant).split(" ")[0] === key) ?? (rows.length === 1 ? rows[0] : null);
}

export async function applyRampLines(tx: Tx, tenantId: string, lines: RampLine[], booksStart: string | null,
  fetchReceipt?: (id: string) => Promise<{ name: string; mime: string; bytes: Buffer } | null>) {
  let added = 0, matched = 0, already = 0, pending = 0, before = 0, receipts = 0, receiptTries = 0;
  for (const l of lines) {
    if (booksStart && l.spentOn < booksStart) { before++; continue; }
    if (!l.settled) { pending++; continue; }
    let row = (await tx.query(`SELECT id, receipt_id FROM expense WHERE tenant_id=$1 AND ramp_id=$2`, [tenantId, l.rampId])).rows[0] as { id: string; receipt_id: string | null } | undefined;
    if (row) already++;
    else {
      const twin = await findTwin(tx, tenantId, l);
      if (twin) {
        await tx.query(`UPDATE expense SET ramp_id=$3, ramp_link=$4, note=COALESCE(note,$5) WHERE tenant_id=$1 AND id=$2`,
          [tenantId, twin.id, l.rampId, `https://app.ramp.com/business-overview/transactions/${l.rampId}`, l.note]);
        row = { id: twin.id, receipt_id: twin.receipt_id }; matched++;
      } else {
        const got = await addExpense(tx, tenantId, { spentOn: l.spentOn, merchant: l.merchant, amountMinor: l.amountMinor, paidFrom: "LUMINA_CARD",
          note: l.note, source: "RAMP", sourceRef: l.rampId }, RAMP_ACTOR);
        if (!got) { already++; continue; }
        await tx.query(`UPDATE expense SET ramp_id=$3, ramp_link=$4 WHERE tenant_id=$1 AND id=$2`,
          [tenantId, got.id, l.rampId, `https://app.ramp.com/business-overview/transactions/${l.rampId}`]);
        row = { id: got.id, receipt_id: null }; added++;
      }
    }
    if (fetchReceipt && !row.receipt_id && l.receiptIds.length && receiptTries < MAX_RECEIPTS_PER_RUN) {
      receiptTries++;
      try {
        const f = await fetchReceipt(l.receiptIds[0]!);
        if (f && receiptMime(f.name, f.mime)) { await attachReceipt(tx, tenantId, row.id, f, RAMP_ACTOR); receipts++; }
      } catch { /* a receipt that can't be copied is left for a person to add; the purchase still lands */ }
    }
  }
  return { added, matched, already, pending, before, receipts };
}

/** One full pull: called by the daily job and by the Expenses page button. */
export async function syncRamp(db: pg.Pool, tenantId: string, client: RampClient, now = new Date()) {
  const booksStart = await withTenant(db, tenantId, async (tx) =>
    (await tx.query(`SELECT books_start::text AS s FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1`, [tenantId])).rows[0]?.s ?? null) as string | null;
  const startDay = booksStart;
  // From the books start, or the last 60 days if books haven't started; a day early so time zones can't drop one.
  const from = new Date(`${startDay ?? new Date(now.getTime() - 60 * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 1);
  try {
    const raw = await client.transactionsSince(from.toISOString());
    const lines = raw.map(toLine).filter((x): x is RampLine => !!x);
    // Receipts are downloaded before the database transaction so a slow file never holds it open.
    const files = new Map<string, { name: string; mime: string; bytes: Buffer } | null>();
    const need = await withTenant(db, tenantId, async (tx) => {
      const have = new Map((await tx.query(`SELECT ramp_id, receipt_id FROM expense WHERE tenant_id=$1 AND ramp_id IS NOT NULL`, [tenantId])).rows.map((r) => [r.ramp_id, r.receipt_id]));
      return lines.filter((l) => l.settled && l.receiptIds.length && !(have.has(l.rampId) && have.get(l.rampId)) && (!startDay || l.spentOn >= startDay)).slice(0, MAX_RECEIPTS_PER_RUN);
    });
    for (const l of need) { const rid = l.receiptIds[0]!; try { files.set(rid, await client.receiptFile(rid)); } catch { files.set(rid, null); } }
    const r = await withTenant(db, tenantId, async (tx) => {
      const res = await applyRampLines(tx, tenantId, lines, startDay, async (id) => files.get(id) ?? null);
      await saveStatus(tx, tenantId, now, null, res, raw.length);
      return res;
    });
    return { ...r, seen: raw.length, rampRequests: client.requests };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 300);
    await withTenant(db, tenantId, (tx) => saveStatus(tx, tenantId, now, msg, null, 0)).catch(() => {});
    throw e;
  }
}

async function saveStatus(tx: Tx, tenantId: string, now: Date, error: string | null, r: { added: number; matched: number; receipts: number } | null, seen: number) {
  await tx.query(`INSERT INTO ramp_sync (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING`, [tenantId]);
  if (error) await tx.query(`UPDATE ramp_sync SET last_run_at=$2, last_error=$3 WHERE tenant_id=$1`, [tenantId, now, error]);
  else await tx.query(`UPDATE ramp_sync SET last_run_at=$2, last_ok_at=$2, last_error=NULL, last_added=$3, last_matched=$4, last_receipts=$5, total_seen=$6 WHERE tenant_id=$1`,
    [tenantId, now, r!.added, r!.matched, r!.receipts, seen]);
}

export async function rampStatus(tx: Tx, tenantId: string) {
  const s = (await tx.query(`SELECT * FROM ramp_sync WHERE tenant_id=$1`, [tenantId])).rows[0] ?? null;
  const count = Number((await tx.query(`SELECT count(*) FROM expense WHERE tenant_id=$1 AND ramp_id IS NOT NULL AND voided_at IS NULL`, [tenantId])).rows[0].count);
  return { status: s, linked: count };
}
