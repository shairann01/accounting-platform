import pg from "pg";
import { createPool } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { bootstrapTenant, type TenantHandles } from "../src/tenant/bootstrap.js";
import { newId } from "../src/db/ids.js";

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://dev:dev@localhost:5432/lumina_test";

/** Fresh schema for each test file: drop and recreate public, then migrate. */
export async function freshDb(): Promise<pg.Pool> {
  const admin = new pg.Client({ connectionString: TEST_DB_URL });
  await admin.connect();
  await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await admin.end();
  const db = createPool(TEST_DB_URL);
  await migrate(db);
  return db;
}

export async function newTenant(db: pg.Pool, name = `Test ${newId()}`): Promise<TenantHandles> {
  return bootstrapTenant(db, { tenantName: name, entityName: "Lumina Mgmt LLC", fromMonth: "2026-01", toMonth: "2027-12" });
}

import { withTenant } from "../src/db/pool.js";
import { createParty, createProperty, createOwnership } from "../src/identity/registry.js";

/** A property with one 100% owner and one reservation row, for posting tests. */
export async function propertyWithOwner(db: pg.Pool, t: TenantHandles, name = "12 Ocean Dr") {
  return withTenant(db, t.tenantId, async (tx) => {
    const propertyId = await createProperty(tx, t.tenantId, { displayName: name, timezone: "America/Los_Angeles" });
    const ownerId = await createParty(tx, t.tenantId, "OWNER", "J. Smith");
    const ownershipId = await createOwnership(tx, t.tenantId, { propertyId, ownerPartyId: ownerId, shareBps: 10000, validFrom: "2026-01-01" });
    const reservationId = newId();
    await tx.query(
      `INSERT INTO reservation (tenant_id, id, property_id, provider, provider_reservation_id, confirmation_code, channel,
         check_in, check_out, nights, status, currency, current_version)
       VALUES ($1,$2,$3,'fixture',$4,'HM8XK2','airbnb','2026-11-10','2026-11-14',4,'confirmed','USD',1)`,
      [t.tenantId, reservationId, propertyId, reservationId],
    );
    return { propertyId, ownerId, ownershipId, reservationId };
  });
}
