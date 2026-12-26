/**
 * Posts the trust book from the trust bank account, line by line, from the day the books start (cash-backed: an
 * owner is credited only when money for their stay is in the trust account).
 *
 *   Airbnb deposit matched to an Airbnb payout   Dr T1010 cash; per booking line:
 *        managed home (CUSTODIAL)                  Cr T2100 each owner's share · Cr T2200 taxes in the payout ·
 *                                                  Cr T2010 guest security deposit · Cr T2300 the rest (Lumina's share),
 *                                                  each in proportion to the stay's cash so far (ledger/stay-cash.ts), so
 *                                                  installments never add up to more than the stay is worth and a negative
 *                                                  line (refund, resolution adjustment) takes back from everyone in proportion
 *        tax line ("Pass Through Tot")             Cr T2200
 *        cancellation penalty on the host          Lumina's cost
 *        cash beyond what the stay is worth        Cr T2900 suspense until a person decides (payout_line_decision)
 *        Lumina's own lease (ARBITRAGE)            Cr T2300 (Lumina's money sitting in trust)
 *        anything else / can't split / stay began before the books started (already in the opening balances)
 *                                                  Cr T2900 suspense
 *     The fast-pay fee is Lumina's cost: Dr T2300. If a payout still doesn't add up, the difference waits in suspense.
 *   Other deposits (Stripe, Wander, second Airbnb account, unknown)   Dr T1010 · Cr T2900 suspense
 *   Non-Airbnb stays at managed homes, on check-in day                Dr T2900 · Cr owners / taxes / deposit / Lumina
 *        (their money arrives in Stripe batches we can't split yet; the suspense balance shows any gap)
 *   Owner payment out of trust     Dr T2100 that owner (their homes with the most owed first; then a co-owner's balance,
 *                                  but only under a recorded payment arrangement for that home) · Cr T1010. Anything
 *                                  beyond that is an advance from Lumina, never other owners' money (ledger/owner-guard.ts)
 *   Guest refund or chargeback out Dr T2900 · Cr T1010, cleared by the refund recorded on the stay (ledger/stay-adjustments.ts)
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
import { openException, openNewException } from "../identity/registry.js";
import { formatMinor, allocate } from "../money/money.js";
import { loadAnswers, type Answer } from "../bank/rules.js";
import { entitlement, sharesAt, sharesBetween, type Shares } from "./stay-cash.js";
import { ownerAvailable, protectOwners, recoverAdvances, RECOVERY_STREAM } from "./owner-guard.js";
import { postStayAdjustments } from "./stay-adjustments.js";
import { checkInvariants } from "./invariants.js";

export const TRUST_RULE = "trust-cash@2";

export interface TrustPostStats { bankLines: number; stays: number; adjustments: number; posted: number; unchanged: number; suspenseLines: number; problems: number; problemsCleared: number }

/** Problems this module raises. After a run, open ones that no longer hold are closed. */
const TRUST_PROBLEMS = ["trust_payout_before_books", "trust_line_unsplit", "trust_stay_unsplit", "trust_stay_cash_differs", "trust_payout_not_tying", "airbnb_penalty_to_lumina",
  "owner_overpaid", "trust_held_overdrawn", "stay_canceled_money_kept", "stay_adjustment_check", "trust_check_failed"];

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

/** Lines for a set of shares of one stay (positive = money in, negative = taken back). Excess waits in suspense. */
export function shareLines(s: StayMoney, x: Shares): LineSpec[] {
  const dims = { propertyId: s.propertyId, reservationId: s.reservationId };
  const lines = [
    ...s.owners.map((o, i) => T("T2100", -x.owners[i]!, { partyId: o.partyId, ...dims })),
    T("T2200", -x.taxes, dims), T("T2010", -x.deposit, { reservationId: s.reservationId }), T("T2900", -x.excess, { reservationId: s.reservationId }),
  ].filter((l) => l.amountMinor !== 0n);
  return [...lines, ...luminaLines("share", x.lumina, dims)];
}

const splittable = (s: StayMoney): boolean => s.model === "CUSTODIAL" && !s.issue && s.owners.length > 0 && !s.ownerCollected;

/** Lines crediting one stay's money: owners, taxes, deposit, and Lumina, for `cashMinor` received in one piece. Null when it can't be split. */
export function stayCredits(s: StayMoney, cashMinor: bigint): LineSpec[] | null {
  return splittable(s) ? shareLines(s, sharesAt(entitlement(s), cashMinor)) : null;
}

/** An amount given to (or taken back from) a home's owners by their shares. */
function toOwners(owners: { partyId: string; shareBps: number }[], amountMinor: bigint, dims: Partial<LineSpec>): LineSpec[] {
  return allocate(amountMinor, owners.map((o) => ({ key: o.partyId, weight: BigInt(o.shareBps) })))
    .filter((p) => p.amountMinor !== 0n).map((p) => T("T2100", -p.amountMinor, { partyId: p.key, ...dims }));
}

const money = (v: bigint) => `${v < 0n ? "−" : ""}$${formatMinor(v < 0n ? -v : v)}`;
type PayLine = { payout_id: string; line_no: number; amount_minor: string; reservation_id: string | null; property_id: string | null; kind: string; confirmation_code: string | null;
  operating_model: string | null; goes_to: "SHARED" | "OWNER" | "LUMINA" | null };
type Raise = (e: Parameters<typeof openException>[2]) => Promise<void>;

/**
 * The lines for every item of the matched Airbnb payouts, worked out stay by stay in the order the money reached the bank,
 * so a stay paid in several pieces is split once overall. Keyed by payout and line number.
 */
async function airbnbLines(tx: Tx, tenantId: string, start: string, bank: { id: string; d: string; ota_payout_id: string | null }[], payLines: PayLine[],
  stays: Map<string, StayMoney>, taxPaid: Map<string, bigint>, raise: Raise): Promise<{ byLine: Map<string, LineSpec[]>; held: number }> {
  const byLine = new Map<string, LineSpec[]>();
  let held = 0;
  const pots = new Map<string, { s: StayMoney; e: ReturnType<typeof entitlement>; cash: bigint; placed: bigint; last: { b: string; l: PayLine } | null }>();
  for (const b of bank) for (const l of payLines.filter((x) => x.payout_id === b.ota_payout_id)) {
    const cash = BigInt(l.amount_minor);
    const s = l.reservation_id ? stays.get(l.reservation_id) : undefined;
    const model = s?.model ?? l.operating_model;
    const dims = { propertyId: s?.propertyId ?? l.property_id, reservationId: s?.reservationId ?? null };
    const isTax = /^pass through/i.test(l.kind), isPenalty = /^cancellation fee/i.test(l.kind);
    const early = !!s && s.checkIn < start;
    const detail = { payoutId: b.ota_payout_id, lineNo: l.line_no, amount: cash.toString() };
    const put = (lines: LineSpec[]) => { byLine.set(`${b.ota_payout_id}:${l.line_no}`, lines.filter((x) => x.amountMinor !== 0n)); };
    const hold = () => { held++; put([T("T2900", -cash, { reservationId: s?.reservationId ?? l.reservation_id ?? null })]); };
    if (cash === 0n) { put([]); continue; }

    // A person's decision comes first. For an ordinary booking line it only says who gets what is beyond the stay's worth.
    const whole = early || !s || !splittable(s) || isPenalty || /resolution|adjust|credit/i.test(l.kind);
    const byShares = async () => s?.owners.length ? s.owners : dims.propertyId && model === "CUSTODIAL"
      ? (await homeOwners(tx, tenantId, dims.propertyId, b.d)).map((o) => ({ partyId: o.owner_party_id as string, shareBps: o.share_bps as number })) : [];
    if (whole && l.goes_to === "LUMINA") { put(dims.propertyId && !isPenalty ? luminaLines(model === "ARBITRAGE" ? "lease" : "share", cash, dims) : luminaLines("fee", cash, dims)); continue; }
    if (whole && l.goes_to === "OWNER") {
      const owners = await byShares();
      if (owners.length) { put(toOwners(owners, cash, dims)); continue; }
    }
    if (l.goes_to === "SHARED" && early && s && splittable(s) && entitlement(s).total > 0n) {
      // A stay settled before the books start: this line is split the way the whole stay was.
      const x = sharesAt(entitlement(s), cash < 0n ? -cash : cash);
      const sign = cash < 0n ? -1n : 1n;
      put(shareLines(s, { owners: x.owners.map((v) => v * sign), taxes: x.taxes * sign, deposit: x.deposit * sign, lumina: x.lumina * sign, excess: x.excess * sign }));
      continue;
    }

    if (early) {
      hold();
      await raise({ kind: "trust_payout_before_books", severity: cash < 0n ? "HIGH" : "LOW", subjectType: "reservation", subjectId: s!.reservationId, propertyId: s!.propertyId,
        dedupeKey: `trust:${b.id}:${l.line_no}:before`, amountAtRiskMinor: cash < 0n ? -cash : cash, detail,
        title: cash < 0n
          ? `Airbnb took back ${money(-cash)} on ${b.d} for ${s!.home} (${s!.code}, checked in ${s!.checkIn}). The stay began before the books started, so say who bears it: split like the stay, the owner, or Lumina.`
          : `${money(cash)} for ${s!.home} (${s!.code}, checked in ${s!.checkIn}) arrived on ${b.d}. The stay began before the books started, so its owner share should already be in the starting balances; it's held in suspense until you confirm.` });
      continue;
    }
    if (model === "ARBITRAGE") { put(luminaLines("lease", cash, { propertyId: dims.propertyId })); continue; }
    if (isTax && model === "CUSTODIAL") { put([T("T2200", -cash, dims)]); continue; }
    if (isPenalty) {
      // Airbnb charges the host for cancelling. That is Lumina's, not the owner's, unless a person says otherwise.
      put(luminaLines("fee", cash, dims));
      if (cash < 0n) await raise({ kind: "airbnb_penalty_to_lumina", severity: "LOW", subjectType: "bank_transaction", subjectId: b.id, propertyId: dims.propertyId,
        dedupeKey: `trust:${b.id}:${l.line_no}:penalty`, amountAtRiskMinor: -cash, detail,
        title: `Airbnb charged a ${money(-cash)} cancellation penalty on ${b.d} (${l.confirmation_code ?? "no booking"}). It's booked as Lumina's cost. Change it if the owner should bear it.` });
      continue;
    }
    if (s && splittable(s)) {
      const pot = pots.get(s.reservationId) ?? { s, e: entitlement(s, taxPaid.get(s.reservationId) ?? 0n), cash: 0n, placed: 0n, last: null };
      const step = sharesBetween(sharesAt(pot.e, pot.cash), sharesAt(pot.e, pot.cash + cash));
      pot.cash += cash;
      pots.set(s.reservationId, pot);
      if (step.excess !== 0n && (l.goes_to === "OWNER" || l.goes_to === "LUMINA")) {
        pot.placed += step.excess;
        put([...shareLines(s, { ...step, excess: 0n }), ...(l.goes_to === "OWNER" ? toOwners(s.owners, step.excess, dims) : luminaLines("share", step.excess, dims))]);
        continue;
      }
      if (step.excess !== 0n) pot.last = { b: b.id, l };
      put(shareLines(s, step));
      continue;
    }
    hold();
    await raise({ kind: "trust_line_unsplit", severity: cash < 0n ? "HIGH" : "MEDIUM", subjectType: "bank_transaction", subjectId: b.id, propertyId: l.property_id,
      dedupeKey: `trust:${b.id}:${l.line_no}:unsplit`, amountAtRiskMinor: cash < 0n ? -cash : cash, detail,
      title: `${money(cash)} in the Airbnb payout of ${b.d} (${l.confirmation_code ?? l.kind ?? "adjustment"}) couldn't be given to an owner or Lumina${s?.issue ? `: ${s.issue}` : ""}. It's held in trust suspense until it's sorted.` });
  }
  for (const [id, p] of pots) {
    const excess = sharesAt(p.e, p.cash).excess - p.placed;
    if (excess === 0n || !p.last) continue;
    held++;
    await raise({ kind: "trust_stay_cash_differs", severity: excess < 0n ? "HIGH" : "MEDIUM", subjectType: "reservation", subjectId: id, propertyId: p.s.propertyId,
      dedupeKey: `trust:stay:${id}:excess:${excess}`, amountAtRiskMinor: excess < 0n ? -excess : excess,
      detail: { payoutId: p.last.l.payout_id, lineNo: p.last.l.line_no, amount: BigInt(p.last.l.amount_minor).toString(), excess: excess.toString() },
      title: excess > 0n
        ? `Airbnb has paid ${money(excess)} more for ${p.s.home} (${p.s.code}) than Guesty says the stay is worth${p.s.canceled ? " (the stay was cancelled)" : ""}. Everyone's normal share is credited; say who the extra belongs to.`
        : `Airbnb has taken back ${money(-excess)} more for ${p.s.home} (${p.s.code}) than it paid into trust. Say who bears it.` });
  }
  return { byLine, held };
}

export async function postTrustFromBank(tx: Tx, tenantId: string, legalEntityId: string, opts: { today?: string } = {}): Promise<TrustPostStats> {
  const stats: TrustPostStats = { bankLines: 0, stays: 0, adjustments: 0, posted: 0, unchanged: 0, suspenseLines: 0, problems: 0, problemsCleared: 0 };
  const start = (await tx.query("SELECT books_start::text AS d FROM legal_entity WHERE tenant_id=$1 AND id=$2", [tenantId, legalEntityId])).rows[0]?.d as string | null;
  if (!start) return stats;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const raised = new Set<string>();
  const ex: Raise = async (e) => {
    raised.add(e.dedupeKey);
    // A low one is for information: once a person closes it, it stays closed.
    if (await (e.severity === "LOW" ? openNewException : openException)(tx, tenantId, e)) stats.problems++;
  };
  const post = async (streamKey: string, naturalDate: string, subjectType: string, subjectId: string, inputs: unknown, memo: string, lines: LineSpec[]) => {
    const safe = await protectOwners(tx, tenantId, lines, { streamKey, asOf: naturalDate, ignoreRecovery: true });
    const r = await postDesiredState(tx, tenantId, {
      legalEntityId, type: "T-1 TrustCash", naturalDate, subjectType, subjectId, inputs, originatingSource: "bank",
      actor: { kind: "RULE", id: TRUST_RULE }, postingRule: TRUST_RULE, memo, streamKey,
    }, safe);
    if (r.status === "posted") stats.posted++; else stats.unchanged++;
  };

  // Non-Airbnb stays at managed homes: credited on check-in against suspense (their cash comes in Stripe batches).
  const direct = (await stayMoney(tx, tenantId, start, "2100-01-01"))
    .filter((s) => s.model === "CUSTODIAL" && !s.ownerCollected && !/^airbnb/i.test(s.channel) && s.checkIn >= start && s.checkIn <= today);
  const keep = new Set<string>();
  for (const s of direct) {
    stats.stays++;
    const credits = stayCredits(s, s.payout + s.deposit);
    if (!credits) {
      await ex({ kind: "trust_stay_unsplit", severity: "MEDIUM", subjectType: "reservation", subjectId: s.reservationId, propertyId: s.propertyId,
        dedupeKey: `trust:stay:${s.reservationId}:unsplit`, amountAtRiskMinor: s.payout,
        title: `${s.home} ${s.code ?? ""} (${s.channel}, checked in ${s.checkIn}) can't be credited to its owner yet: ${s.issue ?? "no owner linked"}.` });
      continue;
    }
    keep.add(s.reservationId);
    await post(`trust-stay:${s.reservationId}`, s.checkIn, "reservation", s.reservationId, { stay: s.reservationId, payout: s.payout.toString() },
      `${s.home} ${s.channel} stay checked in ${s.checkIn}`, s.payout + s.deposit ? [T("T2900", s.payout + s.deposit), ...credits] : []);
  }
  // A stay credited earlier that no longer counts (cancelled, moved later, paid to the owner directly, home changed)
  // takes back what it was given.
  for (const g of (await tx.query(
    `SELECT DISTINCT e.stream_key, substr(e.stream_key, 12) AS id, r.status, r.property_id, r.confirmation_code AS code, p.display_name AS home,
            EXISTS (SELECT 1 FROM stay_adjustment a WHERE a.tenant_id=r.tenant_id AND a.reservation_id=r.id AND a.kind='CANCELLATION_FEE' AND a.voided_at IS NULL) AS fee
       FROM journal_entry e LEFT JOIN reservation r ON r.tenant_id=e.tenant_id AND r.id::text=substr(e.stream_key, 12)
       LEFT JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
      WHERE e.tenant_id=$1 AND e.stream_key LIKE 'trust-stay:%' ORDER BY 1`, [tenantId])).rows) {
    if (keep.has(g.id)) continue;
    if (/^cancell?ed$/.test(g.status ?? "") && !g.fee) {
      await ex({ kind: "stay_canceled_money_kept", severity: "LOW", subjectType: "reservation", subjectId: g.id, propertyId: g.property_id, dedupeKey: `trust:stay:${g.id}:canceled`,
        title: `${g.home ?? "A stay"} ${g.code ?? ""} was cancelled after its money was credited, so the credit was taken back. If any of the guest's money was kept, record it on the Refunds page.` });
    }
    await post(g.stream_key, today, "reservation", g.id, { stay: g.id, status: g.status, withdrawn: true }, `${g.home ?? "Stay"} ${g.code ?? ""}: no longer counts (${g.status ?? "removed"})`, []);
  }

  const bank = (await tx.query(
    `SELECT b.id, b.posted_on::text AS d, b.amount_minor, b.description, b.counterparty_kind, b.counterparty_party_id, b.financial_account_id,
            m.ota_payout_id, o.fast_pay_fee_minor
       FROM bank_transaction b JOIN financial_account fa ON fa.tenant_id=b.tenant_id AND fa.id=b.financial_account_id
       LEFT JOIN payout_bank_match m ON m.tenant_id=b.tenant_id AND m.bank_transaction_id=b.id
       LEFT JOIN ota_payout o ON o.tenant_id=m.tenant_id AND o.id=m.ota_payout_id
      WHERE b.tenant_id=$1 AND fa.purpose='TRUST' AND b.posted_on >= $2
      ORDER BY b.posted_on, b.amount_minor DESC, b.id`, [tenantId, start])).rows;

  // Stays referenced by matched Airbnb payouts, split once.
  const payoutIds = bank.map((b) => b.ota_payout_id).filter(Boolean);
  const payLines: PayLine[] = payoutIds.length ? (await tx.query(
    `SELECT l.payout_id, l.line_no, l.amount_minor, l.reservation_id, l.property_id, l.kind, l.confirmation_code, l.operating_model, d.goes_to
       FROM ota_payout_line l
       LEFT JOIN payout_line_decision d ON d.tenant_id=l.tenant_id AND d.payout_id=l.payout_id AND d.line_no=l.line_no AND d.line_kind=l.kind
        AND d.amount_minor=l.amount_minor AND d.confirmation_code IS NOT DISTINCT FROM l.confirmation_code
      WHERE l.tenant_id=$1 AND l.payout_id = ANY($2::uuid[]) ORDER BY l.payout_id, l.line_no`, [tenantId, payoutIds])).rows : [];
  const resIds = [...new Set(payLines.map((l) => l.reservation_id).filter(Boolean))] as string[];
  const stays = new Map((resIds.length ? await stayMoney(tx, tenantId, "2000-01-01", "2100-01-01", { reservationIds: resIds, includeCanceled: true }) : []).map((s) => [s.reservationId, s]));
  // Taxes Airbnb pays on their own line, from all its payouts we know of.
  const taxPaid = new Map<string, bigint>(resIds.length ? (await tx.query(
    `SELECT reservation_id, sum(amount_minor) AS t FROM ota_payout_line WHERE tenant_id=$1 AND reservation_id = ANY($2::uuid[]) AND kind ILIKE 'Pass Through%' GROUP BY 1`,
    [tenantId, resIds])).rows.map((r) => [r.reservation_id as string, BigInt(r.t)]) : []);
  const airbnb = await airbnbLines(tx, tenantId, start, bank, payLines, stays, taxPaid, ex);
  stats.suspenseLines += airbnb.held;

  const answers = await loadAnswers(tx, tenantId);
  for (const b of bank) {
    stats.bankLines++;
    const amt = BigInt(b.amount_minor);
    const streamKey = `trust-bank:${b.id}`;
    const lines: LineSpec[] = [T("T1010", amt)];
    let memo = b.description as string;
    let answerUsed: Record<string, unknown> | null = null;
    if (amt > 0n && b.ota_payout_id) {
      const mine = payLines.filter((x) => x.payout_id === b.ota_payout_id);
      const linesTotal = mine.reduce((s, l) => s + BigInt(l.amount_minor), 0n);
      for (const l of mine) lines.push(...(airbnb.byLine.get(`${l.payout_id}:${l.line_no}`) ?? []));
      const fee = BigInt(b.fast_pay_fee_minor ?? 0);
      lines.push(...luminaLines("fee", -fee)); // fast-pay fee: Lumina's cost
      const gap = amt - (linesTotal - fee);
      if (gap) {
        lines.push(T("T2900", -gap)); stats.suspenseLines++;
        await ex({ kind: "trust_payout_not_tying", severity: "HIGH", subjectType: "bank_transaction", subjectId: b.id, dedupeKey: `trust:${b.id}:gap:${gap}`, amountAtRiskMinor: gap < 0n ? -gap : gap,
          title: `The Airbnb payout of ${b.d} is ${money(gap < 0n ? -gap : gap)} ${gap < 0n ? "less" : "more"} than its bookings add up to. The difference is held in suspense; upload a fresh Airbnb file.` });
      }
      memo = `Airbnb payout ${b.d}`;
    } else {
      const a = howToPost(b, answers);
      if (a) {
        const got = await answerLines(tx, tenantId, b, a, amt, ex);
        if (got) { lines.push(...got.lines); memo = got.memo; } else { lines.push(T("T2900", -amt)); stats.suspenseLines++; }
        answerUsed = a.source === "auto" ? null : { how: a.treatment, by: a.source, rule: a.ruleId ?? null, party: a.partyId, property: a.propertyId };
      } else { lines.push(T("T2900", -amt)); stats.suspenseLines++; }
    }
    await post(streamKey, b.d, "bank_transaction", b.id, { bank: b.id, payout: b.ota_payout_id ?? null, ...(answerUsed ? { answer: answerUsed } : {}) }, memo, lines);
  }

  stats.adjustments = await postStayAdjustments(tx, tenantId, legalEntityId, { start, today, raise: ex, credited: keep, count: (r) => { if (r === "posted") stats.posted++; else stats.unchanged++; } });

  for (const o of await recoverAdvances(tx, tenantId, legalEntityId, today > start ? today : start)) {
    await ex({ kind: "owner_overpaid", severity: "HIGH", subjectType: "party", subjectId: o.partyId, dedupeKey: `owner-advance:${o.partyId}:${o.owes}`, amountAtRiskMinor: o.owes,
      title: `${o.name.replace(/\s+/g, " ")} has had $${formatMinor(o.owes)} more than they were owed. Lumina is covering it until their next earnings. If one payment settles a co-owner's share too, record that on the owner's page.` });
  }
  // Checked at every posting, not only at night.
  for (const v of await checkInvariants(tx, tenantId)) {
    await ex({ kind: "trust_check_failed", severity: "CRITICAL", subjectType: "ledger", subjectId: v.invariant, dedupeKey: `trust-check:${v.invariant}`, detail: v.detail,
      title: CHECK_WORDS[v.invariant] ?? `A ledger check failed: ${v.invariant.replaceAll("_", " ")}.` });
  }
  stats.problemsCleared = (await tx.query(
    `UPDATE exception SET status='RESOLVED', resolved_at=now(), resolution='{"reason":"no longer the case after posting"}'
      WHERE tenant_id=$1 AND status='OPEN' AND kind = ANY($2) AND NOT (dedupe_key = ANY($3))`, [tenantId, TRUST_PROBLEMS, [...raised]])).rowCount ?? 0;
  return stats;
}

const CHECK_WORDS: Record<string, string> = {
  trust_shortfall_due_to_operating_debit: "Lumina has taken more out of the trust account than it has earned. That money belongs to owners until it's moved back or earned.",
  trust_cash_not_negative: "The books show the trust account below zero. Check the starting balances and the bank lines.",
  owner_balance_not_debit: "An owner's trust balance is below zero, which means other owners' money was used for them.",
  trust_suspense_not_debit: "More money has left the trust account than anyone has explained. Sort the open bank lines.",
  trust_held_not_debit: "More tax or guest deposit money has left trust than was being held.",
};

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
async function answerLines(tx: Tx, tenantId: string, b: BankRow, a: How, amt: bigint, raise: Raise): Promise<{ lines: LineSpec[]; memo: string } | null> {
  switch (a.treatment) {
    case "OWNER_PAYMENT":
      return a.partyId ? { lines: await ownerPaymentLines(tx, tenantId, a.partyId, -amt, `trust-bank:${b.id}`, b.d), memo: `Paid to owner: ${b.description}` } : null;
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
    case "TAX_PAYMENT": return { lines: await fromHeld(tx, tenantId, "T2200", -amt, b, raise), memo: `Lodging tax paid: ${b.description}` };
    case "DEPOSIT_REFUND": return { lines: await fromHeld(tx, tenantId, "T2010", -amt, b, raise), memo: `Deposit refunded: ${b.description}` };
    case "GUEST_REFUND": return { lines: [T("T2900", -amt)], memo: `Guest refund or chargeback: ${b.description}` };
    case "BOOKING_MONEY": return { lines: [T("T2900", -amt)], memo: `Booking money in: ${b.description}` };
  }
  return null;
}

/** Tax paid or a deposit refunded: only from what is held for that. Anything beyond it waits in suspense. */
async function fromHeld(tx: Tx, tenantId: string, account: "T2200" | "T2010", amountMinor: bigint, b: BankRow, raise: Raise): Promise<LineSpec[]> {
  const held = BigInt((await tx.query(
    `SELECT coalesce(-sum(l.amount_minor),0) AS h FROM journal_line l JOIN journal_entry e ON e.tenant_id=l.tenant_id AND e.id=l.entry_id
       JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id WHERE l.tenant_id=$1 AND a.code=$2 AND coalesce(e.stream_key,'') <> $3`,
    [tenantId, account, `trust-bank:${b.id}`])).rows[0].h);
  const take = held <= 0n ? 0n : held < amountMinor ? held : amountMinor;
  const rest = amountMinor - take;
  if (rest) await raise({ kind: "trust_held_overdrawn", severity: "HIGH", subjectType: "bank_transaction", subjectId: b.id, dedupeKey: `trust:${b.id}:held:${rest}`, amountAtRiskMinor: rest,
    title: `$${formatMinor(amountMinor)} left trust on ${b.d} as ${account === "T2200" ? "lodging tax" : "a deposit refund"}, but only $${formatMinor(take)} was being held for that. The rest is in suspense until it's explained.` });
  return [T(account, take), T("T2900", rest)].filter((l) => l.amountMinor !== 0n);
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

/**
 * Debits an owner payment against what that owner is owed, their homes with the most owed first. A co-owner's balance is
 * used only where a payment arrangement on that home, valid on the payment day, says this payee is also paid for them.
 * Anything left stays on the payee, where protectOwners turns it into an advance from Lumina.
 */
async function ownerPaymentLines(tx: Tx, tenantId: string, partyId: string, amountMinor: bigint, streamKey: string, on: string): Promise<LineSpec[]> {
  const homesOwed = async (who: string) => (await tx.query(
    `SELECT l.property_id AS prop, -sum(l.amount_minor) AS owed
       FROM journal_line l JOIN journal_entry e ON e.tenant_id=l.tenant_id AND e.id=l.entry_id JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
      WHERE l.tenant_id=$1 AND a.code='T2100' AND l.party_id=$2 AND coalesce(e.stream_key,'') <> $3 AND coalesce(e.stream_key,'') NOT LIKE '${RECOVERY_STREAM}%'
      GROUP BY 1 ORDER BY 2 DESC, 1`, [tenantId, who, streamKey])).rows.map((r) => ({ prop: r.prop as string, owed: BigInt(r.owed) }));
  const out: LineSpec[] = [];
  let left = amountMinor;
  const draw = async (who: string, onlyHome: string | null) => {
    let can = await ownerAvailable(tx, tenantId, who, { streamKey, asOf: on, ignoreRecovery: true });
    for (const l of out) if (l.partyId === who) can -= l.amountMinor;
    for (const h of await homesOwed(who)) {
      const used = out.filter((l) => l.partyId === who && l.propertyId === h.prop).reduce((s, l) => s + l.amountMinor, 0n);
      if (onlyHome && h.prop !== onlyHome) continue;
      const take = [h.owed - used, left, can].reduce((x, y) => (x < y ? x : y));
      if (take <= 0n) continue;
      out.push(T("T2100", take, { partyId: who, propertyId: h.prop }));
      left -= take; can -= take;
    }
  };
  await draw(partyId, null);
  if (left > 0n) for (const a of (await tx.query(
    `SELECT property_id, on_behalf_of_party_id AS other FROM payment_arrangement
      WHERE tenant_id=$1 AND payee_party_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3) ORDER BY created_at, id`, [tenantId, partyId, on])).rows) {
    if (left <= 0n) break;
    await draw(a.other, a.property_id);
  }
  if (left > 0n) {
    const home = out.find((l) => l.partyId === partyId)?.propertyId ?? (await homesOwed(partyId))[0]?.prop
      ?? (await tx.query("SELECT property_id FROM ownership WHERE tenant_id=$1 AND owner_party_id=$2 ORDER BY valid_from DESC, property_id LIMIT 1", [tenantId, partyId])).rows[0]?.property_id ?? null;
    out.push(T("T2100", left, { partyId, propertyId: home }));
  }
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
