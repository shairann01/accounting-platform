/**
 * Cleaner pay runs. Each home has a cleaner and a set rate per turnover (set by a person; never guessed). A run takes
 * every confirmed stay that checked out in its dates at a home with a rate, one line per turnover, plus any extra lines
 * added by hand. Approving it books the cost (Dr O6200 per home · Cr O2000 owed to cleaners); marking it paid books the
 * payment (Dr O2000 · Cr O1000). Homes with no rate are listed, not paid. Nothing here pays a cleaner.
 */
import type { Tx } from "../db/pool.js";
import { postDesiredState, type LineSpec } from "../ledger/posting.js";
import { booksStart } from "../expenses/charges.js";
import { needsTwoPeople } from "./approvals.js";

export const CLEANING_RULE = "cleaning-run@1";
const O = (account: string, amountMinor: bigint, propertyId?: string): LineSpec => ({ book: "OPERATING", account, amountMinor, propertyId: propertyId ?? null });
const day = /^\d{4}-\d{2}-\d{2}$/;
const key = (n: string) => n.toUpperCase().replace(/[^A-Z0-9]+/g, "");

export async function ensureCleaner(tx: Tx, tenantId: string, name: string, by: string): Promise<string> {
  const clean = name.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!clean) throw new Error("Add the cleaner's name.");
  await tx.query(`INSERT INTO cleaner (tenant_id, name, name_key, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, name_key) DO NOTHING`, [tenantId, clean, key(clean), by]);
  return (await tx.query(`SELECT id FROM cleaner WHERE tenant_id=$1 AND name_key=$2`, [tenantId, key(clean)])).rows[0].id;
}

/** Sets who cleans a home and the pay per turnover from a date. A blank cleaner (rate 0) stops paying turnovers there. */
export async function setCleaningRate(tx: Tx, tenantId: string, propertyId: string, cleanerName: string | null, rateMinor: bigint, validFrom: string, by: string) {
  if (!day.test(validFrom)) throw new Error("Add the date the rate starts, like 2026-12-01.");
  const stop = !cleanerName?.trim();
  if (!stop && rateMinor <= 0n) throw new Error("Add what one turnover pays.");
  const cleanerId = stop ? null : await ensureCleaner(tx, tenantId, cleanerName!, by);
  await tx.query(`INSERT INTO cleaning_rate (tenant_id, property_id, cleaner_id, rate_minor, valid_from, set_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [tenantId, propertyId, cleanerId, stop ? "0" : rateMinor.toString(), validFrom, by]);
}

export async function rateOn(tx: Tx, tenantId: string, propertyId: string, on: string): Promise<{ cleanerId: string; cleaner: string; rateMinor: bigint } | null> {
  const r = (await tx.query(
    `SELECT r.cleaner_id, c.name, r.rate_minor FROM cleaning_rate r LEFT JOIN cleaner c ON c.tenant_id=r.tenant_id AND c.id=r.cleaner_id
      WHERE r.tenant_id=$1 AND r.property_id=$2 AND r.valid_from <= $3 ORDER BY r.valid_from DESC, r.set_at DESC LIMIT 1`, [tenantId, propertyId, on])).rows[0];
  return r?.cleaner_id ? { cleanerId: r.cleaner_id, cleaner: r.name, rateMinor: BigInt(r.rate_minor) } : null;
}

/** Every home in the books with its cleaner and rate today. */
export async function cleaningSetup(tx: Tx, tenantId: string, today: string) {
  const homes = (await tx.query(
    `SELECT p.id, p.display_name AS home FROM property p
      WHERE p.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id AND m.operating_model='EXCLUDED'
                                             AND m.valid_from <= $2 AND (m.valid_to IS NULL OR m.valid_to > $2))
      ORDER BY p.display_name`, [tenantId, today])).rows;
  const out = [];
  for (const h of homes) out.push({ ...h, rate: await rateOn(tx, tenantId, h.id, today) });
  return out;
}

/** Turnovers (checkouts) in [from, to) not yet on a live run, with the rate that applies or why there isn't one. */
export async function turnovers(tx: Tx, tenantId: string, from: string, to: string) {
  const rows = (await tx.query(
    `SELECT r.id, r.property_id, p.display_name AS home, r.check_out::text AS check_out, r.confirmation_code
       FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
      WHERE r.tenant_id=$1 AND r.status='confirmed' AND r.check_out >= $2 AND r.check_out < $3
        AND NOT EXISTS (SELECT 1 FROM management_agreement m WHERE m.tenant_id=r.tenant_id AND m.property_id=r.property_id AND m.operating_model='EXCLUDED'
                          AND m.valid_from <= r.check_out AND (m.valid_to IS NULL OR m.valid_to > r.check_out))
        AND NOT EXISTS (SELECT 1 FROM cleaning_line l WHERE l.tenant_id=r.tenant_id AND l.reservation_id=r.id AND l.live)
      ORDER BY r.check_out, p.display_name`, [tenantId, from, to])).rows;
  const out = [];
  for (const r of rows) out.push({ ...r, rate: await rateOn(tx, tenantId, r.property_id, r.check_out) });
  return out;
}

/** Starts a draft run for [from, to). Returns the homes skipped for having no rate, so a person can set one. */
export async function createRun(tx: Tx, tenantId: string, from: string, to: string, by: string): Promise<{ id: string; number: number; lines: number; noRate: string[] }> {
  if (!day.test(from) || !day.test(to) || to <= from) throw new Error("Pick the first and last day the run covers.");
  const t = await turnovers(tx, tenantId, from, to);
  const number = Number((await tx.query(`SELECT coalesce(max(number), 0) + 1 AS n FROM cleaning_run WHERE tenant_id=$1`, [tenantId])).rows[0].n);
  const id = (await tx.query(`INSERT INTO cleaning_run (tenant_id, number, period_from, period_to, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [tenantId, number, from, to, by])).rows[0].id;
  let lines = 0; const noRate = new Set<string>();
  for (const x of t) {
    if (!x.rate) { noRate.add(x.home); continue; }
    await tx.query(`INSERT INTO cleaning_line (tenant_id, run_id, reservation_id, property_id, cleaner_id, cleaned_on, amount_minor) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [tenantId, id, x.id, x.property_id, x.rate.cleanerId, x.check_out, x.rate.rateMinor.toString()]);
    lines++;
  }
  return { id, number, lines, noRate: [...noRate] };
}

async function draftRun(tx: Tx, tenantId: string, runId: string) {
  const r = (await tx.query(`SELECT * FROM cleaning_run WHERE tenant_id=$1 AND id=$2`, [tenantId, runId])).rows[0];
  if (!r) throw new Error("Pay run not found.");
  if (r.voided_at) throw new Error("This pay run was voided.");
  if (r.approved_at || r.first_approved_at) throw new Error("This pay run already has an approval. Void it and start a new one to change it.");
  return r;
}

export async function addRunLine(tx: Tx, tenantId: string, runId: string, l: { propertyId: string; cleanerName: string; on: string; amountMinor: bigint; note?: string | null }, by: string) {
  await draftRun(tx, tenantId, runId);
  if (!day.test(l.on)) throw new Error("Add the date of the clean.");
  if (l.amountMinor <= 0n) throw new Error("Add the amount.");
  const cleanerId = await ensureCleaner(tx, tenantId, l.cleanerName, by);
  await tx.query(`INSERT INTO cleaning_line (tenant_id, run_id, property_id, cleaner_id, cleaned_on, amount_minor, note) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, runId, l.propertyId, cleanerId, l.on, l.amountMinor.toString(), l.note?.slice(0, 200) || null]);
}

export async function removeRunLine(tx: Tx, tenantId: string, runId: string, lineId: string) {
  await draftRun(tx, tenantId, runId);
  await tx.query(`DELETE FROM cleaning_line WHERE tenant_id=$1 AND run_id=$2 AND id=$3`, [tenantId, runId, lineId]);
}

export async function runDetail(tx: Tx, tenantId: string, runId: string) {
  const run = (await tx.query(`SELECT *, period_from::text AS from_d, period_to::text AS to_d, settled_on::text AS settled_d FROM cleaning_run WHERE tenant_id=$1 AND id=$2`, [tenantId, runId])).rows[0];
  if (!run) return null;
  const lines = (await tx.query(
    `SELECT l.id, l.reservation_id, l.property_id, p.display_name AS home, c.name AS cleaner, l.cleaned_on::text AS cleaned_on, l.amount_minor, l.note, r.confirmation_code
       FROM cleaning_line l JOIN property p ON p.tenant_id=l.tenant_id AND p.id=l.property_id JOIN cleaner c ON c.tenant_id=l.tenant_id AND c.id=l.cleaner_id
       LEFT JOIN reservation r ON r.tenant_id=l.tenant_id AND r.id=l.reservation_id
      WHERE l.tenant_id=$1 AND l.run_id=$2 ORDER BY c.name, l.cleaned_on, p.display_name`, [tenantId, runId])).rows;
  const total = lines.reduce((a: bigint, l: any) => a + BigInt(l.amount_minor), 0n);
  const byCleaner = new Map<string, { cleaner: string; count: number; total: bigint }>();
  for (const l of lines) { const c = byCleaner.get(l.cleaner) ?? { cleaner: l.cleaner, count: 0, total: 0n }; c.count++; c.total += BigInt(l.amount_minor); byCleaner.set(l.cleaner, c); }
  const stage = run.voided_at ? "VOID" : run.settled_on ? "PAID" : run.approved_at ? "TO_PAY" : run.first_approved_at ? "NEEDS_2ND" : "DRAFT";
  return { run, lines, total, cleaners: [...byCleaner.values()], stage };
}

export async function listRuns(tx: Tx, tenantId: string) {
  const runs = (await tx.query(`SELECT id FROM cleaning_run WHERE tenant_id=$1 ORDER BY number DESC LIMIT 100`, [tenantId])).rows;
  const out = [];
  for (const r of runs) out.push((await runDetail(tx, tenantId, r.id))!);
  return out;
}

async function postRun(tx: Tx, tenantId: string, legalEntityId: string, runId: string) {
  const d = (await runDetail(tx, tenantId, runId))!;
  const start = await booksStart(tx, tenantId, legalEntityId);
  const live = !d.run.voided_at && !!d.run.approved_at && !!start;
  const counted = live ? d.lines.filter((l: any) => l.cleaned_on >= start!) : [];
  const cost: LineSpec[] = [];
  let total = 0n;
  for (const l of counted) { const a = BigInt(l.amount_minor); total += a; cost.push(O("O6200", a, l.property_id)); }
  if (total) cost.push(O("O2000", -total));
  const last = counted.reduce((m: string, l: any) => (l.cleaned_on > m ? l.cleaned_on : m), start ?? d.run.to_d);
  const base = { legalEntityId, subjectType: "cleaning_run", subjectId: runId, originatingSource: "cleaning", actor: { kind: "RULE" as const, id: CLEANING_RULE }, postingRule: CLEANING_RULE };
  await postDesiredState(tx, tenantId, { ...base, type: "E-4 CleanerPayBooked", naturalDate: last, inputs: { run: runId, voided: !!d.run.voided_at },
    memo: `Cleaner pay run #${d.run.number}`, streamKey: `cleaning:${runId}` }, cost);
  const paid = live && d.run.settled_d && total ? [O("O2000", total), O("O1000", -total)] : [];
  await postDesiredState(tx, tenantId, { ...base, type: "E-5 CleanerPayPaid", naturalDate: d.run.settled_d ?? last, inputs: { run: runId, paid: d.run.settled_d },
    memo: `Cleaner pay run #${d.run.number} paid`, streamKey: `cleaning-paid:${runId}` }, paid);
}

/** One approval, or the second of two when the run is over the two-person amount. */
export async function approveRun(tx: Tx, tenantId: string, legalEntityId: string, runId: string, by: string): Promise<{ waiting: boolean }> {
  const d = await runDetail(tx, tenantId, runId);
  if (!d) throw new Error("Pay run not found.");
  if (d.stage === "VOID") throw new Error("This pay run was voided.");
  if (d.stage === "TO_PAY" || d.stage === "PAID") return { waiting: false };
  if (!d.lines.length) throw new Error("This pay run has no lines.");
  if (d.stage === "NEEDS_2ND") {
    if (d.run.first_approved_by === by) throw new Error("A different person has to give the second approval.");
  } else if (await needsTwoPeople(tx, tenantId, d.total)) {
    await tx.query(`UPDATE cleaning_run SET first_approved_by=$3, first_approved_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, runId, by]);
    return { waiting: true };
  }
  await tx.query(`UPDATE cleaning_run SET approved_by=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, runId, by]);
  await postRun(tx, tenantId, legalEntityId, runId);
  return { waiting: false };
}

export async function markRunPaid(tx: Tx, tenantId: string, legalEntityId: string, runId: string, on: string, ref: string | null, by: string) {
  const d = await runDetail(tx, tenantId, runId);
  if (!d || d.stage !== "TO_PAY") throw new Error("Only an approved, unpaid pay run can be marked paid.");
  if (!day.test(on) || on > new Date().toISOString().slice(0, 10)) throw new Error("Add the date it was paid (not in the future).");
  await tx.query(`UPDATE cleaning_run SET settled_on=$3, settled_ref=$4, settled_by=$5, settled_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, runId, on, ref?.slice(0, 80) || null, by]);
  await postRun(tx, tenantId, legalEntityId, runId);
}

/** Voids a run that hasn't been paid; its turnovers can go on a new run. */
export async function voidRun(tx: Tx, tenantId: string, legalEntityId: string, runId: string, by: string) {
  const d = await runDetail(tx, tenantId, runId);
  if (!d || d.stage === "VOID") return;
  if (d.stage === "PAID") throw new Error("This pay run was already marked paid, so it can't be voided.");
  await tx.query(`UPDATE cleaning_run SET voided_by=$3, voided_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, runId, by]);
  await tx.query(`UPDATE cleaning_line SET live=false WHERE tenant_id=$1 AND run_id=$2`, [tenantId, runId]);
  await postRun(tx, tenantId, legalEntityId, runId);
}
