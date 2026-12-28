# Phase 1 plan: critical accounting corrections

Baseline: commit `8b7bc93` (the audited commit), 23 test files, 150 tests passing. The audit report itself was not in the
repository, so each finding below was located again in the code. Architecture stays as it is: own ledger, append-only
journal, desired-state ("diff") posting, one stream per bank line or stay.

## What is wrong today

| # | Finding | Where | Cause |
|---|---|---|---|
| 1 | A stay paid in more than one Airbnb line credits its owner in full for every line | `ledger/trust-month.ts` `stayCredits` | The whole owner entitlement is credited per payout line; Lumina's share absorbs the difference and goes negative. It hits long stays paid monthly, and also every stay whose tax Airbnb pays as its own `Pass Through Tot` line and every positive resolution payout |
| 2 | A → B → A → B corrections stop posting at the second B | `ledger/posting.ts` `postDesiredState` | The idempotency key is made of (target, already posted). Those repeat, so the correction is taken for a duplicate. Re-posting after a reversal fails the same way |
| 3 | An owner's payment can use up a co-owner's balance | `trust-month.ts` `ownerPaymentLines` | Anything beyond the payee's own balance is taken from co-owners of the same homes automatically |
| 4 | Refunds, cancellations and chargebacks are not accounted for | `trust-month.ts`, `reports/owner-money.ts` | Negative Airbnb lines go to suspense. A cancelled direct stay keeps the credit it was given. There is no chargeback or refund record |
| 5 | A revised Airbnb file is ignored and unmatched lines are never tried again | `airbnb/import.ts` | A payout already on file is skipped, whatever changed |
| 6 | Nothing stops an entry from overdrawing an owner | `migrations/001`, `ledger/invariants.ts` | Overdrafts are only reported after the fact |
| 7 | A payout that doesn't add up is silently booked as a Lumina fee | `trust-month.ts` | "Fee" is computed as lines minus deposit instead of using Airbnb's fee |

## Design

1. **Cumulative stay cash** (`ledger/stay-cash.ts`, pure functions). All cash lines of a stay form one pot. After each line,
   every party is entitled to `entitlement × cash so far ÷ stay total` (capped at the entitlement). The line posts only the
   difference from the line before. Tax lines go to taxes. Cash beyond the stay's total waits in suspense for a person.
   A negative line walks the same function backwards, so owner, Lumina and tax give back in proportion.
2. **Posting keys** carry the number of entries already in the stream, plus a per-stream lock. A race on the same key
   retries and finds nothing left to post.
3. **Payment arrangements** (`payment_arrangement`): one owner's payment may draw on another's balance only with a recorded,
   dated, per-home authorization. Without one, the excess is an advance by Lumina to the person who was paid.
4. **Owner protection** (`ledger/owner-guard.ts`): any owner debit beyond that owner's balance becomes Dr Due to Operating /
   Dr Advances to Owners (Lumina covers it, never another owner). It is recovered from that same owner's later earnings.
5. **Refunds and chargebacks** (`stay_adjustment`) for stays outside Airbnb: refund, chargeback (open, won, lost), kept
   cancellation fee, each borne by the stay's split, the owner, or Lumina. The bank side uses a new "guest refund or
   chargeback" choice. Cancelled or removed stays give back what they were credited.
6. **Held Airbnb lines** can be decided by a person (`payout_line_decision`): split like the stay, owner, or Lumina.
7. **Revised files**: raw versions stay immutable. The payout row is replaced by a database function that archives the old
   row and lines first. An older file uploaded later is recognised and ignored. Unmatched lines, unknown accounts and
   unrecognised bank lines are tried again at every import and every night.
8. **Database guard** (migration 023): a deferred trigger refuses any commit that leaves an owner account overdrawn, or trust
   cash negative through anything other than a real bank line. Bank facts are never refused; they are allocated so the rule
   holds, and a CRITICAL problem opens when Lumina owes the trust account.

## Order of work

Regression tests that fail on `8b7bc93`, then migration 023, posting, stay cash, guard, importer, screens, full test run.

## Effect on the live books

The daily job recomputes every December stream. After this is deployed, its next run posts correcting entries to any stream
that was wrong. Nothing is edited or deleted, but **deploying changes live ledger balances**, so it needs the owner's go-ahead
and a before/after comparison.

## Results (2026-12-26)

- Full engine suite: 175 of 175 pass, 25 of them new. 24 of the 25 fail on `8b7bc93`; some of those only because the
  feature (refunds, for example) did not exist. Both type checks and the web build pass.
- Upgrade check: books built with the old code from made-up data, then migrated and re-posted with the new code.

| Balance | Old code | After upgrade |
|---|---|---|
| Owner A (paid $1,500, entitled to $900) | $0 | $0, and $600 owed back to Lumina |
| Owner B, co-owner of the same home | $1,100 | $900 |
| Owner C (split payouts, paid $2,500, entitled to $2,100) | $2,800 | $0, and $400 owed back to Lumina |
| Taxes held | $240 | $120 |
| Lumina's money in trust | −$3,420 | −$300 |
| Trust cash | $220 | $220 |

A second and third run posted nothing.

## Unresolved

- The live December books have not been compared. That needs a copy of them, before anything is merged.
- A non-Airbnb stay is still credited to its owner at check-in, against suspense, before its deposit is identified. That is
  how it worked before; until the deposit is sorted, the balance check reports it as a problem. Phase 3 should tie the credit to cash.
- After upgrade, "Lumina owes the trust account" can appear as a critical problem where owners were overpaid. That is a real
  shortfall the old numbers hid. Lumina has to fund it; the software only reports it.
- Findings 4 to 10 of the review are untouched here and still reproduce.
