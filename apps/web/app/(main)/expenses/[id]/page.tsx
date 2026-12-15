import Link from "next/link";
import { notFound } from "next/navigation";
import { expensePage, CATEGORIES, PAID_FROM_LABEL, categoryLabel } from "@/lib/spend";
import { approveExpenseAction, billSplitAction, codeExpenseAction, receiptAction, voidExpenseAction } from "@/lib/spend-actions";
import { suggestVendorName } from "@lumina/engine/expenses/expenses";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { ReceiptLink } from "./receipt-link";
import { ReceiptInput } from "@/components/receipt-input";

export const dynamic = "force-dynamic";
const dollars = (m: bigint | string) => (Number(m) / 100).toFixed(2);
const STATUS: Record<string, string> = { NEEDS_CODING: "Needs coding", NEEDS_RECEIPT: "Needs a receipt", READY: "Ready to approve", NEEDS_2ND: "Needs a 2nd approval", APPROVED: "Approved", VOID: "Voided" };

export default async function ExpensePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const d = await expensePage(id);
  if (!d) notFound();
  const { e, homes, wos, dup } = d;
  const locked = e.status === "APPROVED" || e.status === "VOID";
  const lines = e.splits.length ? e.splits : [{ line_no: 1, property_id: null, amount_minor: e.amount_minor, owner_billable: false, work_order_id: null, note: null }];
  const rows = Array.from({ length: Math.max(4, lines.length) }, (_, i) => lines[i] ?? null);
  return (<>
    <LedgerHeader eyebrow={<><Link href="/expenses">Expenses</Link> · {STATUS[e.status]}</>} title={`${e.vendor ?? e.merchant} · ${usd(e.amount_minor)}`}
      sub={<>{shortDay(e.spent_on)} · {PAID_FROM_LABEL[e.paid_from as keyof typeof PAID_FROM_LABEL]}{e.card_last4 ? ` ending ${e.card_last4}` : ""}{e.paid_for ? ` (${e.paid_for})` : ""}{e.bill_no ? ` · bill ${e.bill_no}` : ""}{e.due_on ? ` · due ${shortDay(e.due_on)}` : ""} · added by {e.created_by}{e.approved_by ? ` · approved by ${e.approved_by}` : ""}{e.voided_by ? ` · voided by ${e.voided_by}` : ""}</>} />
    <ActionNote msg={sp.msg} />
    {d.suggestion && !locked ? <div className="notice ok" style={{ marginBottom: 16, display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
      <span>{d.suggestion.agree} of the last {d.suggestion.of} purchases from here were <b>{categoryLabel(d.suggestion.category)}</b>{d.suggestion.home ? <> for <b>{d.suggestion.home}</b></> : " for Lumina"}{d.suggestion.ownerBillable ? ", billed to the owner" : ""}.</span>
      <form action={codeExpenseAction} className="sel-row"><input type="hidden" name="expense" value={e.id} /><input type="hidden" name="vendor" value={e.vendor ?? suggestVendorName(e.merchant)} />
        <input type="hidden" name="category" value={d.suggestion.category} /><input type="hidden" name="paid" value={e.paid_from} /><input type="hidden" name="paidfor" value={e.paid_for ?? ""} /><input type="hidden" name="amt1" value={(Number(e.amount_minor) / 100).toFixed(2)} />
        <input type="hidden" name="home1" value={d.suggestion.propertyId ?? ""} />{d.suggestion.ownerBillable ? <input type="hidden" name="bill1" value="on" /> : null}
        <button className="btn-dark" type="submit">Use this</button></form></div> : null}
    {dup && !locked ? <div className="notice warn" style={{ marginBottom: 16 }}>This looks like <Link href={`/expenses/${dup.id}`}>{dup.merchant} on {shortDay(dup.d)} for {usd(dup.amount_minor)}</Link>, which is already here. If it&apos;s the same purchase, void this one.</div> : null}

    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.6fr) minmax(300px,1fr)", gap: 18, alignItems: "start" }}>
      <Panel title="What it was for">
        {locked ? (<>
          <div className="kv"><span>Vendor</span><b>{e.vendor ?? e.merchant}</b></div>
          <div className="kv"><span>Category</span><span>{categoryLabel(e.category)}</span></div>
          {e.note ? <div className="kv"><span>Note</span><span>{e.note}</span></div> : null}
          {e.ramp_link ? <div className="kv"><span>From Ramp</span><span><a href={e.ramp_link} target="_blank" rel="noreferrer">Open in Ramp</a></span></div> : null}
          <table className="lt" style={{ marginTop: 10 }}><thead><tr><th>Home</th><th className="num">Amount</th><th>Owner pays</th><th>Work order</th><th /></tr></thead>
            <tbody>{e.splits.map((s: any) => (
              <tr key={s.line_no}><td>{s.home ?? <span className="soft">Lumina (business)</span>}{s.note ? <div className="soft" style={{ fontSize: 12 }}>{s.note}</div> : null}</td><td className="num">{usd(s.amount_minor)}</td>
                <td>{s.owner_billable ? (s.charge_id ? <span className="pill ok">Billed{BigInt(s.markup_minor ?? 0) ? ` + ${usd(s.markup_minor)} markup` : ""}</span> : s.work_order_id ? <span className="soft">With the work order</span> : <span className="pill warn">Not billed</span>) : <span className="soft">No, Lumina pays</span>}</td>
                <td>{s.work_order_id ? <Link href={`/work-orders/${s.work_order_id}`}>#{s.wo_number}</Link> : <span className="soft">–</span>}</td>
                <td>{e.status === "APPROVED" && s.owner_billable && !s.charge_id && !s.work_order_id ? <form action={billSplitAction}><input type="hidden" name="expense" value={e.id} /><input type="hidden" name="line" value={s.line_no} /><button className="btn-line" type="submit">Bill the owner</button></form> : null}</td></tr>))}</tbody></table>
        </>) : (
          <form action={codeExpenseAction} style={{ display: "grid", gap: 12 }}>
            <input type="hidden" name="expense" value={e.id} />
            <div className="sel-row">
              <label style={{ display: "grid", gap: 4, flex: 1, minWidth: 180 }}><span className="soft" style={{ fontSize: 12.5 }}>Vendor</span><input name="vendor" defaultValue={e.vendor ?? suggestVendorName(e.merchant)} required /></label>
              <label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Category</span>
                <select name="category" defaultValue={e.category ?? ""} required><option value="" disabled>Choose…</option>{CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</select></label>
              <label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Paid with</span>
                <select name="paid" defaultValue={e.paid_from}><option value="LUMINA_CARD">Lumina card</option><option value="LUMINA_BANK">Lumina bank</option><option value="PERSONAL">Lumina owner&apos;s own money</option><option value="TEAM">A teammate&apos;s own money</option><option value="BILL">Vendor bill (not paid yet)</option></select></label>
              <label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Teammate who paid</span><input name="paidfor" defaultValue={e.paid_for ?? ""} placeholder="If their own money" style={{ width: 150 }} /></label>
            </div>
            <div>
              <div className="soft" style={{ fontSize: 12.5, marginBottom: 6 }}>Split it across homes if it was for more than one. Leave the home blank for Lumina&apos;s own costs. Lines must add up to {usd(e.amount_minor)}.</div>
              <table className="lt"><thead><tr><th>Home</th><th className="num">Amount</th><th>Owner pays?</th><th>Work order</th><th>Note</th></tr></thead>
                <tbody>{rows.map((s: any, i) => (
                  <tr key={i}>
                    <td><select name={`home${i + 1}`} defaultValue={s?.property_id ?? ""} aria-label={`Home, line ${i + 1}`}><option value="">Lumina (business)</option>
                      {homes.map((h) => <option key={h.id} value={h.id}>{h.name}{h.model === "ARBITRAGE" ? " (Lumina's lease)" : h.model === "CUSTODIAL" ? "" : h.model ? " (co-host)" : " (not set up)"}</option>)}</select></td>
                    <td className="num"><input name={`amt${i + 1}`} defaultValue={s ? dollars(s.amount_minor) : ""} inputMode="decimal" aria-label={`Amount, line ${i + 1}`} style={{ width: 90, textAlign: "right" }} /></td>
                    <td><label className="soft" style={{ fontSize: 13, display: "inline-flex", gap: 4 }}><input type="checkbox" name={`bill${i + 1}`} defaultChecked={!!s?.owner_billable} /> Bill the owner</label></td>
                    <td><select name={`wo${i + 1}`} defaultValue={s?.work_order_id ?? ""} aria-label={`Work order, line ${i + 1}`}><option value="">None</option>{wos.map((w: any) => <option key={w.id} value={w.id}>#{w.number} {w.home}: {w.title}</option>)}</select></td>
                    <td><input name={`note${i + 1}`} defaultValue={s?.note ?? ""} aria-label={`Note, line ${i + 1}`} style={{ width: 140 }} /></td>
                  </tr>))}</tbody></table>
            </div>
            <input name="note" defaultValue={e.note ?? ""} placeholder="Note for the whole purchase (optional)" aria-label="Note" />
            <div className="sel-row">
              <button className="btn-dark" type="submit">Save</button>
              <label className="soft" style={{ fontSize: 13, display: "inline-flex", gap: 6, alignItems: "center" }}><input type="checkbox" name="remember" defaultChecked={!e.rule_id} /> Remember for this merchant</label>
            </div>
            <p className="soft" style={{ fontSize: 12.5, margin: 0 }}>Lines that are part of a work order are billed with the work order (labor + materials + markup) instead of on their own. {homes.some((h) => h.model === "ARBITRAGE") ? "Lumina's leased homes have no owner to bill." : ""}</p>
          </form>
        )}
      </Panel>

      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Receipt">
          {e.has_receipt ? (<p style={{ margin: "0 0 10px" }}><a className="btn-line" href={`/receipts/${e.receipt_id}`} target="_blank">Open the receipt</a></p>)
            : e.no_receipt_reason ? <p style={{ margin: "0 0 10px" }}>No receipt: {e.no_receipt_reason}</p>
            : <p className="soft" style={{ margin: "0 0 10px" }}>{BigInt(e.amount_minor) > 7500n || BigInt(e.amount_minor) < -7500n ? "Needed before approval (over $75)." : "Optional under $75."}</p>}
          {e.status !== "VOID" ? (<>
            <form action={receiptAction} style={{ display: "grid", gap: 8 }}>
              <input type="hidden" name="expense" value={e.id} />
              <ReceiptInput />
              {!e.has_receipt ? <input name="reason" placeholder="Or say why there isn't one" aria-label="Why there's no receipt" /> : null}
              <div><button className="btn-line" type="submit">{e.has_receipt ? "Replace" : "Save"}</button></div>
            </form>
            {!locked ? <div style={{ marginTop: 12 }}><ReceiptLink expenseId={e.id} /></div> : null}
          </>) : null}
        </Panel>

        <Panel title="Approve">
          {e.status === "APPROVED" ? <><p style={{ margin: 0 }}>Approved by {e.first_approved_by ? `${e.first_approved_by} and ${e.approved_by}` : e.approved_by}. {BigInt(e.billable_minor) ? `${usd(e.billable_minor)} is billed to owners (plus markup).` : "Lumina pays all of it."}</p>
            {e.paid_from === "BILL" || e.paid_from === "TEAM" ? <p style={{ margin: "8px 0 0" }}>{e.settled_on ? <>Marked paid {shortDay(e.settled_on)}{e.settled_ref ? ` (${e.settled_ref})` : ""} by {e.settled_by}.</> : <>Not paid yet. Mark it paid on <Link href={e.paid_from === "BILL" ? "/bills" : "/reimbursements"}>{e.paid_from === "BILL" ? "Bills" : "Reimbursements"}</Link> once the money has gone out.</>}</p> : null}</>
            : e.status === "VOID" ? <p style={{ margin: 0 }}>Voided by {e.voided_by}.</p>
            : (<form action={approveExpenseAction}><input type="hidden" name="expense" value={e.id} />
                <button className="btn-dark" type="submit" disabled={e.status !== "READY" && e.status !== "NEEDS_2ND"}>{e.status === "NEEDS_2ND" ? "Give the 2nd approval" : "Approve"}</button>
                <p className="soft" style={{ fontSize: 12.5, margin: "8px 0 0" }}>{e.status === "NEEDS_2ND" ? `${e.first_approved_by} approved it first. It's over the two-person amount, so a different person gives the second approval.` : e.status === "READY" ? "Approving posts it to the books and puts owner-billable lines on owners' statements with your markup." : e.status === "NEEDS_CODING" ? "Save what it was for first." : "Add the receipt first, or say why there isn't one."}</p></form>)}
          {e.status !== "VOID" ? (
            <details style={{ marginTop: 14 }}><summary className="soft" style={{ cursor: "pointer", fontSize: 13 }}>Void this purchase</summary>
              <form action={voidExpenseAction} className="sel-row" style={{ marginTop: 8 }}><input type="hidden" name="expense" value={e.id} />
                <input name="reason" placeholder="Why (duplicate, wrong card…)" required /><button className="btn-line" type="submit">Void</button></form>
              <p className="soft" style={{ fontSize: 12, margin: "6px 0 0" }}>Kept for the record. Any owner charge it made is reversed.</p></details>) : null}
        </Panel>
      </div>
    </div>
  </>);
}
