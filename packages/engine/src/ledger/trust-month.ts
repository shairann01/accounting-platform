/**
 * Posts the trust book from the trust bank account, line by line, from the day the books start (cash-backed: an
 * owner is credited only when money for their stay is in the trust account).
 *
 *   Airbnb deposit matched to an Airbnb payout   Dr T1010 cash; per booking line:
 *        managed home (CUSTODIAL)                  Cr T2100 each owner's share · Cr T2200 taxes in the payout ·
 *                                                  Cr T2010 guest security deposit · Cr T2300 the rest (Lumina's share)
 *        Lumina's own lease (ARBITRAGE)            Cr T2300 (Lumina's money sitting in trust)
 *        anything else / can't split / stay began before the books started (already in the opening balances)
 *                                                  Cr T2900 suspense
 *     The fast-pay fee (payout = lines − fee) is Lumina's cost: Dr T2300.
 *   Other deposits (Stripe, Wander, second Airbnb account, unknown)   Dr T1010 · Cr T2900 suspense
 *   Non-Airbnb stays at managed homes, on check-in day                Dr T2900 · Cr owners / taxes / deposit / Lumina
 *        (their money arrives in Stripe batches we can't split yet; the suspense balance shows any gap)
 *   Owner payment out of trust     Dr T2100 that owner (their homes with the most owed first; any extra to co-owners
 *                                  of the same home, then left as an overpayment) · Cr T1010
 *   Transfer to a Lumina/personal account   Dr T2300 · Cr T1010
 *   Anything else out                       Dr T2900 · Cr T1010 (already raised as "can't tell who")
 *   A line a person sorted on the Ledger page (or a rule learned from that) is posted the way they said: see bank/rules.ts.
 *
 * Each bank line and each stay is its own desired-state stream, so re-running after new evidence (an Airbnb file
 * added later, a home set up) posts only the correction. Nothing here moves money.
 */
import type { Tx } from "../db/pool.js";
import { postDesiredState, type LineSpec } from "./posting.js";
import { stayMoney, type StayMoney } from "../reports/owner-money.js";
import { openException } from "../identity/registry.js";
import { formatMinor, allocate } from "../money/money.js";
import { loadAnswers, type Answer } from "../bank/rules.js";

export const TRUST_RULE = "trust-cash@1";

export interface TrustPostStats { bankLines: number; stays: number; posted: number; unchanged: number; suspenseLines: number; problems: number }

const T = (account: string, amountMinor: bigint, dims: Partial<LineSpec> = {}): LineSpec => ({ book: "TRUST", account, amountMinor, ...dims });
const O = (account: string, amountMinor: bigint, dims: Partial<LineSpec> = {}): LineSpec => ({ book: "OPERATING", account, amountMinor, ...dims });

/**
 * Money in trust that is Lumina's (amount > 0) or that Lumina took or spent (amount < 0). The trust side is Due to
 * Operating; the operating book mirrors it with Due from Trust against revenue, a cost, or a draw.
 *   share   Lumina's share of a managed stay → O4000 commission revenue
 *   lease   a home Lumina leases → O4100 rental revenue
 *   fee     Airbnb fast-pay fee → O6010 OTA fees
 *   taken   moved out of trust to a Lumina or personal account → O3000 owner's draw (working rule)
 */
export function luminaLines(kind: "share" | "lease" | "fee" | "taken", amountMinor: bigint, dims: Partial<LineSpec> = {}): LineSpec[] {
  if (!amountMinor) return [];
  const other = { share: "O4000", lease: "O4100", fee: "O6010", taken: "O3000" }[kind];
  const odims = kind === "share" || kind === "lease" ? { propertyId: dims.propertyId ?? null } : {};
  return [T("T2300", -amountMinor, dims), O("O1300", amountMinor), O(other, -amountMinor, odims)];
}

/** Lines crediting one stay's money: owners, taxes, deposit, and the rest to Lumina. Null when it can't be split. */
export function stayCredits(s: StayMoney, cashMinor: bigint): LineSpec[] | null {
  if (s.model !== "CUSTODIAL" || s.issue || s.owners.length === 0) return null;
  const lines: LineSpec[] = [];
  let given = 0n;
  for (const o of s.owners) if (o.amount) { lines.push(T("T2100", -o.amount, { partyId: o.partyId, propertyId: s.propertyId, reservationId: s.reservationId })); given += o.amount; }
  if (s.taxes) { lines.push(T("T2200", -s.taxes, { propertyId: s.propertyId, reservationId: s.reservationId })); given += s.taxes; }
  if (s.deposit) { lines.push(T("T2010", -s.deposit, { reservationId: s.reservationId })); given += s.deposit; }
  lines.push(...luminaLines("share", cashMinor - given, { propertyId: s.propertyId, reservationId: s.reservationId }));
  return lines;
}

export async function postTrustFromBank(tx: Tx, tenantId: string, legalEntityId: string, opts: { today?: string } = {}): Promise<TrustPostStats> {
  const stats: TrustPostStats = { bankLines: 0, stays: 0, posted: 0, unchanged: 0, suspenseLines: 0, problems: 0 };
  const start = (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 AND id=$2", [tenantId, legalEntityId])).rows[0]?.d as string | null;
  if (!start) return stats;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const ex = async (e: Parameters<typeof openException>[2]) => { if (await openException(tx, tenantId, e)) stats.problems++; };
  const post = async (streamKey: string, naturalDate: string, subjectType: string, subjectId: string, inputs: unknown, memo: string, lines: LineSpec[]) => {
    const r = await postDesiredState(tx, tenantId, {
      legalEntityId, type: "T-1 TrustCash", naturalDate, subjectType, subjectId, inputs, originatingSource: "bank",
      actor: { kind: "RULE", id: TRUST_RULE }, postingRule: TRUST_RULE, memo, streamKey,
    }, lines);
    if (r.status === "posted") stats.posted++; else stats.unchanged++;
  };

  const bank = (await tx.query(
    `SELECT b.id, b.posted_on::text AS d, b.amount_minor, b.description, b.counterparty_kind, b.counterparty_party_id, b.financial_account_id,
            m.ota_payout_id
       FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
       LEFT JOIN payout_bank_match m ON m.tenant_id=b.tenant_id AND m.bank_transaction_id=b.id
      WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND b.posted_on >= $2
      ORDER BY b.posted_on, b.amount_minor DESC, b.id`, [tenantId, start])).rows;

  // Stays referenced by matched Airbnb payouts, split once.
  const payoutIds = bank.map((b) => b.ota_payout_id).filter(Boolean);
  const payLines = payoutIds.length ? (await tx.query(
    `SELECT l.payout_id, l.line_no, l.amount_minor, l.reservation_id, l.property_id, l.kind, l.confirmation_code, l.operating_model
       FROM ota_payout_line l WHERE l.tenant_id=$1 AND l.payout_id = ANY($2::uuid[]) ORDER BY l.payout_id, l.line_no`, [tenantId, payoutIds])).rows : [];
  const resIds = [...new Set(payLines.map((l) => l.reservation_id).filter(Boolean))] as string[];
  const stays = new Map((resIds.length ? await stayMoney(tx, tenantId, "2000-01-01", "2100-01-01", { reservationIds: resIds }) : []).map((s) => [s.reservationId, s]));

  const answers = await loadAnswers(tx, tenantId);
  for (const b of bank) {
    stats.bankLines++;
    const amt = BigInt(b.amount_minor);
    const lines: LineSpec[] = [T("T1010", amt)];
    let memo = b.description as string;
    let answerUsed: Record<string, unknown> | null = null;
    if (amt > 0n && b.ota_payout_id) {
      let linesTotal = 0n;
      for (const l of payLines.filter((x) => x.payout_id === b.ota_payout_id)) {
        const cash = BigInt(l.amount_minor);
        linesTotal += cash;
        const s = l.reservation_id ? stays.get(l.reservation_id) : undefined;
        const model = s?.model ?? l.operating_model;
        if (s && s.checkIn < start) { lines.push(T("T2900", -cash, { reservationId: s.reservationId })); stats.suspenseLines++;
          await ex({ kind: "trust_payout_before_books", severity: "LOW", subjectType: "reservation", subjectId: s.reservationId, propertyId: s.propertyId,
            dedupeKey: `trust:${b.id}:${s.reservationId}:before`, amountAtRiskMinor: cash,
            title: `$${formatMinor(cash)} for ${s.home} (${s.code}, checked in ${s.checkIn}) arrived on ${b.d}. The stay began before the books started, so its owner share should already be in the starting balances; it's held in suspense until you confirm.` });
          continue; }
        const credits = s && cash > 0n ? stayCredits(s, cash) : null;
        if (credits) { lines.push(...credits); continue; }
        if (model === "ARBITRAGE") { lines.push(...luminaLines("lease", cash, { propertyId: l.property_id })); continue; }
        lines.push(T("T2900", -cash, { reservationId: l.reservation_id ?? null })); stats.suspenseLines++;
        await ex({ kind: "trust_line_unsplit", severity: "MEDIUM", subjectType: "bank_transaction", subjectId: b.id, propertyId: l.property_id,
          dedupeKey: `trust:${b.id}:${l.line_no}:unsplit`, amountAtRiskMinor: cash < 0n ? -cash : cash,
          title: `${cash < 0n ? "−" : ""}$${formatMinor(cash < 0n ? -cash : cash)} in the Airbnb payout of ${b.d} (${l.confirmation_code ?? l.kind ?? "adjustment"}) couldn't be given to an owner or Lumina${s?.issue ? `: ${s.issue}` : ""}. It's held in trust suspense until it's sorted.` });
      }
      const fee = linesTotal - amt;
      lines.push(...luminaLines("fee", -fee)); // fast-pay fee: Lumina's cost
      memo = `Airbnb payout ${b.d}`;
    } else {
      const a = howToPost(b, answers);
      if (a) {
        const got = await answerLines(tx, tenantId, b, a, amt);
        if (got) { lines.push(...got.lines); memo = got.memo; } else { lines.push(T("T2900", -amt)); stats.suspenseLines++; }
        answerUsed = a.source === "auto" ? null : { how: a.treatment, by: a.source, rule: a.ruleId ?? null, party: a.partyId, property: a.propertyId };
      } else { lines.push(T("T2900", -amt)); stats.suspenseLines++; }
    }
    await post(`trust-bank:${b.id}`, b.d, "bank_transaction", b.id, { bank: b.id, payout: b.ota_payout_id ?? null, ...(answerUsed ? { answer: answerUsed } : {}) }, memo, lines);
  }

  // Non-Airbnb stays at managed homes: credited on check-in against suspense (their cash comes in Stripe batches).
  const allDirect = (await stayMoney(tx, tenantId, start, "2100-01-01"));
  // A stay later marked as paid to the owner directly takes back anything credited for it.
  for (const s of allDirect.filter((x) => x.ownerCollected && x.checkIn >= start)) {
    await post(`trust-stay:${s.reservationId}`, s.checkIn < today ? s.checkIn : today, "reservation", s.reservationId, { stay: s.reservationId, paidToOwner: true },
      `${s.home} ${s.channel} stay paid to the owner directly`, []);
  }
  const direct = allDirect
    .filter((s) => s.model === "CUSTODIAL" && !s.ownerCollected && !/^airbnb/i.test(s.channel) && s.checkIn >= start && s.checkIn <= today);
  for (const s of direct) {
    stats.stays++;
    const credits = stayCredits(s, s.payout + s.deposit);
    if (!credits) {
      await ex({ kind: "trust_stay_unsplit", severity: "MEDIUM", subjectType: "reservation", subjectId: s.reservationId, propertyId: s.propertyId,
        dedupeKey: `trust:stay:${s.reservationId}:unsplit`, amountAtRiskMinor: s.payout,
        title: `${s.home} ${s.code ?? ""} (${s.channel}, checked in ${s.checkIn}) can't be credited to its owner yet: ${s.issue ?? "no owner linked"}.` });
      continue;
    }
    await post(`trust-stay:${s.reservationId}`, s.checkIn, "reservation", s.reservationId, { stay: s.reservationId, payout: s.payout.toString() },
      `${s.home} ${s.channel} stay checked in ${s.checkIn}`, [T("T2900", s.payout + s.deposit), ...credits]);
  }
  return stats;
}

type BankRow = { id: string; d: string; amount_minor: string; description: string; counterparty_kind: string | null; counterparty_party_id: string | null; ota_payout_id?: string | null; financial_account_id?: string | null };
type How = (Answer | { treatment: Answer["treatment"]; partyId: string | null; propertyId: string | null; splits?: null; source: "auto"; ruleId?: null });

/** How a trust bank line not explained by an Airbnb payout is posted: a person's decision, then what the bank line
 *  itself shows (an owner's name, one of our accounts, Stripe/Wander booking money), then a learned rule. Null = needs sorting. */
export function howToPost(b: BankRow, answers: Awaited<ReturnType<typeof loadAnswers>>): How | null {
  const amt = BigInt(b.amount_minor);
  const a = answers.for(b.id, b.description, amt, b.financial_account_id ?? null);
  if (a?.source === "decision") return a;
  if (amt < 0n && b.counterparty_kind === "OWNER" && b.counterparty_party_id) return { treatment: "OWNER_PAYMENT", partyId: b.counterparty_party_id, propertyId: null, source: "auto" };
  if (b.counterparty_kind === "OWN_ACCOUNT") return { treatment: amt < 0n ? "LUMINA_TAKEN" : "LUMINA_IN", partyId: null, propertyId: null, source: "auto" };
  if (amt > 0n && (b.counterparty_kind === "STRIPE" || b.counterparty_kind === "WANDER")) return { treatment: "BOOKING_MONEY", partyId: null, propertyId: null, source: "auto" };
  return a;
}

async function homeOwners(tx: Tx, tenantId: string, propertyId: string, day: string) {
  return (await tx.query(
    `SELECT owner_party_id, share_bps FROM ownership WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)
      ORDER BY owner_party_id`, [tenantId, propertyId, day])).rows as { owner_party_id: string; share_bps: number }[];
}

/** Lines for an answered bank line (besides the cash line). Null when it can't be done (a home with no owners). */
async function answerLines(tx: Tx, tenantId: string, b: BankRow, a: How, amt: bigint): Promise<{ lines: LineSpec[]; memo: string } | null> {
  switch (a.treatment) {
    case "OWNER_PAYMENT":
      return a.partyId ? { lines: await ownerPaymentLines(tx, tenantId, a.partyId, -amt, `trust-bank:${b.id}`), memo: `Paid to owner: ${b.description}` } : null;
    case "HOME_EXPENSE": case "OWNER_FUNDS_IN": {
      // One home, or a bill shared by several (by dollar amounts for one line, or by percent from a rule).
      const homes = a.splits?.length
        ? a.splits.map((s) => ({ propertyId: s.propertyId, weight: s.amountMinor != null ? BigInt(s.amountMinor) : BigInt(s.bps ?? 0) }))
        : a.propertyId ? [{ propertyId: a.propertyId, weight: 1n }] : [];
      if (!homes.length) return null;
      const perHome = allocate(-amt, homes.map((h) => ({ key: h.propertyId, weight: h.weight })));
      const out: LineSpec[] = [];
      for (let h = 0; h < homes.length; h++) {
        const owners = await homeOwners(tx, tenantId, homes[h]!.propertyId, b.d);
        if (!owners.length) return null;
        const parts = allocate(perHome[h]!.amountMinor, owners.map((o) => ({ key: o.owner_party_id, weight: BigInt(o.share_bps) })));
        out.push(...owners.map((o, i) => T("T2100", parts[i]!.amountMinor, { partyId: o.owner_party_id, propertyId: homes[h]!.propertyId })));
      }
      return { lines: out, memo: `${a.treatment === "HOME_EXPENSE" ? "Bill charged to owners" : "Money from owner"}${homes.length > 1 ? ` (split across ${homes.length} homes)` : ""}: ${b.description}` };
    }
    case "LUMINA_TAKEN": return { lines: luminaLines("taken", amt), memo: `Moved to Lumina: ${b.description}` };
    case "LUMINA_IN": return { lines: luminaLines("taken", amt), memo: `Lumina money in: ${b.description}` };
    case "TAX_PAYMENT": return { lines: [T("T2200", -amt)], memo: `Lodging tax paid: ${b.description}` };
    case "DEPOSIT_REFUND": return { lines: [T("T2010", -amt)], memo: `Deposit refunded: ${b.description}` };
    case "BOOKING_MONEY": return { lines: [T("T2900", -amt)], memo: `Booking money in: ${b.description}` };
  }
  return null;
}

/** Trust bank lines since the books started that nobody and no rule has explained yet: they sit in suspense. */
export async function unsortedTrustLines(tx: Tx, tenantId: string) {
  const start = (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenantId])).rows[0]?.d;
  if (!start) return [];
  const rows = (await tx.query(
    `SELECT b.id, b.posted_on::text AS d, b.amount_minor, b.description, b.counterparty_kind, b.counterparty_party_id, b.source, b.financial_account_id
       FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
      WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND b.posted_on >= $2
        AND NOT EXISTS (SELECT 1 FROM payout_bank_match m WHERE m.tenant_id=b.tenant_id AND m.bank_transaction_id=b.id)
      ORDER BY b.posted_on, b.id`, [tenantId, start])).rows;
  const answers = await loadAnswers(tx, tenantId);
  return rows.filter((b) => !howToPost(b, answers)).map((b) => ({ ...b, amount: BigInt(b.amount_minor) }));
}

/** Debits an owner payment against what they're owed: their homes with the most owed first, then co-owners of those homes. */
async function ownerPaymentLines(tx: Tx, tenantId: string, partyId: string, amountMinor: bigint, ownStream: string): Promise<LineSpec[]> {
  const bal = (await tx.query(
    `SELECT l.party_id, l.property_id, -sum(l.amount_minor) AS owed
       FROM journal_line l JOIN journal_entry e ON e.tenant_id=l.tenant_id AND e.id=l.entry_id
       JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
      WHERE l.tenant_id=$1 AND a.code='T2100' AND coalesce(e.stream_key,'') <> $3
        AND l.property_id IN (SELECT property_id FROM ownership WHERE tenant_id=$1 AND owner_party_id=$2)
      GROUP BY 1,2`, [tenantId, partyId, ownStream])).rows.map((r) => ({ party: r.party_id as string, prop: r.property_id as string, owed: BigInt(r.owed) }));
  const own = bal.filter((r) => r.party === partyId).sort((a, b) => Number(b.owed - a.owed));
  const props = (await tx.query("SELECT DISTINCT property_id FROM ownership WHERE tenant_id=$1 AND owner_party_id=$2", [tenantId, partyId])).rows.map((r) => r.property_id as string);
  const coOwners = bal.filter((r) => r.party !== partyId).sort((a, b) => Number(b.owed - a.owed));
  const out: LineSpec[] = [];
  let left = amountMinor;
  for (const r of [...own, ...coOwners]) {
    if (left <= 0n || r.owed <= 0n) continue;
    const take = r.owed < left ? r.owed : left;
    out.push(T("T2100", take, { partyId: r.party, propertyId: r.prop }));
    left -= take;
  }
  if (left > 0n) out.push(T("T2100", left, { partyId, propertyId: own[0]?.prop ?? props[0] ?? null }));
  return out;
}

/** Suggested starting balances: each owner's share, Lumina's share and the taxes of managed-home stays that checked
 *  out from the month before the books start and had begun by then (owners are paid around the 10th for the month
 *  before, so that money was still in trust). Suggestions only: the person checks them. */
export async function suggestedOpening(tx: Tx, tenantId: string, start: string) {
  const [y, m] = start.split("-").map(Number) as [number, number];
  const prevStart = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
  const owed = new Map<string, bigint>();
  let luminaDueMinor = 0n, taxesHeldMinor = 0n, stays = 0;
  for (const s of await stayMoney(tx, tenantId, prevStart, "2100-01-01")) {
    if (s.model !== "CUSTODIAL" || s.issue || s.checkIn >= start) continue;
    stays++;
    for (const o of s.owners) owed.set(`${s.propertyId}|${o.partyId}`, (owed.get(`${s.propertyId}|${o.partyId}`) ?? 0n) + o.amount);
    luminaDueMinor += s.luminaNet; taxesHeldMinor += s.taxes;
  }
  return { owed, luminaDueMinor, taxesHeldMinor, stays, from: prevStart };
}

/** The trust account's balance at the close of a day, from the last bank line on or before it. */
export async function trustBankBalanceAt(tx: Tx, tenantId: string, day: string): Promise<bigint | null> {
  const st = (await tx.query(
    `SELECT o.payload->>'closingMinor' AS c FROM raw_object o
      WHERE o.tenant_id=$1 AND o.provider='relay' AND o.object_type='statement' AND o.payload->>'periodEnd'=$2
        AND o.payload->>'accountLast4' IN (SELECT last4 FROM financial_account WHERE tenant_id=$1 AND purpose='TRUST')
      ORDER BY o.version DESC LIMIT 1`, [tenantId, day])).rows[0];
  if (st?.c) return BigInt(st.c);
  const lastDay = (await tx.query(
    `SELECT max(b.posted_on)::text AS d FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
      WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND b.posted_on <= $2 AND b.balance_after_minor IS NOT NULL`, [tenantId, day])).rows[0]?.d;
  if (!lastDay) return null;
  const rows = (await tx.query(
    `SELECT b.amount_minor, b.balance_after_minor FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
      WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND b.posted_on=$2 AND b.balance_after_minor IS NOT NULL`, [tenantId, lastDay])).rows
    .map((r) => ({ amt: BigInt(r.amount_minor), after: BigInt(r.balance_after_minor) }));
  // The day's last line is the one no other line that day continues from.
  const last = rows.filter((r) => !rows.some((o) => o !== r && o.after - o.amt === r.after));
  return (last.length === 1 ? last[0]! : rows[rows.length - 1]!).after;
}
