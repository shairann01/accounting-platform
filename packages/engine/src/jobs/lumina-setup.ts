/**
 * One-time setup of Lumina's own settings in a new database, from the files in config/ (the same ones the
 * command-line tools use): accounts, how each home works, commission terms, Airbnb listing names, and the day
 * the books start. Runs only while the books start date is not set yet, so later changes made in the app are
 * never overwritten by the files.
 */
import type pg from "pg";
import { withTenant } from "../db/pool.js";
import { recordFinancialAccounts, identifyAirbnbListings } from "../airbnb/import.js";
import { applyOperatingModels, checkPropertySetup } from "../identity/operating-model.js";
import { applyCommissions } from "../identity/terms.js";
import { setBooksStart } from "../golive/opening.js";
import accounts from "../../../../config/lumina-financial-accounts.json" with { type: "json" };
import models from "../../../../config/lumina-operating-models.json" with { type: "json" };
import commissions from "../../../../config/lumina-commissions.json" with { type: "json" };
import aliases from "../../../../config/lumina-listing-aliases.json" with { type: "json" };

export const LUMINA_BOOKS_START = "2027-01-01";

export async function applyLuminaSetupOnce(db: pg.Pool, tenantId: string) {
  return withTenant(db, tenantId, async (tx) => {
    const le = (await tx.query("SELECT id, books_start FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenantId])).rows[0];
    if (le.books_start) return { skipped: "already set up" };
    const homes = (await tx.query("SELECT count(*)::int AS n FROM property WHERE tenant_id=$1", [tenantId])).rows[0].n;
    if (!homes) return { skipped: "no homes yet: waiting for the first Guesty sync" };
    await recordFinancialAccounts(tx, tenantId, le.id, (accounts as any).accounts);
    const listings = await identifyAirbnbListings(tx, tenantId, (aliases as any).airbnbTitles, "config file");
    const m = await applyOperatingModels(tx, tenantId, (models as any).homes, "config file");
    const c = await applyCommissions(tx, tenantId, (commissions as any).homes, "Shariann Carlo (fee sheet)");
    const setupProblems = await checkPropertySetup(tx, tenantId);
    await setBooksStart(tx, tenantId, le.id, LUMINA_BOOKS_START);
    return { modelsApplied: m.applied.length, modelsUnknown: m.unknown, commissionsAdded: c.added.length, commissionsUnknown: c.unknown, listingsLinked: listings.linked.length, setupProblems, booksStart: LUMINA_BOOKS_START };
  });
}
