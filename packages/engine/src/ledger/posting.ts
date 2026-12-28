/**
 * The only way anything gets into the journal.
 * - One journal entry per business event; idempotent on the event's idempotency key.
 * - Validates balance per book and currency before touching the database (the DB checks again at commit).
 * - Closed-period roll-forward with `prior_period_adjustment` (ACCOUNTING_ENGINE.md §8).
 * - Desired-state "diff posting" for objects that change (ACCOUNTING_ENGINE.md §2, option A).
 */
import type { Tx } from "../db/pool.js";
import { newId, sha256, canonicalJson } from "../db/ids.js";
import type { BookKind } from "./chart.js";

export interface LineSpec {
  book: BookKind;
  account: string; // account code, e.g. "T2100"
  amountMinor: bigint; // debit +, credit −
  currency?: string; // defaults to USD
  partyId?: string | null;
  propertyId?: string | null;
  ownershipId?: string | null;
  reservationId?: string | null;
  component?: string | null;
}

export type ActorKind = "RULE" | "USER" | "SYSTEM";

export interface EventSpec {
  legalEntityId: string;
  type: string; // matrix code + name, e.g. "A-5 StayRecognized"
  naturalDate: string; // YYYY-MM-DD the event belongs to
  occurredAt?: Date;
  subjectType: string;
  subjectId: string;
  idempotencyKey: string;
  inputs: unknown; // everything the rule used; hashed and stored
  explanation?: unknown; // explanation tree (fees, allocations)
  originatingSource: string;
  actor: { kind: ActorKind; id: string };
  postingRule: string; // "rule-id@version" or "MANUAL"
  entryKind?: "STANDARD" | "ADJUSTMENT" | "REVERSAL" | "OPENING";
  memo?: string;
  streamKey?: string;
  reversesEntryId?: string;
}

export type PostResult =
  | { status: "posted"; eventId: string; entryId: string; postingDate: string; priorPeriodAdjustment: boolean }
  | { status: "duplicate"; eventId: string }
  | { status: "no_change" };

export class LedgerError extends Error {}
export class IdempotencyConflict extends LedgerError {}

const DIM_KEYS = ["partyId", "propertyId", "ownershipId", "reservationId", "component"] as const;

export function lineKey(l: LineSpec): string {
  return [l.book, l.account, l.currency ?? "USD", ...DIM_KEYS.map((k) => l[k] ?? "")].join("|");
}

/** Pure validation, usable by posting rules and tests. */
export function assertBalanced(lines: LineSpec[]): void {
  if (lines.length === 0) throw new LedgerError("An entry needs at least one line");
  const sums = new Map<string, bigint>();
  for (const l of lines) {
    if (typeof l.amountMinor !== "bigint") throw new LedgerError("amountMinor must be bigint");
    if (l.amountMinor === 0n) throw new LedgerError(`Zero-amount line on ${l.account}`);
    const k = `${l.book}|${l.currency ?? "USD"}`;
    sums.set(k, (sums.get(k) ?? 0n) + l.amountMinor);
  }
  for (const [k, s] of sums) {
    if (s !== 0n) throw new LedgerError(`Unbalanced by ${s} in ${k}`);
  }
}

/** Sum lines by account × dimensions and drop zeros. */
export function netLines(lines: LineSpec[]): LineSpec[] {
  const m = new Map<string, LineSpec>();
  for (const l of lines) {
    const k = lineKey(l);
    const prev = m.get(k);
    m.set(k, prev ? { ...prev, amountMinor: prev.amountMinor + l.amountMinor } : { ...l, currency: l.currency ?? "USD" });
  }
  return [...m.values()].filter((l) => l.amountMinor !== 0n).sort((a, b) => lineKey(a).localeCompare(lineKey(b)));
}

interface BookInfo { id: string; accounts: Map<string, string> }

async function loadBooks(tx: Tx, tenantId: string, legalEntityId: string): Promise<Map<BookKind, BookInfo>> {
  const r = await tx.query(
    `SELECT b.kind, b.id AS book_id, a.code, a.id AS account_id
       FROM book b JOIN account a ON a.tenant_id = b.tenant_id AND a.book_id = b.id
      WHERE b.tenant_id = $1 AND b.legal_entity_id = $2`,
    [tenantId, legalEntityId],
  );
  const books = new Map<BookKind, BookInfo>();
  for (const row of r.rows) {
    let b = books.get(row.kind);
    if (!b) books.set(row.kind, (b = { id: row.book_id, accounts: new Map() }));
    b.accounts.set(row.code, row.account_id);
  }
  return books;
}

/**
 * Finds the posting date: the natural date if its period is OPEN in every book the entry touches,
 * otherwise the first day of the earliest later period that is OPEN in all of them.
 */
async function resolvePostingDate(
  tx: Tx, tenantId: string, bookIds: string[], naturalDate: string, allowSoftClosed: boolean,
): Promise<{ postingDate: string; rolled: boolean }> {
  const ok = allowSoftClosed ? ["OPEN", "SOFT_CLOSED"] : ["OPEN"];
  const r = await tx.query(
    `SELECT book_id, starts_on::text, ends_on::text, state FROM period
      WHERE tenant_id = $1 AND book_id = ANY($2) AND ends_on >= $3 ORDER BY starts_on`,
    [tenantId, bookIds, naturalDate],
  );
  // Candidate dates: the natural date, then each later period start.
  const candidates = [naturalDate, ...new Set(r.rows.filter((p) => p.starts_on > naturalDate).map((p) => p.starts_on))];
  for (const d of candidates) {
    const allOpen = bookIds.every((b) =>
      r.rows.some((p) => p.book_id === b && p.starts_on <= d && p.ends_on >= d && ok.includes(p.state)),
    );
    if (allOpen) return { postingDate: d, rolled: d !== naturalDate };
  }
  throw new LedgerError(`No open period on or after ${naturalDate} for the books involved`);
}

export async function postEvent(
  tx: Tx,
  tenantId: string,
  ev: EventSpec,
  lines: LineSpec[],
  opts: { allowSoftClosed?: boolean } = {},
): Promise<PostResult> {
  assertBalanced(lines);
  const inputsHash = sha256({ type: ev.type, inputs: ev.inputs, rule: ev.postingRule, lines: netLines(lines) });

  const existing = await tx.query(
    "SELECT id, inputs_hash FROM business_event WHERE tenant_id = $1 AND idempotency_key = $2",
    [tenantId, ev.idempotencyKey],
  );
  if (existing.rows[0]) {
    if (!Buffer.from(existing.rows[0].inputs_hash).equals(inputsHash)) {
      throw new IdempotencyConflict(
        `Event ${ev.idempotencyKey} was already posted with different inputs; post an adjustment instead`,
      );
    }
    return { status: "duplicate", eventId: existing.rows[0].id };
  }

  const start = (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 AND id=$2",
    [tenantId, ev.legalEntityId])).rows[0]?.d as string | null | undefined;
  if (start && ev.naturalDate < start) {
    throw new LedgerError(`The books start on ${start}; ${ev.naturalDate} is before that, so it is kept as evidence and not posted`);
  }

  const books = await loadBooks(tx, tenantId, ev.legalEntityId);
  const resolved = lines.map((l) => {
    const b = books.get(l.book);
    if (!b) throw new LedgerError(`Entity has no ${l.book} book`);
    const accountId = b.accounts.get(l.account);
    if (!accountId) throw new LedgerError(`Unknown account ${l.account} in ${l.book} book`);
    return { l, bookId: b.id, accountId };
  });
  const bookIds = [...new Set(resolved.map((r) => r.bookId))];
  const { postingDate, rolled } = await resolvePostingDate(tx, tenantId, bookIds, ev.naturalDate, !!opts.allowSoftClosed);

  const eventId = newId();
  await tx.query(
    `INSERT INTO business_event (tenant_id, id, type, occurred_at, subject_type, subject_id, idempotency_key,
       inputs_hash, inputs, explanation, originating_source, actor_kind, actor_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [tenantId, eventId, ev.type, ev.occurredAt ?? new Date(`${ev.naturalDate}T00:00:00Z`), ev.subjectType,
      ev.subjectId, ev.idempotencyKey, inputsHash, canonicalJson(ev.inputs ?? null),
      ev.explanation === undefined ? null : canonicalJson(ev.explanation), ev.originatingSource,
      ev.actor.kind, ev.actor.id],
  );
  const entryId = newId();
  await tx.query(
    `INSERT INTO journal_entry (tenant_id, id, business_event_id, posting_date, natural_date, posting_rule, kind,
       stream_key, reverses_entry_id, prior_period_adjustment, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [tenantId, entryId, eventId, postingDate, ev.naturalDate, ev.postingRule, ev.entryKind ?? "STANDARD",
      ev.streamKey ?? null, ev.reversesEntryId ?? null, rolled, ev.memo ?? null],
  );
  let n = 0;
  for (const { l, bookId, accountId } of resolved) {
    await tx.query(
      `INSERT INTO journal_line (tenant_id, id, entry_id, line_no, book_id, account_id, amount_minor, currency,
         party_id, property_id, ownership_id, reservation_id, component)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [tenantId, newId(), entryId, ++n, bookId, accountId, l.amountMinor.toString(), l.currency ?? "USD",
        l.partyId ?? null, l.propertyId ?? null, l.ownershipId ?? null, l.reservationId ?? null, l.component ?? null],
    );
  }
  return { status: "posted", eventId, entryId, postingDate, priorPeriodAdjustment: rolled };
}

/** Net of everything already posted to a desired-state stream, by account × dimensions. */
export async function postedStreamLines(tx: Tx, tenantId: string, streamKey: string): Promise<LineSpec[]> {
  const r = await tx.query(
    `SELECT b.kind AS book, a.code AS account, l.currency, l.party_id, l.property_id, l.ownership_id,
            l.reservation_id, l.component, SUM(l.amount_minor) AS amount
       FROM journal_line l
       JOIN journal_entry e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
       JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
       JOIN book b ON b.tenant_id = l.tenant_id AND b.id = l.book_id
      WHERE l.tenant_id = $1 AND e.stream_key = $2
      GROUP BY 1,2,3,4,5,6,7,8`,
    [tenantId, streamKey],
  );
  return netLines(
    r.rows.map((x) => ({
      book: x.book, account: x.account, currency: x.currency.trim(), amountMinor: BigInt(x.amount),
      partyId: x.party_id, propertyId: x.property_id, ownershipId: x.ownership_id,
      reservationId: x.reservation_id, component: x.component,
    })),
  );
}

/**
 * Diff posting: post (desired − already posted) for a stream as one entry.
 * Re-running with the same desired state posts nothing (idempotent by construction).
 */
export async function postDesiredState(
  tx: Tx,
  tenantId: string,
  ev: Omit<EventSpec, "idempotencyKey" | "streamKey" | "entryKind"> & { streamKey: string; firstEntryKind?: "STANDARD" | "OPENING" },
  desired: LineSpec[],
  opts: { allowSoftClosed?: boolean } = {},
): Promise<PostResult> {
  const desiredNet = netLines(desired);
  if (desiredNet.length) assertBalanced(desiredNet);
  // One writer per stream at a time. A writer that waited here works from an older snapshot; its key then collides and
  // withTenant runs it again on the new state.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`stream:${tenantId}:${ev.streamKey}`]);
  const posted = await postedStreamLines(tx, tenantId, ev.streamKey);
  const delta = netLines([...desiredNet, ...posted.map((l) => ({ ...l, amountMinor: -l.amountMinor }))]);
  if (delta.length === 0) return { status: "no_change" };
  // The entry's place in the stream is part of its key: going A → B → A → B is four different corrections, even though the
  // second A → B looks exactly like the first.
  const seq = Number((await tx.query("SELECT count(*) AS n FROM journal_entry WHERE tenant_id=$1 AND stream_key=$2", [tenantId, ev.streamKey])).rows[0].n) + 1;
  const target = sha256(desiredNet).toString("hex").slice(0, 24);
  return postEvent(
    tx,
    tenantId,
    {
      ...ev,
      idempotencyKey: `${ev.streamKey}#${target}#${posted.length ? sha256(posted).toString("hex").slice(0, 12) : "0"}#${seq}`,
      entryKind: posted.length ? "ADJUSTMENT" : ev.firstEntryKind ?? "STANDARD",
    },
    delta,
    opts,
  );
}

/** Reverses a posted entry with an equal and opposite entry that references it (never edits it). */
export async function reverseEntry(
  tx: Tx,
  tenantId: string,
  args: { entryId: string; naturalDate: string; reason: string; actor: { kind: ActorKind; id: string } },
): Promise<PostResult> {
  const e = await tx.query(
    `SELECT e.id, e.stream_key, be.subject_type, be.subject_id, b.legal_entity_id
       FROM journal_entry e
       JOIN business_event be ON be.tenant_id = e.tenant_id AND be.id = e.business_event_id
       JOIN journal_line l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
       JOIN book b ON b.tenant_id = l.tenant_id AND b.id = l.book_id
      WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
    [tenantId, args.entryId],
  );
  const orig = e.rows[0];
  if (!orig) throw new LedgerError(`Entry ${args.entryId} not found`);
  const lines = await tx.query(
    `SELECT b.kind AS book, a.code AS account, l.currency, l.amount_minor, l.party_id, l.property_id,
            l.ownership_id, l.reservation_id, l.component
       FROM journal_line l JOIN account a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
       JOIN book b ON b.tenant_id = l.tenant_id AND b.id = l.book_id
      WHERE l.tenant_id = $1 AND l.entry_id = $2 ORDER BY l.line_no`,
    [tenantId, args.entryId],
  );
  return postEvent(
    tx,
    tenantId,
    {
      legalEntityId: orig.legal_entity_id,
      type: "I-3 Reversal",
      naturalDate: args.naturalDate,
      subjectType: orig.subject_type,
      subjectId: orig.subject_id,
      idempotencyKey: `reversal:${args.entryId}`,
      inputs: { reverses: args.entryId, reason: args.reason },
      originatingSource: "ledger",
      actor: args.actor,
      postingRule: "reversal@1",
      entryKind: "REVERSAL",
      reversesEntryId: args.entryId,
      streamKey: orig.stream_key ?? undefined,
      memo: args.reason,
    },
    lines.rows.map((x) => ({
      book: x.book, account: x.account, currency: x.currency.trim(), amountMinor: -BigInt(x.amount_minor),
      partyId: x.party_id, propertyId: x.property_id, ownershipId: x.ownership_id,
      reservationId: x.reservation_id, component: x.component,
    })),
  );
}
