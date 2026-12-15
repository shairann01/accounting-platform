import { inTenant, maybeTenantId } from "./db";
import { rampConfigFromEnv } from "@lumina/engine/ramp/client";
import { listPayments, paymentSetting, dryRun, paymentsLive, TEST_MAX_MINOR, RAMP_PAY_SCOPES } from "@lumina/engine/ramp/pay";

/** The Send payments page: setup, what's waiting, and each payment's dry run (what Ramp would get). */
export async function payPage(openId?: string | null) {
  if (!(await maybeTenantId())) return null;
  return inTenant(async (tx, t) => {
    const payments = await listPayments(tx, t);
    const setting = await paymentSetting(tx, t);
    const links = (await tx.query(`SELECT * FROM payee_link WHERE tenant_id=$1 ORDER BY ramp_vendor_name`, [t])).rows;
    const unlinked = [...new Map(payments.filter((p: any) => !["PAID", "CANCELLED"].includes(p.status) && !links.some((l: any) => l.payee_kind === p.payee_kind && l.payee_key === p.payee_key))
      .map((p: any) => [`${p.payee_kind}:${p.payee_key}`, { kind: p.payee_kind, key: p.payee_key, name: p.payee_name }])).values()];
    const open = openId && payments.some((p: any) => p.id === openId) ? await dryRun(tx, t, openId, "") : null;
    const owners = (await tx.query(`SELECT id, display_name FROM party WHERE tenant_id=$1 AND kind='OWNER' ORDER BY display_name`, [t])).rows;
    return { payments, setting, links, unlinked, open, owners, live: paymentsLive(), keys: !!rampConfigFromEnv(), testMax: TEST_MAX_MINOR, scopes: RAMP_PAY_SCOPES };
  });
}
