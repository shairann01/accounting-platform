import Link from "next/link";
import { notFound } from "next/navigation";
import { workOrderPage } from "@/lib/spend";
import { postWorkOrderAction, updateWorkOrderAction, voidWorkOrderAction } from "@/lib/spend-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";

export const dynamic = "force-dynamic";

export default async function WorkOrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const d = await workOrderPage(id);
  if (!d) notFound();
  const { w, materials, charge, preview, pending } = d;
  const changed = charge && BigInt(charge.total_minor) !== preview.total;
  return (<>
    <LedgerHeader eyebrow={<><Link href="/work-orders">Work orders</Link> · #{w.number}</>} title={w.title}
      sub={<>{w.home}{w.done_on ? ` · done ${shortDay(w.done_on)}` : " · not done yet"}{w.done_by ? ` by ${w.done_by}` : ""} · opened by {w.created_by}{w.voided_at ? ` · voided by ${w.voided_by}` : ""}</>} />
    <ActionNote msg={sp.msg} />
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.5fr) minmax(300px,1fr)", gap: 18, alignItems: "start" }}>
      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Owner charge">
          <div className="kv"><span>Labor {w.labor_minutes ? `(${(w.labor_minutes / 60).toFixed(2).replace(/\.?0+$/, "")} h at ${usd(w.labor_rate_minor)}/h)` : ""}</span><span className="num">{usd(preview.labor)}</span></div>
          <div className="kv"><span>Materials (approved)</span><span className="num">{usd(preview.cost)}</span></div>
          <div className="kv"><span>Markup on materials ({preview.markupBps / 100}%)</span><span className="num">{usd(preview.markup)}</span></div>
          <div className="kv"><b>Owner pays</b><b className="num">{usd(preview.total)}</b></div>
          <div style={{ marginTop: 12 }}>
            {w.voided_at ? <p className="soft" style={{ margin: 0 }}>Voided.</p> : charge && !changed ? (
              <p style={{ margin: 0 }}><span className="pill ok">Billed {usd(charge.total_minor)} on {shortDay(charge.charge_on)}</span> <Link href={`/statements?h=${w.property_id}`}>See the statement</Link></p>
            ) : (
              <form action={postWorkOrderAction}><input type="hidden" name="wo" value={w.id} />
                <button className="btn-dark" type="submit" disabled={!w.done_on || pending > 0 || preview.total <= 0n}>{changed ? `Bill again (${usd(preview.total)}, replaces ${usd(charge!.total_minor)})` : `Bill the owner ${usd(preview.total)}`}</button>
                <p className="soft" style={{ fontSize: 12.5, margin: "8px 0 0" }}>{!w.done_on ? "Add the date the work was done first." : pending ? `${pending} purchase${pending > 1 ? "s" : ""} for this job still need approval on Expenses.` : "It goes on the owner's statement as one line. Nothing is paid or sent to Guesty."}</p>
              </form>)}
          </div>
        </Panel>
        <Panel title="Materials" right={`${materials.length}`}>
          {materials.length ? (
            <table className="lt"><thead><tr><th>Date</th><th>From</th><th className="num">Amount</th><th>Receipt</th><th>Status</th></tr></thead>
              <tbody>{materials.map((m: any) => (
                <tr key={`${m.expense_id}:${m.line_no}`}><td className="soft">{shortDay(m.spent_on)}</td><td><Link href={`/expenses/${m.expense_id}`}>{m.vendor ?? m.merchant}</Link></td>
                  <td className="num">{usd(m.amount_minor)}</td><td>{m.receipt_id ? <a href={`/receipts/${m.receipt_id}`} target="_blank">View</a> : <span className="soft">–</span>}</td>
                  <td>{m.approved_at ? (m.owner_billable ? <span className="pill ok">Approved</span> : <span className="pill">Lumina pays</span>) : <span className="pill warn">Waiting</span>}</td></tr>))}</tbody></table>
          ) : <p className="soft" style={{ margin: 0 }}>No materials yet. On a purchase in <Link href="/expenses">Expenses</Link>, pick this work order on its line.</p>}
        </Panel>
      </div>
      {!w.voided_at ? (
        <Panel title="Details">
          <form action={updateWorkOrderAction} style={{ display: "grid", gap: 10 }}>
            <input type="hidden" name="wo" value={w.id} />
            <input name="title" defaultValue={w.title} required aria-label="Job" />
            <div className="sel-row"><label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Done on</span><input name="done" type="date" defaultValue={w.done_on ?? ""} /></label>
              <label style={{ display: "grid", gap: 4, flex: 1 }}><span className="soft" style={{ fontSize: 12.5 }}>Done by</span><input name="doneBy" defaultValue={w.done_by ?? ""} /></label></div>
            <div className="sel-row"><label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Hours</span><input name="hours" defaultValue={w.labor_minutes ? (w.labor_minutes / 60).toString() : ""} inputMode="decimal" style={{ width: 80 }} /></label>
              <label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Rate per hour</span><input name="rate" defaultValue={BigInt(w.labor_rate_minor) ? (Number(w.labor_rate_minor) / 100).toFixed(2) : ""} inputMode="decimal" style={{ width: 100 }} /></label></div>
            <input name="note" defaultValue={w.note ?? ""} placeholder="Note" aria-label="Note" />
            <div><button className="btn-line" type="submit">Save</button></div>
          </form>
          <details style={{ marginTop: 14 }}><summary className="soft" style={{ cursor: "pointer", fontSize: 13 }}>Void this work order</summary>
            <form action={voidWorkOrderAction} style={{ marginTop: 8 }}><input type="hidden" name="wo" value={w.id} /><button className="btn-line" type="submit">Void{charge ? " and reverse its charge" : ""}</button></form></details>
        </Panel>) : null}
    </div>
  </>);
}
