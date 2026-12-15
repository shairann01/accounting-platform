/**
 * One-time setup of Lumina's own settings in a new database, from the files in config/ (the same ones the
 * command-line tools use): accounts, how each home works, commission terms, Airbnb listing names, and the day
 * the books start. Runs only while the books start date is not set yet, so later changes made in the app are
 * never overwritten by the files.
 */
import type pg from "pg";
import { withTenant, type Tx } from "../db/pool.js";
import { recordFinancialAccounts, identifyAirbnbListings } from "../airbnb/import.js";
import { applyOperatingModels, checkPropertySetup } from "../identity/operating-model.js";
import { applyCommissions, applyStatementMethods } from "../identity/terms.js";
import { sha256 } from "../db/ids.js";
import { setStayCollection } from "../reports/statements.js";
import { setBooksStart, moveBooksStart } from "../golive/opening.js";
import accounts from "../../../../config/lumina-financial-accounts.json" with { type: "json" };
import models from "../../../../config/lumina-operating-models.json" with { type: "json" };
import commissions from "../../../../config/lumina-commissions.json" with { type: "json" };
import aliases from "../../../../config/lumina-listing-aliases.json" with { type: "json" };
import methods from "../../../../config/lumina-statement-methods.json" with { type: "json" };

/** Person, 2026-12-14: "we want to do trust accounting for december" (was 2027-01-01). */
export const LUMINA_BOOKS_START = "2026-12-01";
/** Earlier go-live date a database may still hold; moved once to LUMINA_BOOKS_START. */
const OLD_BOOKS_STARTS = ["2027-01-01"];

/** One-time move from the old go-live date, so the live database follows the person's change. */
export async function moveLuminaBooksStartOnce(db: pg.Pool, tenantId: string) {
  return withTenant(db, tenantId, (tx) => moveLuminaBooksStartTx(tx, tenantId));
}

/** Same, inside a transaction the caller already holds (the app runs it before showing starting balances). */
export async function moveLuminaBooksStartTx(tx: Tx, tenantId: string) {
  const le = (await tx.query("SELECT id, books_start::text AS d FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenantId])).rows[0];
  if (!le?.d || !OLD_BOOKS_STARTS.includes(le.d)) return { skipped: le?.d ? `books start ${le.d}` : "not set up yet" };
  return moveBooksStart(tx, tenantId, le.id, LUMINA_BOOKS_START, "go-live change (person, 2026-12-14)");
}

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

/**
 * Person, 2026-12-15 ("Yes, match each PDF"): each home with a November 2026 owner statement calculates the way that
 * statement does. Applied once per version of config/lumina-statement-methods.json, after the homes are set up.
 */
export async function applyStatementMethodsOnce(db: pg.Pool, tenantId: string) {
  const sha = sha256(JSON.stringify({ homes: (methods as any).homes, paid: (methods as any).paidToOwnerDirectly ?? [] })).toString("hex");
  return withTenant(db, tenantId, async (tx) => {
    const le = (await tx.query("SELECT books_start FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [tenantId])).rows[0];
    if (!le?.books_start) return { skipped: "waiting for setup" };
    if ((await tx.query("SELECT 1 FROM seed_applied WHERE tenant_id=$1 AND name='statement-methods' AND sha256=$2", [tenantId, sha])).rows.length) return { skipped: "already applied" };
    const r = await applyStatementMethods(tx, tenantId, (methods as any).homes, "Shariann Carlo (November statements)");
    const paidToOwner: string[] = [];
    for (const x of ((methods as any).paidToOwnerDirectly ?? []) as Array<{ home: string; checkIn: string; channel: string; note?: string }>) {
      const res = (await tx.query(`SELECT r.id FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
         WHERE r.tenant_id=$1 AND p.display_name=$2 AND r.check_in=$3 AND r.channel=$4 AND r.status='confirmed'`, [tenantId, x.home, x.checkIn, x.channel])).rows;
      if (res.length !== 1) continue;
      await setStayCollection(tx, tenantId, res[0].id, "OWNER", "Shariann Carlo", x.note ?? null);
      paidToOwner.push(`${x.home} ${x.checkIn}`);
    }
    (r as any).paidToOwner = paidToOwner;
    await tx.query("INSERT INTO seed_applied (tenant_id, name, sha256, result) VALUES ($1,'statement-methods',$2,$3) ON CONFLICT DO NOTHING", [tenantId, sha, JSON.stringify(r)]);
    return r;
  });
}
