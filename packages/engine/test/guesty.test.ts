import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type pg from "pg";
import { freshDb, newTenant } from "./helpers.js";
import { withTenant } from "../src/db/pool.js";
import { mapReservation, mapListing, classifyInvoiceItem } from "../src/guesty/mapper.js";
import { syncGuesty, type GuestySource } from "../src/guesty/sync.js";
import { GuestyClient, GuestyBudgetError, stripPersonalData } from "../src/guesty/client.js";
import { computeCustodialSplit } from "../src/rules/reservation.js";
import { parseTerms } from "../src/rules/terms.js";
import { usd } from "../src/money/money.js";
import { airbnbReservation, listingA, listingB, listingC, owners } from "./fixtures/guesty.js";
import type { TenantHandles } from "../src/tenant/bootstrap.js";

const source = (reservations: any[], listings = [listingA, listingB, listingC]): GuestySource => ({
  async *listings() { yield* listings; },
  async *reservations() { yield* reservations.map((r) => stripPersonalData(r)); },
  async owners() { return owners; },
});

describe("Guesty mapper", () => {
  it("maps invoice items to components that tie to the payout", () => {
    const m = mapReservation(airbnbReservation());
    expect(m.components).toEqual({ rent: usd("2000.00"), cleaning_fee: usd("300.00") });
    expect(m.otaHostFee).toBe(usd("356.50"));
    expect(m.expectedPayout).toBe(usd("1943.50"));
    expect(m.channel).toBe("airbnb");
    expect(m.issues).toEqual([]);
    // Feeds the fee engine directly: same numbers as matrix R1.
    const split = computeCustodialSplit({ reservationId: "r", propertyId: "p", currency: "USD", checkIn: m.checkIn!, checkOut: m.checkOut!,
      components: m.components, otaHostFee: m.otaHostFee, taxesInPayout: m.taxesInPayout, expectedPayout: m.expectedPayout },
      parseTerms({ commission: { rateBps: 2000 } }));
    expect(split.ownerNet).toBe(usd("1352.00"));
  });
  it("flags a payout that does not tie, never plugs it", () => {
    expect(mapReservation(airbnbReservation({ payout: 1900 })).issues.map((i) => i.kind)).toContain("guesty_payout_does_not_tie");
  });
  it("classifies fee titles seen on Lumina's account", () => {
    expect(classifyInvoiceItem({ normalType: "AFE", title: "Pet fee" }).component).toBe("pet_fee");
    expect(classifyInvoiceItem({ normalType: "AFE", title: "Management Fee" }).component).toBe("guest_management_fee");
    expect(classifyInvoiceItem({ normalType: "TOT", isTax: true, title: "TOT" }).kind).toBe("tax");
    expect(classifyInvoiceItem({ normalType: "MAR", title: "Markup", tags: ["part-of-af"] }).component).toBe("rent");
    expect(classifyInvoiceItem({ normalType: "AFE", title: "Security Deposit" }).kind).toBe("deposit");
  });
  it("reads the Lumina OS crosswalk tag", () => expect(mapListing(listingA).luminaOsIds).toEqual(["11111111-2222-3333-4444-555555555555"]));
  it("strips personal data before landing", () => {
    expect(JSON.stringify(stripPersonalData({ money: { payments: [{ amount: 1, createdBy: "staff@example.com" }], x: [{ userName: "a@b.co" }] } }))).not.toMatch(/@/);
    expect(JSON.stringify(stripPersonalData(airbnbReservation()))).not.toMatch(/Should Not Be Stored|example\.com/);
  });
});

describe("Guesty sync (read-only ingestion)", () => {
  let db: pg.Pool; let t: TenantHandles;
  beforeAll(async () => { db = await freshDb(); t = await newTenant(db); });
  afterAll(async () => db.end());

  it("builds properties, crosswalks, owners and reservations, and opens the right exceptions", async () => {
    const s = await syncGuesty(db, t, source([airbnbReservation(), airbnbReservation({ id: "R-X", listingId: "L-UNKNOWN" })]));
    expect(s).toMatchObject({ listings: 3, propertiesCreated: 3, ownersCreated: 2, ownershipsCreated: 3, reservationsCreated: 2, reservationVersionsAdded: 2 });
    await withTenant(db, t.tenantId, async (tx) => {
      const kinds = (await tx.query("SELECT kind, count(*)::int n FROM exception GROUP BY kind ORDER BY kind")).rows;
      expect(kinds).toEqual([
        { kind: "operating_model_missing", n: 2 }, // two active listings
        { kind: "ownership_shares_assumed", n: 1 }, // listing C has two owners: split equally, confirm
        { kind: "reservation_property_unmapped", n: 1 },
      ]);
      const shares = await tx.query("SELECT o.share_bps FROM ownership o JOIN property p ON p.id=o.property_id WHERE p.display_name='Twin Pines' ORDER BY 1");
      expect(shares.rows.map((r) => r.share_bps)).toEqual([5000, 5000]); // two linked owners → equal split, flagged to confirm
      const os = await tx.query("SELECT count(*)::int n FROM property_external_id WHERE provider='lumina_os'");
      expect(os.rows[0].n).toBe(1);
      const raw = await tx.query("SELECT payload::text FROM raw_object WHERE object_type='reservation'");
      expect(raw.rows.map((r) => r.payload).join()).not.toMatch(/Should Not Be Stored/);
      expect((await tx.query("SELECT count(*)::int n FROM journal_line")).rows[0].n).toBe(0); // reservations alone post nothing (A-1)
    });
  });

  it("re-running with the same data changes nothing and duplicates nothing", async () => {
    const s = await syncGuesty(db, t, source([airbnbReservation(), airbnbReservation({ id: "R-X", listingId: "L-UNKNOWN" })]));
    expect(s).toMatchObject({ propertiesCreated: 0, ownersCreated: 0, reservationsCreated: 0, reservationVersionsAdded: 0, reservationsUnchanged: 2, rawObjectsLanded: 0, exceptionsOpened: 0 });
  });

  it("a modified reservation becomes version 2, keeping version 1 intact", async () => {
    const s = await syncGuesty(db, t, source([airbnbReservation({ rent: 2100, fee: -372 })]));
    expect(s.reservationVersionsAdded).toBe(1);
    await withTenant(db, t.tenantId, async (tx) => {
      const v = (await tx.query(`SELECT version, expected_payout_minor FROM reservation_version rv JOIN reservation r ON r.tenant_id=rv.tenant_id AND r.id=rv.reservation_id
        WHERE r.provider_reservation_id='R-1' ORDER BY version`)).rows;
      expect(v.map((x) => [x.version, x.expected_payout_minor])).toEqual([[1, 194350n], [2, 202800n]]);
    });
  });
});

describe("Guesty client token budget", () => {
  const fakeFetch = (calls: string[]): typeof fetch => (async (url: any, init: any) => {
    calls.push(`${init?.method ?? "GET"} ${String(url).replace("https://open-api.guesty.com", "")}`);
    if (String(url).endsWith("/oauth2/token")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 86400 }), { status: 200 });
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  }) as any;

  it("caches the token across client instances and only ever sends GET to data endpoints", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "guesty-"));
    const calls: string[] = [];
    const a = new GuestyClient("id", "secret", path.join(dir, "t.json"), fakeFetch(calls));
    await a.get("/v1/listings");
    const b = new GuestyClient("id", "secret", path.join(dir, "t.json"), fakeFetch(calls));
    await b.get("/v1/reservations");
    expect(calls).toEqual(["POST /oauth2/token", "GET /v1/listings", "GET /v1/reservations"]);
  });

  it("refuses a fourth token request within 24 hours", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "guesty-"));
    const file = path.join(dir, "t.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, JSON.stringify({ accessToken: "", expiresAt: 0, requestedAt: [Date.now() - 1500, Date.now() - 1000, Date.now() - 500] }));
    const c = new GuestyClient("id", "secret", file, fakeFetch([]));
    await expect(c.get("/v1/listings")).rejects.toBeInstanceOf(GuestyBudgetError);
  });
});

describe("listing photo", () => {
  it("keeps only Guesty-hosted https photos", () => {
    expect(mapListing({ _id: "a", title: "A", picture: { regular: "https://assets.guesty.com/image/upload/x.jpg" } }).photoUrl)
      .toBe("https://assets.guesty.com/image/upload/x.jpg");
    expect(mapListing({ _id: "b", title: "B", picture: { regular: "https://evil.example/x.jpg" } }).photoUrl).toBeNull();
    expect(mapListing({ _id: "c", title: "C" }).photoUrl).toBeNull();
  });
});
