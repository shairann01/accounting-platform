/**
 * Keeps every owner's trust balance at or above zero, whatever a bank line or a refund says.
 *
 * When a debit is more than the owner has, the part they don't have is covered by Lumina, never by another owner:
 *   trust book      Dr T2100 (what the owner has) + Dr T2300 Due to Operating (the rest)
 *   operating book  Cr O1300 Due from Trust · Dr O1500 Advances to Owners (component owner_advance)
 * Later earnings of the same owner pay the advance back (stream owner-advance-recovery:<owner>).
 * The database refuses a commit that breaks the rule (trust_guard, migration 023); this is what keeps it satisfied.
 */
import type { Tx } from "../db/pool.js";
import { postDesiredState, type LineSpec } from "./posting.js";

export const RECOVERY_STREAM = "owner-advance-recovery:";
export const ADVANCE = "owner_advance";
export const ADVANCE_RULE = "owner-advance@1";

export interface AvailOpts {
  /** The stream being recomputed: what it already posted doesn't count. */
  streamKey: string;
  /** Only money credited by this day counts. */
  asOf?: string;
  /** Set when recoveries are recomputed afterwards in the same transaction. */
  ignoreRecovery?: boolean;
}

/** What an owner has in trust that this stream may use (never below zero). */
export async function ownerAvailable(tx: Tx, tenantId: string, partyId: string, o: AvailOpts): Promise<bigint> {
  const r = (await tx.query(
    `SELECT coalesce(-sum(l.amount_minor),0) AS all_time, coalesce(-sum(l.amount_minor) FILTER (WHERE e.posting_date <= coalesce($4::date, e.posting_date)),0) AS as_of
       FROM journal_line l JOIN journal_entry e ON e.tenant_id=l.tenant_id AND e.id=l.entry_id
       JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
      WHERE l.tenant_id=$1 AND a.code='T2100' AND l.party_id=$2 AND coalesce(e.stream_key,'') <> $3
        AND ($5 = false OR coalesce(e.stream_key,'') NOT LIKE '${RECOVERY_STREAM}%')`,
    [tenantId, partyId, o.streamKey, o.asOf ?? null, !!o.ignoreRecovery])).rows[0];
  const all = BigInt(r.all_time), asOf = BigInt(r.as_of);
  const least = all < asOf ? all : asOf;
  return least > 0n ? least : 0n;
}

/** Moves any owner debit beyond the owner's balance to a Lumina advance. Lines stay balanced per book. */
export async function protectOwners(tx: Tx, tenantId: string, lines: LineSpec[], o: AvailOpts): Promise<LineSpec[]> {
  const net = new Map<string, bigint>();
  for (const l of lines) if (l.account === "T2100") net.set(l.partyId!, (net.get(l.partyId!) ?? 0n) + l.amountMinor);
  const out = lines.map((l) => ({ ...l }));
  for (const [partyId, debit] of net) {
    if (debit <= 0n) continue;
    let gap = debit - await ownerAvailable(tx, tenantId, partyId, o);
    if (gap <= 0n) continue;
    out.push({ book: "TRUST", account: "T2300", amountMinor: gap }, { book: "OPERATING", account: "O1300", amountMinor: -gap },
      { book: "OPERATING", account: "O1500", amountMinor: gap, partyId, component: ADVANCE });
    for (let i = lines.length - 1; i >= 0 && gap > 0n; i--) {
      const l = out[i]!;
      if (l.account !== "T2100" || l.partyId !== partyId || l.amountMinor <= 0n) continue;
      const cut = l.amountMinor < gap ? l.amountMinor : gap;
      l.amountMinor -= cut; gap -= cut;
    }
  }
  return out.filter((l) => l.amountMinor !== 0n);
}

/** Pays Lumina's advances back out of the same owners' balances. Returns what each owner still owes after that. */
export async function recoverAdvances(tx: Tx, tenantId: string, legalEntityId: string, today: string): Promise<{ partyId: string; name: string; owes: bigint }[]> {
  const rows = (await tx.query(
    `SELECT l.party_id, p.display_name AS name, sum(l.amount_minor) FILTER (WHERE coalesce(e.stream_key,'') NOT LIKE '${RECOVERY_STREAM}%') AS lent
       FROM journal_line l JOIN journal_entry e ON e.tenant_id=l.tenant_id AND e.id=l.entry_id
       JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id JOIN party p ON p.tenant_id=l.tenant_id AND p.id=l.party_id
      WHERE l.tenant_id=$1 AND a.code='O1500' AND l.component='${ADVANCE}' GROUP BY 1,2 ORDER BY 1`, [tenantId])).rows;
  const still: { partyId: string; name: string; owes: bigint }[] = [];
  for (const r of rows) {
    const streamKey = `${RECOVERY_STREAM}${r.party_id}`;
    const lent = BigInt(r.lent ?? 0);
    const has = await ownerAvailable(tx, tenantId, r.party_id, { streamKey });
    let left = has < lent ? has : lent;
    if (left < 0n) left = 0n;
    const owes = lent - left;
    const lines: LineSpec[] = left === 0n ? [] : [{ book: "TRUST", account: "T2300", amountMinor: -left }, { book: "OPERATING", account: "O1300", amountMinor: left },
      { book: "OPERATING", account: "O1500", amountMinor: -left, partyId: r.party_id, component: ADVANCE }];
    if (left > 0n) {
      const homes = (await tx.query(
        `SELECT l.property_id, -sum(l.amount_minor) AS owed FROM journal_line l JOIN journal_entry e ON e.tenant_id=l.tenant_id AND e.id=l.entry_id
           JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
          WHERE l.tenant_id=$1 AND a.code='T2100' AND l.party_id=$2 AND coalesce(e.stream_key,'') <> $3
          GROUP BY 1 HAVING -sum(l.amount_minor) > 0 ORDER BY 2 DESC, 1`, [tenantId, r.party_id, streamKey])).rows;
      for (const h of homes) {
        if (left === 0n) break;
        const take = BigInt(h.owed) < left ? BigInt(h.owed) : left;
        lines.push({ book: "TRUST", account: "T2100", amountMinor: take, partyId: r.party_id, propertyId: h.property_id });
        left -= take;
      }
    }
    await postDesiredState(tx, tenantId, {
      legalEntityId, type: "D-9 OwnerAdvanceRecovered", naturalDate: today, subjectType: "party", subjectId: r.party_id, inputs: { owner: r.party_id, lent: lent.toString() },
      originatingSource: "ledger", actor: { kind: "RULE", id: ADVANCE_RULE }, postingRule: ADVANCE_RULE, memo: `Advance to ${r.name} paid back from their earnings`, streamKey,
    }, lines);
    if (owes > 0n) still.push({ partyId: r.party_id, name: r.name, owes });
  }
  return still;
}
