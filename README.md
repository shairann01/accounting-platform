# Lumina Accounting Platform

Financial operating system for Lumina's vacation rental business: a property-first, double-entry ledger with
trust and operating books, read-only ingestion from Guesty (Plaid, Ramp, Stripe, QuickBooks next), and a
matching and rule engine. Built for Lumina's own team first. Design documents live in the project's
`docs/` folder (ACCOUNTING_ENGINE.md, DATABASE_SCHEMA.md, ACCOUNTING_EVENT_MATRIX.md, ...).

## What works today (Phase 1 + start of Phase 2)

| Piece | Where | Notes |
|---|---|---|
| Money: integer cents, one rounding rule (half-even), largest-remainder splits | `packages/engine/src/money` | No floats anywhere; provider amounts parsed from their decimal text |
| Database schema with enforced rules | `packages/engine/migrations/001_foundation.sql` | Entries must balance per book and currency; posted rows cannot be changed or deleted; closed periods refuse postings; required dimensions; tenant isolation by composite keys and row-level security; hash-chained audit log |
| Ledger posting | `src/ledger/posting.ts` | One entry per business event, idempotent keys, closed-period roll-forward, reversals, desired-state ("diff") posting for changing reservations |
| Invariants | `src/ledger/invariants.ts` | Due-to/due-from mirror, no owner debit balances, no trust shortfall, trust cash never negative |
| Fee engine and posting rules | `src/rules` | A-4, A-5 (per stay-night), H-1, H-2, G-1 from the event matrix, with explanation trees |
| Universal property identity | `src/identity/registry.ts` | Crosswalk with effective dates; overlapping mappings are impossible |
| Guesty connector (GET only) | `src/guesty` | Token cached and budgeted (Guesty allows 5 per day); personal data stripped before landing; payloads versioned on change |

Nothing in this code moves money or writes to Guesty, Ramp, QuickBooks or any bank.

## Running it

Requirements: Node 22+, PostgreSQL 16+ with `btree_gist` and `pgcrypto`.

```bash
npm install
export DATABASE_URL=postgres://user:pass@host:5432/lumina
npm run migrate
npm test                      # needs TEST_DATABASE_URL (defaults to postgres://dev:dev@localhost:5432/lumina_test)
GUESTY_CLIENT_ID=... GUESTY_CLIENT_SECRET=... npm run guesty:sync -w @lumina/engine
```

## Tests

- `money.test.ts`: rounding tables, allocation properties (sum exactness, determinism)
- `ledger-db.test.ts`: database refuses unbalanced, edited, deleted, closed-period and cross-tenant writes
- `golden.test.ts`: matrix scenarios R1 (full custodial lifecycle, §13), R3, R4, two-owner and cross-month splits
- `diff-posting.property.test.ts`: random reservation histories stay balanced and equal direct posting
- `guesty.test.ts`: mapping, idempotent re-sync, versioning, token budget

## Web app (`apps/web`)

Next.js app with read-only views: Properties (with the "how this home works" setting), a property page
(owners, identifiers, reservations, problems), Problems inbox and Books (trial balance + ledger checks).
The only thing it can change is a home's operating model, recorded with who set it and from which date.
It never posts journal entries or moves money.

```bash
DATABASE_URL=... APP_USER=you APP_PASSWORD=choose-one npm run dev -w @lumina/web   # http://localhost:3000
```

Without `APP_USER`/`APP_PASSWORD` set, the app refuses every request.
