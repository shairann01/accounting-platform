/**
 * The daily job, run by the host's scheduler: pull new Guesty reservations and new bank transactions.
 * Read-only towards every provider. Each step runs on its own, so one provider being down doesn't stop the other.
 */
import type pg from "pg";
import { bootstrapTenant } from "../tenant/bootstrap.js";
import { syncGuesty } from "../guesty/sync.js";
import { liveGuestySource } from "../guesty/source.js";
import { GuestyClient } from "../guesty/client.js";
import { dbTokenStore } from "../guesty/token-store-db.js";
import { PlaidClient, plaidConfigFromEnv } from "../plaid/client.js";
import { syncPlaidItem } from "../plaid/sync.js";
import { withTenant } from "../db/pool.js";
import { ownerBillingCheck } from "../expenses/billing-check.js";
import { applyLuminaSetupOnce, moveLuminaBooksStartOnce, applyStatementMethodsOnce } from "./lumina-setup.js";
import { postTrustFromBank } from "../ledger/trust-month.js";
import { applySeedFilesOnce } from "./seed-files.js";
import { postAllStatementCommissions } from "../reports/statements.js";
import { RampPayClient } from "../ramp/pay.js";
import { refreshSentPayments } from "../ramp/pay-flow.js";
import { RampClient, rampConfigFromEnv } from "../ramp/client.js";
import { syncRamp } from "../ramp/sync.js";

export interface StepResult { step: string; ok: boolean; detail: unknown }

function monthsAhead(now: Date, n: number): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + n, 1));
  return d.toISOString().slice(0, 7);
}

export async function runDailyJob(db: pg.Pool, now = new Date(), opts: { guestyLookbackDays?: number } = {}): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try { results.push({ step: name, ok: true, detail: await fn() }); }
    catch (e: any) { results.push({ step: name, ok: false, detail: String(e?.message ?? e) }); }
  };

  // Same names the command-line sync uses; also keeps monthly periods a year ahead.
  const t = await bootstrapTenant(db, { tenantName: process.env.TENANT_NAME ?? "Lumina", entityName: "Lumina (entity to be confirmed)", fromMonth: "2025-01", toMonth: monthsAhead(now, 12) });

  if (process.env.GUESTY_CLIENT_ID && process.env.GUESTY_CLIENT_SECRET) {
    await step("guesty", async () => {
      const since = new Date(now.getTime() - (opts.guestyLookbackDays ?? 120) * 86_400_000).toISOString().slice(0, 10);
      const client = new GuestyClient(undefined, undefined, dbTokenStore(db));
      const stats = await syncGuesty(db, t, liveGuestySource(client, since), now);
      return { ...stats, guestyRequests: client.requests };
    });
  } else results.push({ step: "guesty", ok: false, detail: "Guesty keys are not set" });

  await step("setup", () => applyLuminaSetupOnce(db, t.tenantId));
  await step("books start", () => moveLuminaBooksStartOnce(db, t.tenantId));
  await step("statement methods", () => applyStatementMethodsOnce(db, t.tenantId));
  await step("your files", () => applySeedFilesOnce(db, t.tenantId));

  if (process.env.PLAID_CLIENT_ID && (process.env.PLAID_SECRET ?? process.env.PLAID_CLIENT_SECRET)) {
    const client = new PlaidClient(plaidConfigFromEnv());
    const items = await withTenant(db, t.tenantId, async (tx) =>
      (await tx.query("SELECT id, institution_name FROM plaid_item WHERE tenant_id=$1 AND environment=$2", [t.tenantId, client.env])).rows);
    for (const it of items) await step(`bank:${it.institution_name ?? it.id}`, () => syncPlaidItem(db, t.tenantId, client, it.id, now));
  }
  const ramp = rampConfigFromEnv();
  if (ramp) await step("ramp", () => syncRamp(db, t.tenantId, new RampClient(ramp), now));
  else results.push({ step: "ramp", ok: false, detail: "Ramp keys are not set" });
  if (ramp) await step("ramp payments", async () => {
    const sent = await withTenant(db, t.tenantId, async (tx) => (await tx.query("SELECT count(*)::int AS n FROM payment WHERE tenant_id=$1 AND status='SENT' AND ramp_bill_id IS NOT NULL", [t.tenantId])).rows[0].n);
    if (!sent) return { checked: 0 };
    const le = await withTenant(db, t.tenantId, async (tx) => (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t.tenantId])).rows[0].id);
    return refreshSentPayments(db, t.tenantId, le, new RampPayClient(ramp), now.toISOString().slice(0, 10));
  });
  await step("trust books", () => withTenant(db, t.tenantId, async (tx) => {
    const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t.tenantId])).rows[0].id;
    return postTrustFromBank(tx, t.tenantId, le, { today: now.toISOString().slice(0, 10) });
  }));
  await step("statement commission", () => withTenant(db, t.tenantId, async (tx) => {
    const le = (await tx.query("SELECT id FROM legal_entity WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [t.tenantId])).rows[0].id;
    return postAllStatementCommissions(tx, t.tenantId, le);
  }));
  await step("owner billing check", () => withTenant(db, t.tenantId, async (tx) => {
    const d = now.toISOString().slice(0, 10);
    const thisMonth = `${d.slice(0, 7)}-01`;
    const prev = new Date(`${thisMonth}T12:00:00Z`); prev.setUTCMonth(prev.getUTCMonth() - 1);
    const next = new Date(`${thisMonth}T12:00:00Z`); next.setUTCMonth(next.getUTCMonth() + 1);
    const r = await ownerBillingCheck(tx, t.tenantId, prev.toISOString().slice(0, 10), next.toISOString().slice(0, 10), d);
    return { needsALook: r.open.length, markedOk: r.okayed.length };
  }));
  return results;
}
