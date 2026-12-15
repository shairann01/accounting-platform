/**
 * Paying people through Ramp Bill Pay.
 *
 * The app prepares one payment per payee (an owner's monthly payout, a vendor bill, a teammate's reimbursement, a
 * cleaner's pay), people approve it here, and only an approved payment can be handed to Ramp, as one bill paid by ACH
 * from the Ramp Bill Pay bank account mapped to our trust or operating account. Safety rules, all enforced here:
 *
 * - Live sending is off unless the deployment sets RAMP_PAYMENTS_LIVE=on. Off, "send" shows the exact request that
 *   would go to Ramp (a dry run) and sends nothing.
 * - Until one small test payment (at most TEST_MAX_MINOR) has been sent and Ramp shows it paid, only a test payment can
 *   be sent. Full runs open after that.
 * - Every payment needs its own approval by a signed-in person; over the two-person amount (or $25,000 for owner
 *   payouts) a second, different person must approve too. The person who sends must be one of the approvers.
 * - An owner whose bank change hasn't been confirmed by phone can't be paid.
 * - Owner payouts can only come from the trust account, and never more than the owner's money held there.
 * - A payment is sent at most once: it is marked SENT (with the exact request) before the call, and a failed or
 *   unclear call is never retried automatically.
 *
 * The client below can only call the paths in its allowlist; the one write is POST /developer/v1/bills.
 */
import type { Tx } from "../db/pool.js";
import { formatMinor } from "../money/money.js";
import { needsTwoPeople } from "../payables/approvals.js";
import { RampError, type RampConfig } from "./client.js";

export const RAMP_PAY_SCOPES = "bills:read bills:write vendors:read entities:read bank_accounts:read";
export const TEST_MAX_MINOR = 500n; // $5.00
export const OWNER_SECOND_APPROVER_OVER_MINOR = 2_500_000n; // $25,000, same as the payout run
const PAY_PATHS: Array<[string, RegExp]> = [
  ["GET", /^\/developer\/v1\/entities$/],
  ["GET", /^\/developer\/v1\/bank-accounts$/],
  ["GET", /^\/developer\/v1\/vendors$/],
  ["GET", /^\/developer\/v1\/vendors\/[0-9a-f-]{36}\/accounts$/],
  ["GET", /^\/developer\/v1\/vendors\/[0-9a-f-]{36}\/contacts$/],
  ["GET", /^\/developer\/v1\/bills\/[0-9a-f-]{36}$/],
  ["POST", /^\/developer\/v1\/bills$/],
];

export const paymentsLive = () => process.env.RAMP_PAYMENTS_LIVE?.trim().toLowerCase() === "on";

export class RampPayClient {
  private token: string | null = null;
  constructor(private cfg: RampConfig) {}
  private get base() { return (this.cfg.base ?? "https://api.ramp.com").replace(/\/$/, ""); }
  private get f() { return this.cfg.fetchImpl ?? fetch; }
  private async getToken() {
    if (this.token) return this.token;
    const res = await this.f(`${this.base}/developer/v1/token`, {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: RAMP_PAY_SCOPES }).toString(),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new RampError(res.status, `Ramp refused the payment scopes (${j.error_description ?? j.error ?? res.status}). The Ramp app needs ${RAMP_PAY_SCOPES}.`);
    return (this.token = j.access_token as string);
  }
  async call<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const url = new URL(path, this.base);
    if (url.origin !== new URL(this.base).origin) throw new Error("Refusing a Ramp URL on another host");
    if (!PAY_PATHS.some(([m, p]) => m === method && p.test(url.pathname))) throw new Error(`Refusing Ramp ${method} ${url.pathname}`);
    const res = await this.f(url.toString(), {
      method, headers: { Authorization: `Bearer ${await this.getToken()}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return (await res.json()) as T;
    const text = await res.text().catch(() => "");
    throw new RampError(res.status, `Ramp ${method} ${url.pathname} failed: ${res.status} ${text.slice(0, 200)}`.trim());
  }
  /** Bill Pay bank accounts per entity (usage_type BILL_PAY_BANK_ACCOUNT): where payments can come from. */
  async payFromAccounts() {
    const ents: any = await this.call("GET", "/developer/v1/entities");
    const out: Array<{ entityId: string; entity: string; id: string; label: string; last4: string | null }> = [];
    for (const e of ents.data ?? []) for (const b of e.bank_accounts ?? []) {
      if (b.usage_type && b.usage_type !== "BILL_PAY_BANK_ACCOUNT") continue;
      out.push({ entityId: e.id, entity: e.entity_name ?? e.name ?? "", id: b.id, label: [b.account_name ?? b.name, b.account_number_last_four ? `…${b.account_number_last_four}` : null].filter(Boolean).join(" "), last4: b.account_number_last_four ?? null });
    }
    return out;
  }
  async vendors() { return ((await this.call<any>("GET", "/developer/v1/vendors")).data ?? []) as any[]; }
  async vendorAccounts(vendorId: string) { return ((await this.call<any>("GET", `/developer/v1/vendors/${vendorId}/accounts`)).data ?? []) as any[]; }
  async vendorContacts(vendorId: string) { return ((await this.call<any>("GET", `/developer/v1/vendors/${vendorId}/contacts`)).data ?? []) as any[]; }
  async bill(id: string) { return this.call<any>("GET", `/developer/v1/bills/${id}`); }
  async createBill(body: unknown) { return this.call<any>("POST", "/developer/v1/bills", body); }
}

export type Kind = "OWNER_PAYOUT" | "BILL" | "REIMBURSEMENT" | "CLEANER";
export type PayeeKind = "PARTY" | "VENDOR" | "TEAM" | "CLEANER";
export interface NewPayment { kind: Kind; sourceRef: string; payeeKind: PayeeKind; payeeKey: string; payeeName: string; amountMinor: bigint; memo: string; isTest?: boolean }
const PAY_FROM: Record<Kind, "TRUST" | "OPERATING"> = { OWNER_PAYOUT: "TRUST", BILL: "OPERATING", REIMBURSEMENT: "OPERATING", CLEANER: "OPERATING" };

async function log(tx: Tx, tenantId: string, id: string, action: string, by: string, detail?: unknown) {
  await tx.query(`INSERT INTO change_log (tenant_id, subject_type, subject_id, action, detail, by_name) VALUES ($1,'payment',$2,$3,$4,$5)`,
    [tenantId, id, action, detail == null ? null : JSON.stringify(detail), by]);
}

export async function paymentSetting(tx: Tx, tenantId: string) {
  return (await tx.query(`SELECT * FROM payment_setting WHERE tenant_id=$1`, [tenantId])).rows[0] ?? null;
}

export async function savePayFrom(tx: Tx, tenantId: string, s: { entityId: string; trust?: { id: string; label: string } | null; operating?: { id: string; label: string } | null }, by: string) {
  await tx.query(`INSERT INTO payment_setting (tenant_id, ramp_entity_id, trust_source_id, trust_source_label, operating_source_id, operating_source_label, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id) DO UPDATE SET ramp_entity_id=EXCLUDED.ramp_entity_id, trust_source_id=EXCLUDED.trust_source_id,
     trust_source_label=EXCLUDED.trust_source_label, operating_source_id=EXCLUDED.operating_source_id, operating_source_label=EXCLUDED.operating_source_label,
     updated_by=EXCLUDED.updated_by, updated_at=now()`,
    [tenantId, s.entityId, s.trust?.id ?? null, s.trust?.label ?? null, s.operating?.id ?? null, s.operating?.label ?? null, by]);
}

export async function linkPayee(tx: Tx, tenantId: string, l: { payeeKind: PayeeKind; payeeKey: string; vendorId: string; vendorName: string; accountId: string; accountLabel: string; contactId: string | null }, by: string) {
  await tx.query(`INSERT INTO payee_link (tenant_id, payee_kind, payee_key, ramp_vendor_id, ramp_vendor_name, ramp_vendor_account_id, ramp_vendor_contact_id, account_label, linked_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, payee_kind, payee_key) DO UPDATE SET ramp_vendor_id=EXCLUDED.ramp_vendor_id, ramp_vendor_name=EXCLUDED.ramp_vendor_name,
     ramp_vendor_account_id=EXCLUDED.ramp_vendor_account_id, ramp_vendor_contact_id=EXCLUDED.ramp_vendor_contact_id, account_label=EXCLUDED.account_label, linked_by=EXCLUDED.linked_by, linked_at=now()`,
    [tenantId, l.payeeKind, l.payeeKey, l.vendorId, l.vendorName, l.accountId, l.contactId, l.accountLabel, by]);
  // A changed bank account is a reason to stop: approvals on payments not yet sent no longer count.
  const reset = (await tx.query(`UPDATE payment SET status='DRAFT', approved_by=NULL, approved_at=NULL, approved2_by=NULL, approved2_at=NULL
     WHERE tenant_id=$1 AND payee_kind=$2 AND payee_key=$3 AND status='APPROVED' RETURNING id`, [tenantId, l.payeeKind, l.payeeKey])).rows;
  for (const r of reset) await log(tx, tenantId, r.id, "approval cleared: payee's Ramp bank account changed", by);
}

export async function preparePayment(tx: Tx, tenantId: string, p: NewPayment, by: string): Promise<{ id: string; created: boolean }> {
  if (p.amountMinor <= 0n) throw new Error("Nothing to pay.");
  if (p.isTest && p.amountMinor > TEST_MAX_MINOR) throw new Error(`A test payment can be at most $${formatMinor(TEST_MAX_MINOR)}.`);
  if (!p.isTest) {
    const existing = (await tx.query(`SELECT id, status, amount_minor FROM payment WHERE tenant_id=$1 AND kind=$2 AND source_ref=$3 AND payee_kind=$4 AND payee_key=$5 AND status <> 'CANCELLED' AND NOT is_test`,
      [tenantId, p.kind, p.sourceRef, p.payeeKind, p.payeeKey])).rows[0];
    if (existing) {
      if (existing.status === "DRAFT" || existing.status === "APPROVED") {
        if (BigInt(existing.amount_minor) !== p.amountMinor) {
          await tx.query(`UPDATE payment SET amount_minor=$3, status='DRAFT', approved_by=NULL, approved_at=NULL, approved2_by=NULL, approved2_at=NULL WHERE tenant_id=$1 AND id=$2`,
            [tenantId, existing.id, p.amountMinor.toString()]);
          await log(tx, tenantId, existing.id, "amount changed; approvals cleared", by, { from: String(existing.amount_minor), to: p.amountMinor.toString() });
        }
      }
      return { id: existing.id, created: false };
    }
  }
  const id = (await tx.query(`INSERT INTO payment (tenant_id, kind, source_ref, payee_kind, payee_key, payee_name, amount_minor, pay_from, memo, is_test, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [tenantId, p.kind, p.sourceRef, p.payeeKind, p.payeeKey, p.payeeName.slice(0, 200), p.amountMinor.toString(), PAY_FROM[p.kind], p.memo.slice(0, 200), !!p.isTest, by])).rows[0].id as string;
  await log(tx, tenantId, id, p.isTest ? "prepared a test payment" : "prepared", by, { amount: p.amountMinor.toString() });
  return { id, created: true };
}

/** Everything that stands between a payment and Ramp, in plain words. Empty = nothing blocks it except approval/sending. */
export async function blockers(tx: Tx, tenantId: string, pay: any): Promise<string[]> {
  const out: string[] = [];
  const link = (await tx.query(`SELECT * FROM payee_link WHERE tenant_id=$1 AND payee_kind=$2 AND payee_key=$3`, [tenantId, pay.payee_kind, pay.payee_key])).rows[0];
  if (!link) out.push(`${pay.payee_name} isn't linked to a Ramp vendor and bank account yet.`);
  else if (!link.ramp_vendor_contact_id) out.push(`${pay.payee_name}'s Ramp vendor has no contact; Ramp needs one on the bill.`);
  const s = await paymentSetting(tx, tenantId);
  const src = pay.pay_from === "TRUST" ? s?.trust_source_id : s?.operating_source_id;
  if (!src) out.push(`Pick which Ramp Bill Pay account pays from the ${pay.pay_from === "TRUST" ? "trust" : "operating"} account.`);
  if (pay.payee_kind === "PARTY") {
    const hold = (await tx.query(`SELECT bank_name, last4, verified_at FROM owner_bank_change WHERE tenant_id=$1 AND party_id=$2 ORDER BY created_at DESC LIMIT 1`, [tenantId, pay.payee_key])).rows[0];
    if (hold && !hold.verified_at) out.push(`New bank (${hold.bank_name} …${hold.last4}) not confirmed by phone yet.`);
    if (pay.kind === "OWNER_PAYOUT" && !pay.is_test) {
      const held = BigInt((await tx.query(`SELECT coalesce(-sum(l.amount_minor),0) AS b FROM journal_line l JOIN account a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
         WHERE l.tenant_id=$1 AND a.code='T2100' AND l.party_id=$2`, [tenantId, pay.payee_key])).rows[0].b);
      const inFlight = BigInt((await tx.query(`SELECT coalesce(sum(amount_minor),0) AS s FROM payment WHERE tenant_id=$1 AND payee_kind='PARTY' AND payee_key=$2 AND status='SENT' AND id <> $3`,
        [tenantId, pay.payee_key, pay.id])).rows[0].s);
      if (BigInt(pay.amount_minor) + inFlight > held) out.push(`More than the $${formatMinor(held - inFlight > 0n ? held - inFlight : 0n)} this owner has in trust in the books.`);
    }
  }
  return out;
}

async function needsSecond(tx: Tx, tenantId: string, pay: any) {
  const amt = BigInt(pay.amount_minor);
  return (pay.kind === "OWNER_PAYOUT" && amt > OWNER_SECOND_APPROVER_OVER_MINOR) || (await needsTwoPeople(tx, tenantId, amt));
}

export async function approvePayment(tx: Tx, tenantId: string, id: string, by: string): Promise<{ waitingForSecond: boolean }> {
  const p = (await tx.query(`SELECT * FROM payment WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, id])).rows[0];
  if (!p) throw new Error("Payment not found.");
  if (!by || by === "Lumina") throw new Error("Sign in with your own name to approve a payment.");
  if (p.status === "DRAFT") {
    await tx.query(`UPDATE payment SET status='APPROVED', approved_by=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, by]);
    await log(tx, tenantId, id, "approved", by, { amount: String(p.amount_minor) });
    return { waitingForSecond: await needsSecond(tx, tenantId, p) };
  }
  if (p.status === "APPROVED" && (await needsSecond(tx, tenantId, p)) && !p.approved2_by) {
    if (p.approved_by === by) throw new Error("A different person has to give the second approval.");
    await tx.query(`UPDATE payment SET approved2_by=$3, approved2_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, by]);
    await log(tx, tenantId, id, "gave the second approval", by);
    return { waitingForSecond: false };
  }
  throw new Error("This payment can't be approved again.");
}

export async function cancelPayment(tx: Tx, tenantId: string, id: string, reason: string, by: string) {
  const p = (await tx.query(`SELECT status FROM payment WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, id])).rows[0];
  if (!p) throw new Error("Payment not found.");
  if (!["DRAFT", "APPROVED", "FAILED"].includes(p.status)) throw new Error("A payment already sent to Ramp has to be cancelled in Ramp.");
  await tx.query(`UPDATE payment SET status='CANCELLED', cancelled_by=$3, cancelled_at=now(), cancel_reason=$4 WHERE tenant_id=$1 AND id=$2`, [tenantId, id, by, reason.trim().slice(0, 200) || null]);
  await log(tx, tenantId, id, "cancelled", by, { reason });
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
function addBusinessDays(from: Date, n: number) { const d = new Date(from); while (n > 0) { d.setUTCDate(d.getUTCDate() + 1); if (d.getUTCDay() % 6 !== 0) n--; } return d; }

/** The exact bill body for Ramp (POST /developer/v1/bills). Pure, so the dry run shows precisely what would be sent. */
export function billBody(pay: any, link: any, setting: any, today = new Date()) {
  const dollars = (Number(BigInt(pay.amount_minor)) / 100).toFixed(2);
  return {
    entity_id: setting?.ramp_entity_id ?? null,
    vendor_id: link?.ramp_vendor_id ?? null,
    vendor_contact_id: link?.ramp_vendor_contact_id ?? null,
    invoice_number: `LUM-${String(pay.id).replace(/-/g, "").slice(0, 12).toUpperCase()}`,
    invoice_currency: "USD",
    issued_at: isoDay(today),
    due_at: isoDay(addBusinessDays(today, 3)),
    memo: pay.memo,
    line_items: [{ amount: Number(dollars), memo: pay.memo }],
    payment_method: "ACH",
    payment_details: {
      source_bank_account_id: (pay.pay_from === "TRUST" ? setting?.trust_source_id : setting?.operating_source_id) ?? null,
      vendor_account_id: link?.ramp_vendor_account_id ?? null,
      payment_arrival_date: isoDay(addBusinessDays(today, 3)),
    },
  };
}

/** What sending this payment would do right now: the request, who/where/how much, and anything that stops it. */
export async function dryRun(tx: Tx, tenantId: string, id: string, by: string) {
  const pay = (await tx.query(`SELECT * FROM payment WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0];
  if (!pay) throw new Error("Payment not found.");
  const link = (await tx.query(`SELECT * FROM payee_link WHERE tenant_id=$1 AND payee_kind=$2 AND payee_key=$3`, [tenantId, pay.payee_kind, pay.payee_key])).rows[0] ?? null;
  const setting = await paymentSetting(tx, tenantId);
  const stops = await blockers(tx, tenantId, pay);
  if (pay.status !== "APPROVED") stops.push(pay.status === "DRAFT" ? "Not approved yet." : `This payment is ${pay.status.toLowerCase()}.`);
  if (pay.status === "APPROVED" && (await needsSecond(tx, tenantId, pay)) && !pay.approved2_by) stops.push("Needs a second, different person's approval.");
  if (by && pay.approved_by && by !== pay.approved_by && by !== pay.approved2_by) stops.push("Only a person who approved it can send it.");
  if (!setting?.test_passed_at && !pay.is_test) stops.push(`The first payment through Ramp must be one test payment of $${formatMinor(TEST_MAX_MINOR)} or less. Full payments open after it shows paid.`);
  if (!paymentsLive()) stops.push("Live sending is off (RAMP_PAYMENTS_LIVE is not on). This is a preview only.");
  return {
    payment: pay,
    to: link ? `${link.ramp_vendor_name ?? pay.payee_name} · ${link.account_label ?? "bank account in Ramp"}` : null,
    from: pay.pay_from === "TRUST" ? setting?.trust_source_label ?? null : setting?.operating_source_label ?? null,
    request: billBody(pay, link, setting),
    stops,
  };
}

/**
 * Sends one approved payment to Ramp. The SENT mark and the request are saved before the call (by the caller's
 * committed transaction via markSending), so a crash or timeout can never send it twice.
 */
export async function markSending(tx: Tx, tenantId: string, id: string, by: string) {
  const d = await dryRun(tx, tenantId, id, by);
  if (d.stops.length) throw new Error(d.stops[0]!);
  const r = await tx.query(`UPDATE payment SET status='SENT', sent_by=$3, sent_at=now(), ramp_request=$4 WHERE tenant_id=$1 AND id=$2 AND status='APPROVED' RETURNING id`,
    [tenantId, id, by, JSON.stringify(d.request)]);
  if (!r.rows.length) throw new Error("This payment changed while sending. Refresh and look again.");
  await log(tx, tenantId, id, "sent to Ramp", by, { amount: String(d.payment.amount_minor), from: d.from, to: d.to });
  return d.request;
}

export async function recordSendResult(tx: Tx, tenantId: string, id: string, result: { billId?: string | null; status?: string | null; error?: string | null }) {
  if (result.error) {
    // Unclear outcome: stay SENT with the error, so a person checks Ramp before anything else happens.
    await tx.query(`UPDATE payment SET last_error=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, id, result.error.slice(0, 500)]);
    return;
  }
  await tx.query(`UPDATE payment SET ramp_bill_id=$3, ramp_status=$4, last_error=NULL WHERE tenant_id=$1 AND id=$2`, [tenantId, id, result.billId ?? null, result.status ?? null]);
}

/** A person checked Ramp and the bill was never created: let it be approved and sent again. */
export async function markNotSent(tx: Tx, tenantId: string, id: string, by: string) {
  const p = (await tx.query(`SELECT status, ramp_bill_id FROM payment WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, id])).rows[0];
  if (!p || p.status !== "SENT" || p.ramp_bill_id) throw new Error("Only a payment Ramp has no bill for can be marked not sent.");
  await tx.query(`UPDATE payment SET status='FAILED', approved_by=NULL, approved_at=NULL, approved2_by=NULL, approved2_at=NULL WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
  await log(tx, tenantId, id, "marked not sent (checked in Ramp)", by);
}

/** Reads a sent bill's status from Ramp. When it's paid: records it, and the first paid test payment opens full payments. */
export async function applyBillStatus(tx: Tx, tenantId: string, id: string, bill: any) {
  const p = (await tx.query(`SELECT * FROM payment WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0];
  if (!p || p.status !== "SENT") return null;
  const status = String(bill?.status ?? bill?.payment?.status ?? "").toUpperCase();
  const paid = status === "PAID" || bill?.payment_status === "PAID" || !!bill?.paid_at;
  await tx.query(`UPDATE payment SET ramp_status=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, id, status || null]);
  if (!paid) return { paid: false, status };
  await tx.query(`UPDATE payment SET status='PAID', paid_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
  await log(tx, tenantId, id, "paid (Ramp)", "Ramp");
  if (p.is_test) await tx.query(`INSERT INTO payment_setting (tenant_id, test_passed_at, test_payment_id) VALUES ($1, now(), $2)
     ON CONFLICT (tenant_id) DO UPDATE SET test_passed_at=coalesce(payment_setting.test_passed_at, now()), test_payment_id=coalesce(payment_setting.test_payment_id, EXCLUDED.test_payment_id)`, [tenantId, id]);
  return { paid: true, status };
}

export async function listPayments(tx: Tx, tenantId: string) {
  return (await tx.query(`SELECT p.*, l.ramp_vendor_name, l.account_label FROM payment p
     LEFT JOIN payee_link l ON l.tenant_id=p.tenant_id AND l.payee_kind=p.payee_kind AND l.payee_key=p.payee_key
     WHERE p.tenant_id=$1 ORDER BY (p.status IN ('DRAFT','APPROVED','SENT','FAILED')) DESC, p.created_at DESC LIMIT 300`, [tenantId])).rows;
}
