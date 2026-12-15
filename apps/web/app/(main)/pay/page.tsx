import Link from "next/link";
import { payPage } from "@/lib/pay-data";
import { approveAction, cancelAction, linkAction, notSentAction, payFromAction, prepareOwnersAction, preparePayablesAction, refreshAction, sendAction, testPaymentAction } from "@/lib/pay-actions";
import { month, shiftMonth, todayKey } from "@/lib/ledger";
import { usd } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";
import { rampConfigFromEnv } from "@lumina/engine/ramp/client";
import { RampPayClient } from "@lumina/engine/ramp/pay";

export const dynamic = "force-dynamic";
const KIND: Record<string, string> = { OWNER_PAYOUT: "Owner payout", BILL: "Bill", REIMBURSEMENT: "Reimbursement", CLEANER: "Cleaner pay" };
const STATUS: Record<string, { label: string; cls: string }> = {
  DRAFT: { label: "To approve", cls: "trust" }, APPROVED: { label: "Approved", cls: "warn" }, SENT: { label: "Sent to Ramp", cls: "warn" },
  PAID: { label: "Paid", cls: "ok" }, FAILED: { label: "Not sent", cls: "bad" }, CANCELLED: { label: "Cancelled", cls: "" },
};
const small = { fontSize: 13, padding: "6px 12px" } as const;

/** Reads from Ramp only (accounts, vendors), and only when keys exist; any failure is shown, never hidden. */
async function rampLookups(link?: string, vendor?: string) {
  const cfg = rampConfigFromEnv();
  if (!cfg) return { error: null, accounts: [], vendors: [], vendorAccounts: [], contacts: [] };
  const c = new RampPayClient(cfg);
  try {
    const accounts = await c.payFromAccounts();
    const vendors = link ? await c.vendors() : [];
    const vendorAccounts = link && vendor ? await c.vendorAccounts(vendor) : [];
    const contacts = link && vendor ? await c.vendorContacts(vendor) : [];
    return { error: null, accounts, vendors, vendorAccounts, contacts };
  } catch (e: any) {
    return { error: String(e?.message ?? e).slice(0, 300), accounts: [], vendors: [], vendorAccounts: [], contacts: [] };
  }
}

export default async function PayPage({ searchParams }: { searchParams: Promise<{ msg?: string; open?: string; link?: string; vendor?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Send payments" title="Approve here, Ramp sends it."
    sub="Owner payouts, vendor bills, reimbursements and cleaner pay go out through Ramp Bill Pay by ACH. Each payment is approved by name, you see exactly what Ramp will get before anything is sent, and the first payment is always one small test." />;
  const d = await payPage(sp.open);
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const r = await rampLookups(sp.link, sp.vendor);
  const s = d.setting;
  const active = d.payments.filter((p: any) => !["PAID", "CANCELLED"].includes(p.status));
  const done = d.payments.filter((p: any) => ["PAID", "CANCELLED"].includes(p.status));
  const months = Array.from({ length: 4 }, (_, i) => month(shiftMonth(todayKey().slice(0, 7), -i)));
  const linkTarget = sp.link ? (d.unlinked.find((u: any) => `${u.kind}|${u.key}` === sp.link) ?? d.links.map((l: any) => ({ kind: l.payee_kind, key: l.payee_key, name: l.ramp_vendor_name })).find((u: any) => `${u.kind}|${u.key}` === sp.link)) : null;
  const o = d.open;

  const Row = ({ p }: { p: any }) => (
    <tr className={sp.open === p.id ? "line-edit" : ""}>
      <td><span className={`pill ${STATUS[p.status]!.cls}`}>{STATUS[p.status]!.label}</span>{p.is_test ? <span className="pill ghost" style={{ marginLeft: 6 }}>Test</span> : null}</td>
      <td>{KIND[p.kind]}</td>
      <td><b>{p.payee_name}</b>{p.account_label ? <div className="soft">{p.account_label}</div> : <div className="soft">not linked in Ramp yet</div>}</td>
      <td className="num">{usd(BigInt(p.amount_minor))}</td>
      <td>{p.pay_from === "TRUST" ? "Trust account" : "Operating account"}</td>
      <td className="soft">{[p.approved_by && `Approved: ${p.approved_by}`, p.approved2_by && `2nd: ${p.approved2_by}`, p.sent_by && `Sent: ${p.sent_by}`].filter(Boolean).join(" · ") || p.memo}</td>
      <td><Link className="btn-line" style={small} href={sp.open === p.id ? "/pay" : `/pay?open=${p.id}#preview`}>{sp.open === p.id ? "Close" : "Preview"}</Link></td>
    </tr>);

  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="chips-row" style={{ marginBottom: 14 }}>
      <span className={`pill ${d.live ? "ok" : "warn"}`}>{d.live ? "Live sending is on" : "Live sending is off: previews only"}</span>
      <span className={`pill ${d.keys ? "ok" : "warn"}`}>{d.keys ? "Ramp keys set" : "Ramp keys not set"}</span>
      <span className={`pill ${s?.test_passed_at ? "ok" : "trust"}`}>{s?.test_passed_at ? "Test payment passed" : `First payment must be a test of ${usd(d.testMax)} or less`}</span>
    </div>

    {o ? (
      <div id="preview"><Panel title={`Preview: ${KIND[o.payment.kind]} to ${o.payment.payee_name}`} right={usd(BigInt(o.payment.amount_minor))}>
        <table className="os-t fin"><tbody>
          <tr><td>Pay to</td><td>{o.to ?? <span className="pill bad">Not linked to a Ramp vendor yet</span>}</td></tr>
          <tr><td>Pay from</td><td>{o.from ?? <span className="pill bad">No Ramp account picked for the {o.payment.pay_from === "TRUST" ? "trust" : "operating"} account</span>}</td></tr>
          <tr><td>Amount</td><td><b>{usd(BigInt(o.payment.amount_minor))}</b> by ACH, arriving about {o.request.payment_details.payment_arrival_date}</td></tr>
          <tr><td>Memo</td><td>{o.payment.memo}</td></tr>
        </tbody></table>
        {o.stops.length ? <div style={{ marginTop: 12 }}><b>Not ready to send yet:</b><ul style={{ margin: "6px 0 0 18px" }}>{o.stops.map((x: string) => <li key={x}>{x}</li>)}</ul></div>
          : <p style={{ marginTop: 12 }}><span className="pill ok">Ready to send</span></p>}
        <details style={{ marginTop: 10 }}><summary className="muted">Exactly what Ramp will receive</summary>
          <pre style={{ whiteSpace: "pre-wrap", fontSize: 13, background: "#FCFAF6", border: "1px solid #E2DACB", borderRadius: 10, padding: 12 }}>{JSON.stringify(o.request, null, 2)}</pre></details>
        <div className="btn-row" style={{ marginTop: 12, gap: 10, flexWrap: "wrap" }}>
          {o.payment.status === "DRAFT" || (o.payment.status === "APPROVED" && !o.payment.approved2_by) ? (
            <form action={approveAction}><input type="hidden" name="id" value={o.payment.id} /><button className="btn-dark" type="submit">{o.payment.status === "DRAFT" ? "Approve this payment" : "Give second approval"}</button></form>) : null}
          {o.payment.status === "APPROVED" ? (
            <form action={sendAction} className="rule-form" style={{ margin: 0, display: "flex", gap: 12, alignItems: "center" }}>
              <input type="hidden" name="id" value={o.payment.id} />
              <label className="check"><input type="checkbox" name="confirm" value="yes" /> I checked who, how much and from which account</label>
              <button className="btn-dark" type="submit" disabled={!d.live}>{d.live ? "Send to Ramp" : "Send (live sending is off)"}</button>
            </form>) : null}
          {o.payment.status === "SENT" && !o.payment.ramp_bill_id ? (
            <form action={notSentAction}><input type="hidden" name="id" value={o.payment.id} /><button className="btn-line" type="submit">Ramp has no bill for it: mark not sent</button></form>) : null}
          {["DRAFT", "APPROVED", "FAILED"].includes(o.payment.status) ? (
            <form action={cancelAction} style={{ display: "flex", gap: 8 }}><input type="hidden" name="id" value={o.payment.id} /><input name="reason" placeholder="Why cancel (optional)" /><button className="btn-line" type="submit">Cancel payment</button></form>) : null}
        </div>
        {o.payment.last_error ? <p className="notice bad" style={{ marginTop: 10 }}>{o.payment.last_error}</p> : null}
      </Panel></div>) : null}

    <div className="stack">
      <Panel title="Waiting to go out" right={`${active.length} payment${active.length === 1 ? "" : "s"}`}>
        {active.length ? <table className="lt"><thead><tr><th>Status</th><th>For</th><th>Pay to</th><th className="num">Amount</th><th>From</th><th>Who</th><th /></tr></thead>
          <tbody>{active.map((p: any) => <Row key={p.id} p={p} />)}</tbody></table>
          : <p className="muted" style={{ margin: 0 }}>Nothing waiting. Prepare payments below.</p>}
        {d.payments.some((p: any) => p.status === "SENT") ? <form action={refreshAction} style={{ marginTop: 10 }}><button className="btn-line" type="submit">Check Ramp for paid bills now</button></form> : null}
      </Panel>

      <Panel title="Prepare payments">
        <div className="rule-form">
          <section className="rf-step">
            <div className="rf-h"><span>1</span>Start with one small test payment</div>
            {s?.test_passed_at ? <p className="rf-hint">Done: the test payment went through, so full payments can be sent.</p> : (
              <form action={testPaymentAction} className="rf-sentence">
                <label className="rf-grow">Pay to (someone already linked in Ramp)<select name="payee" required defaultValue="">
                  <option value="" disabled>Pick a payee</option>
                  {d.links.map((l: any) => <option key={`${l.payee_kind}|${l.payee_key}`} value={`${l.payee_kind}|${l.payee_key}|${l.ramp_vendor_name ?? ""}`}>{l.ramp_vendor_name} · {l.account_label}</option>)}
                </select></label>
                <label className="rf-money">Amount $<input name="amount" inputMode="decimal" defaultValue="1.00" /></label>
                <button className="btn-dark" type="submit">Prepare test payment</button>
              </form>)}
          </section>
          <section className="rf-step">
            <div className="rf-h"><span>2</span>Owner payouts from an approved payout run</div>
            <form action={prepareOwnersAction} className="rf-sentence">
              <label className="rf-mode">Month<select name="month" defaultValue={months[1]!.key}>{months.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}</select></label>
              <button className="btn-dark" type="submit">Prepare owner payouts</button>
              <span className="rf-hint">Uses the run on <Link href="/payouts">Payouts</Link> once it's approved: owners with a problem or a bank change on hold are left out.</span>
            </form>
          </section>
          <section className="rf-step">
            <div className="rf-h"><span>3</span>Bills, reimbursements and cleaner pay</div>
            <form action={preparePayablesAction} className="rf-sentence">
              <button className="btn-dark" type="submit">Prepare approved, unpaid ones</button>
              <span className="rf-hint">Bills and reimbursements approved on their pages, and approved cleaner pay runs (one payment per cleaner).</span>
            </form>
          </section>
        </div>
      </Panel>

      <Panel title="Ramp setup" right={r.error ? <span className="pill bad">Ramp said no</span> : null}>
        {!d.keys ? <p className="muted" style={{ margin: 0 }}>Ramp keys aren't set yet. Add them as shown on <Link href="/expenses">Expenses</Link>, and give the Ramp app these scopes too: <code>{d.scopes}</code>.</p> : null}
        {r.error ? <p className="notice bad">{r.error}</p> : null}
        <div className="rule-form">
          <section className="rf-step">
            <div className="rf-h"><span>A</span>Which Ramp account pays</div>
            <p className="rf-hint">Owner payouts can only come from the trust account (Relay, linked in Ramp Bill Pay as a bank account). Bills, reimbursements and cleaners come from the operating account.</p>
            {r.accounts.length ? (
              <form action={payFromAction} className="rf-sentence">
                <label className="rf-grow">Trust account<select name="trust" defaultValue={s?.trust_source_id ? (r.accounts.find((a: any) => a.id === s.trust_source_id) ? `${s.ramp_entity_id}|${s.trust_source_id}|${s.trust_source_label}` : "") : ""}>
                  <option value="">Not picked</option>{r.accounts.map((a: any) => <option key={a.id} value={`${a.entityId}|${a.id}|${a.label}`}>{a.label} ({a.entity})</option>)}</select></label>
                <label className="rf-grow">Operating account<select name="operating" defaultValue={s?.operating_source_id ? (r.accounts.find((a: any) => a.id === s.operating_source_id) ? `${s.ramp_entity_id}|${s.operating_source_id}|${s.operating_source_label}` : "") : ""}>
                  <option value="">Not picked</option>{r.accounts.map((a: any) => <option key={a.id} value={`${a.entityId}|${a.id}|${a.label}`}>{a.label} ({a.entity})</option>)}</select></label>
                <button className="btn-dark" type="submit">Save</button>
              </form>) : <p className="rf-hint">{s ? `Trust: ${s.trust_source_label ?? "not picked"} · Operating: ${s.operating_source_label ?? "not picked"}` : "Ramp's Bill Pay accounts show here once the keys work."}</p>}
          </section>
          <section className="rf-step">
            <div className="rf-h"><span>B</span>Who each payee is in Ramp</div>
            <p className="rf-hint">Bank details stay in Ramp. Pick the Ramp vendor and which of its bank accounts to pay; owners and cleaners need to be vendors in Ramp first.</p>
            {d.unlinked.length ? <div className="chips-row">{d.unlinked.map((u: any) => <Link key={`${u.kind}|${u.key}`} className="chip" href={`/pay?link=${encodeURIComponent(`${u.kind}|${u.key}`)}`}>Link {u.name}</Link>)}</div> : <p className="rf-hint">Everyone with a payment waiting is linked.</p>}
            {linkTarget ? (
              <form action={linkAction} className="rf-sentence">
                <input type="hidden" name="payee" value={`${linkTarget.kind}|${linkTarget.key}`} />
                {!sp.vendor ? <span className="rf-hint">{r.vendors.length ? `Pick ${linkTarget.name}'s Ramp vendor below, then press Next.` : "Ramp vendors show here once the keys work."}</span> : (<>
                  <input type="hidden" name="vendor" value={`${sp.vendor}|${r.vendors.find((v: any) => v.id === sp.vendor)?.name ?? linkTarget.name}`} />
                  <label className="rf-grow">Bank account in Ramp<select name="account" required defaultValue="">
                    <option value="" disabled>Pick one</option>
                    {r.vendorAccounts.map((a: any) => <option key={a.id} value={`${a.id}|${[a.bank_name ?? a.name, a.account_number_last_four ? `…${a.account_number_last_four}` : null].filter(Boolean).join(" ")}`}>{[a.bank_name ?? a.name, a.account_number_last_four ? `…${a.account_number_last_four}` : null].filter(Boolean).join(" ") || a.id}</option>)}</select></label>
                  <label className="rf-grow">Contact<select name="contact" defaultValue={r.contacts[0]?.id ?? ""}>{r.contacts.map((c: any) => <option key={c.id} value={c.id}>{[c.first_name, c.last_name].filter(Boolean).join(" ") || c.email || c.id}</option>)}</select></label>
                  <button className="btn-dark" type="submit">Link</button>
                </>)}
              </form>) : null}
            {linkTarget && !sp.vendor && r.vendors.length ? (
              <form action="/pay" className="rf-sentence"><input type="hidden" name="link" value={sp.link} />
                <label className="rf-grow">Ramp vendor<select name="vendor" required defaultValue="">{[<option key="" value="" disabled>Pick one</option>, ...r.vendors.map((v: any) => <option key={v.id} value={v.id}>{v.name ?? v.display_name}</option>)]}</select></label>
                <button className="btn-light" type="submit">Next</button></form>) : null}
            {d.links.length ? <table className="lt" style={{ marginTop: 10 }}><tbody>{d.links.map((l: any) => (
              <tr key={`${l.payee_kind}|${l.payee_key}`}><td>{l.ramp_vendor_name}</td><td>{l.account_label}</td><td className="soft">linked by {l.linked_by}</td>
                <td><Link className="btn-line" style={small} href={`/pay?link=${encodeURIComponent(`${l.payee_kind}|${l.payee_key}`)}`}>Change</Link></td></tr>))}</tbody></table> : null}
          </section>
        </div>
      </Panel>

      {done.length ? <Panel title="Paid and cancelled" right={`${done.length}`}>
        <table className="lt"><tbody>{done.map((p: any) => <Row key={p.id} p={p} />)}</tbody></table></Panel> : null}
    </div>
  </>);
}
