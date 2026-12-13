import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type pg from "pg";
import { freshDb, newTenant, propertyWithOwner } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { postEvent, reverseEntry, IdempotencyConflict, type EventSpec } from "../src/ledger/posting.js";
import { setPeriodState } from "../src/ledger/setup.js";
import { checkInvariants, balancesByCode } from "../src/ledger/invariants.js";
import { createProperty, mapExternalId } from "../src/identity/registry.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

let db: pg.Pool;
let t: TenantHandles;
let fx: Awaited<ReturnType<typeof propertyWithOwner>>;

const ev = (over: Partial<EventSpec> = {}): EventSpec => ({
  legalEntityId: t.legalEntityId, type: "E-1 OwnerContribution", naturalDate: "2026-11-05",
  subjectType: "test", subjectId: "1", idempotencyKey: `k-${Math.random()}`, inputs: {}, originatingSource: "test",
  actor: { kind: "SYSTEM", id: "test" }, postingRule: "test@1", ...over,
});
const contribution = (amt: bigint) => [
  { book: "TRUST" as const, account: "T1010", amountMinor: amt },
  { book: "TRUST" as const, account: "T2100", amountMinor: -amt, partyId: fx.ownerId, propertyId: fx.propertyId, component: "owner_contribution" },
];

beforeAll(async () => {
  db = await freshDb();
  t = await newTenant(db);
  fx = await propertyWithOwner(db, t);
});
afterAll(async () => db.end());

describe("database-enforced ledger rules (TESTING_STRATEGY §4)", () => {
  it("posts a balanced entry and keeps invariants", async () => {
    await withTenant(db, t.tenantId, async (tx) => {
      const r = await postEvent(tx, t.tenantId, ev(), contribution(100000n));
      expect(r.status).toBe("posted");
      expect(await checkInvariants(tx, t.tenantId)).toEqual([]);
    });
  });

  it("rejects an unbalanced entry even when application checks are bypassed", async () => {
    await expect(withTenant(db, t.tenantId, async (tx) => {
      const be = await tx.query(`INSERT INTO business_event (tenant_id,id,type,occurred_at,subject_type,subject_id,idempotency_key,inputs_hash,inputs,originating_source,actor_kind,actor_id)
        VALUES ($1, gen_random_uuid(), 'x', now(), 't', '1', 'raw-unbalanced', '\\x00', '{}', 'test', 'SYSTEM', 't') RETURNING id`, [t.tenantId]);
      const e = await tx.query(`INSERT INTO journal_entry (tenant_id,id,business_event_id,posting_date,natural_date,posting_rule,kind)
        VALUES ($1, gen_random_uuid(), $2, '2026-11-05', '2026-11-05', 'x', 'STANDARD') RETURNING id`, [t.tenantId, be.rows[0].id]);
      const acc = await tx.query(`SELECT id FROM account WHERE tenant_id=$1 AND book_id=$2 AND code='T1010'`, [t.tenantId, t.trustBookId]);
      await tx.query(`INSERT INTO journal_line (tenant_id,id,entry_id,line_no,book_id,account_id,amount_minor,currency)
        VALUES ($1, gen_random_uuid(), $2, 1, $3, $4, 500, 'USD')`, [t.tenantId, e.rows[0].id, t.trustBookId, acc.rows[0].id]);
    })).rejects.toThrow(/unbalanced/);
  });

  it("refuses UPDATE and DELETE on posted lines, entries and events", async () => {
    for (const sql of [
      "UPDATE journal_line SET amount_minor = amount_minor * 2",
      "DELETE FROM journal_line",
      "UPDATE journal_entry SET memo = 'x'",
      "DELETE FROM business_event",
    ]) {
      await expect(withTenant(db, t.tenantId, (tx) => tx.query(sql))).rejects.toThrow(/IMMUTABLE|permission denied/);
    }
  });

  it("refuses posting into a CLOSED period directly, and rolls a late event into the next open period", async () => {
    await withTenant(db, t.tenantId, async (tx) => {
      await setPeriodState(tx, t.tenantId, t.trustBookId, "2026-10-01", "CLOSED");
    });
    const r = await withTenant(db, t.tenantId, (tx) => postEvent(tx, t.tenantId, ev({ naturalDate: "2026-10-20" }), contribution(5000n)));
    expect(r).toMatchObject({ status: "posted", postingDate: "2026-11-01", priorPeriodAdjustment: true });
    await expect(withTenant(db, t.tenantId, async (tx) => {
      const be = await tx.query(`SELECT id FROM business_event WHERE tenant_id=$1 LIMIT 1`, [t.tenantId]);
      const e = await tx.query(`INSERT INTO journal_entry (tenant_id,id,business_event_id,posting_date,natural_date,posting_rule,kind)
        VALUES ($1, gen_random_uuid(), $2, '2026-10-15', '2026-10-15', 'x', 'STANDARD') RETURNING id`, [t.tenantId, be.rows[0].id]);
      const acc = await tx.query(`SELECT id FROM account WHERE tenant_id=$1 AND book_id=$2 AND code='T1010'`, [t.tenantId, t.trustBookId]);
      await tx.query(`INSERT INTO journal_line (tenant_id,id,entry_id,line_no,book_id,account_id,amount_minor,currency)
        VALUES ($1, gen_random_uuid(), $2, 1, $3, $4, 500, 'USD')`, [t.tenantId, e.rows[0].id, t.trustBookId, acc.rows[0].id]);
    })).rejects.toThrow(/CLOSED/);
    await expect(withTenant(db, t.tenantId, (tx) => setPeriodState(tx, t.tenantId, t.trustBookId, "2026-10-01", "OPEN")))
      .rejects.toThrow(/reopen/);
  });

  it("requires owner and property dimensions on Owner Funds Payable", async () => {
    await expect(withTenant(db, t.tenantId, (tx) => postEvent(tx, t.tenantId, ev(), [
      { book: "TRUST", account: "T1010", amountMinor: 100n },
      { book: "TRUST", account: "T2100", amountMinor: -100n },
    ]))).rejects.toThrow(/requires dimension party/);
  });

  it("is idempotent: same key + same inputs posts once; different inputs is refused", async () => {
    await withTenant(db, t.tenantId, async (tx) => {
      const spec = ev({ idempotencyKey: "payout:G-123" });
      expect((await postEvent(tx, t.tenantId, spec, contribution(700n))).status).toBe("posted");
      expect((await postEvent(tx, t.tenantId, spec, contribution(700n))).status).toBe("duplicate");
      await expect(postEvent(tx, t.tenantId, spec, contribution(701n))).rejects.toBeInstanceOf(IdempotencyConflict);
    });
  });

  it("reverses an entry with an equal and opposite entry, only once", async () => {
    await withTenant(db, t.tenantId, async (tx) => {
      const before = await balancesByCode(tx, t.tenantId, t.legalEntityId);
      const p = await postEvent(tx, t.tenantId, ev(), contribution(12345n));
      if (p.status !== "posted") throw new Error();
      const r = await reverseEntry(tx, t.tenantId, { entryId: p.entryId, naturalDate: "2026-11-06", reason: "typo", actor: { kind: "USER", id: "u1" } });
      expect(r.status).toBe("posted");
      expect(await balancesByCode(tx, t.tenantId, t.legalEntityId)).toEqual(before);
      expect((await reverseEntry(tx, t.tenantId, { entryId: p.entryId, naturalDate: "2026-11-06", reason: "typo", actor: { kind: "USER", id: "u1" } })).status).toBe("duplicate");
    });
  });
});

describe("tenant isolation (X-9)", () => {
  it("one tenant cannot see or reference another tenant's rows", async () => {
    const other = await newTenant(db, "Other Co");
    const seen = await withTenant(db, other.tenantId, (tx) => tx.query("SELECT count(*)::int AS n FROM journal_line"));
    expect(seen.rows[0].n).toBe(0);
    // Posting a line in our tenant that points at the other tenant's property must fail.
    const theirProperty = await withTenant(db, other.tenantId, (tx) => createProperty(tx, other.tenantId, { displayName: "X", timezone: "UTC" }));
    await expect(withTenant(db, t.tenantId, (tx) => postEvent(tx, t.tenantId, ev(), [
      { book: "TRUST", account: "T1010", amountMinor: 100n },
      { book: "TRUST", account: "T2100", amountMinor: -100n, partyId: fx.ownerId, propertyId: theirProperty },
    ]))).rejects.toThrow(/foreign key|violates/);
    // Writing a row tagged with another tenant id is blocked by row-level security.
    await expect(withTenant(db, t.tenantId, (tx) =>
      tx.query("INSERT INTO party (tenant_id, id, kind, display_name) VALUES ($1, gen_random_uuid(), 'OWNER', 'sneaky')", [other.tenantId]),
    )).rejects.toThrow(/row-level security/);
  });
});

describe("universal property identity", () => {
  it("makes overlapping crosswalk mappings impossible", async () => {
    await withTenant(db, t.tenantId, async (tx) => {
      const a = await createProperty(tx, t.tenantId, { displayName: "A", timezone: "UTC" });
      const b = await createProperty(tx, t.tenantId, { displayName: "B", timezone: "UTC" });
      const ref = { provider: "guesty", externalType: "listing_id", externalId: "L1" };
      await mapExternalId(tx, t.tenantId, a, ref, { validFrom: "2026-01-01", validTo: "2026-06-01", confirmedBy: t.systemActorId, evidence: {} });
      await mapExternalId(tx, t.tenantId, b, ref, { validFrom: "2026-06-01", confirmedBy: t.systemActorId, evidence: {} }); // handover: fine
    });
    await expect(withTenant(db, t.tenantId, async (tx) => {
      const c = await createProperty(tx, t.tenantId, { displayName: "C", timezone: "UTC" });
      await mapExternalId(tx, t.tenantId, c, { provider: "guesty", externalType: "listing_id", externalId: "L1" },
        { validFrom: "2026-05-01", confirmedBy: t.systemActorId, evidence: {} });
    })).rejects.toThrow(/exclusion constraint|conflicting key/);
  });
});

describe("audit log", () => {
  it("is hash-chained and immutable", async () => {
    const rows = await withTenant(db, t.tenantId, (tx) => tx.query("SELECT seq, prev_hash, hash FROM audit_event ORDER BY seq"));
    expect(rows.rows.length).toBeGreaterThan(0);
    for (let i = 1; i < rows.rows.length; i++) expect(rows.rows[i].prev_hash).toEqual(rows.rows[i - 1].hash);
    await expect(withTenant(db, t.tenantId, (tx) => tx.query("DELETE FROM audit_event"))).rejects.toThrow(/IMMUTABLE|permission denied/);
  });
});
