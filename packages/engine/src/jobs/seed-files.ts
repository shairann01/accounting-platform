/**
 * Files the person already gave us, kept in config/seed, loaded into the database once so nobody has to upload them
 * again: the Airbnb transaction history (guest columns removed) and the Relay trust statements for October and
 * November 2026 (their November 30 closing balance is the trust account's starting balance). Each file is loaded once
 * per content: a changed file loads again; importing is idempotent anyway. Nothing here moves money.
 */
import type pg from "pg";
import { withTenant } from "../db/pool.js";
import { sha256 } from "../db/ids.js";
import { parseAirbnbExport } from "../airbnb/csv.js";
import { importAirbnbExport } from "../airbnb/import.js";
import { importRelayStatement } from "../bank/import.js";
import type { RelayStatement } from "../bank/relay-statement.js";
import { rematchAndPostTrust } from "../bank/trust-upload.js";
import airbnb from "../../../../config/seed/airbnb-2026.json" with { type: "json" };
import relay from "../../../../config/seed/relay-trust-2026.json" with { type: "json" };

type JsonStatement = Omit<RelayStatement, "openingMinor" | "closingMinor" | "depositsMinor" | "withdrawalsMinor" | "txns"> & {
  openingMinor: string; closingMinor: string; depositsMinor: string; withdrawalsMinor: string;
  txns: Array<Omit<RelayStatement["txns"][number], "amountMinor" | "balanceAfterMinor"> & { amountMinor: string; balanceAfterMinor: string }>;
};

export function seedStatements(): RelayStatement[] {
  return (relay.statements as JsonStatement[]).map((s) => ({
    ...s, openingMinor: BigInt(s.openingMinor), closingMinor: BigInt(s.closingMinor), depositsMinor: BigInt(s.depositsMinor),
    withdrawalsMinor: BigInt(s.withdrawalsMinor), txns: s.txns.map((t) => ({ ...t, amountMinor: BigInt(t.amountMinor), balanceAfterMinor: BigInt(t.balanceAfterMinor) })),
  }));
}

async function once(db: pg.Pool, tenantId: string, name: string, sha: string, run: () => Promise<unknown>) {
  const done = await withTenant(db, tenantId, async (tx) =>
    (await tx.query("SELECT 1 FROM seed_applied WHERE tenant_id=$1 AND name=$2 AND sha256=$3", [tenantId, name, sha])).rows.length > 0);
  if (done) return { name, skipped: "already loaded" };
  const result = await run();
  await withTenant(db, tenantId, (tx) => tx.query("INSERT INTO seed_applied (tenant_id, name, sha256, result) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
    [tenantId, name, sha, JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v))]));
  return { name, ...(result as object) };
}

/** Loads the seed files not loaded yet, then re-matches payouts to bank lines and posts the trust book. Waits for the trust account to exist. */
export async function applySeedFilesOnce(db: pg.Pool, tenantId: string) {
  const ready = await withTenant(db, tenantId, async (tx) =>
    (await tx.query("SELECT count(*)::int AS n FROM financial_account WHERE tenant_id=$1 AND purpose='TRUST'", [tenantId])).rows[0].n > 0
    && (await tx.query("SELECT count(*)::int AS n FROM property WHERE tenant_id=$1", [tenantId])).rows[0].n > 0);
  if (!ready) return { skipped: "waiting for setup (homes and the trust account)" };
  const out: unknown[] = [];
  for (const st of seedStatements()) {
    const sha = sha256(JSON.stringify(st, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toString("hex");
    out.push(await once(db, tenantId, `relay:${st.accountLast4}:${st.periodStart}`, sha, () =>
      importRelayStatement(db, tenantId, st, { fileName: `relay-${st.accountLast4}-${st.periodStart.slice(0, 7)}.pdf` })));
  }
  const sha = sha256(airbnb.csv).toString("hex");
  out.push(await once(db, tenantId, `airbnb:${airbnb.fileName}`, sha, () =>
    importAirbnbExport(db, tenantId, parseAirbnbExport(airbnb.csv), { fileName: airbnb.fileName, fileSha256: sha })));
  const loaded = out.some((o: any) => !o.skipped);
  return { files: out, trust: loaded ? await rematchAndPostTrust(db, tenantId) : "nothing new" };
}
