import Link from "next/link";
import { notFound } from "next/navigation";
import { cleaningRunPage } from "@/lib/payables";
import { addRunLineAction, approveRunAction, removeRunLineAction, runPaidAction, voidRunAction } from "@/lib/payables-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { RUN_STAGE as STAGE } from "@/lib/stages";

export const dynamic = "force-dynamic";

export default async function CleaningRunPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string }> }) {
  const { id } = await params; const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const d = await cleaningRunPage(id);
  if (!d) notFound();
  const r = d.run; const draft = d.stage === "DRAFT";
  return (<>
    <LedgerHeader eyebrow={<><Link href="/cleaning">Cleaner pay</Link> · <span className={`pill ${STAGE[d.stage]!.cls}`}>{STAGE[d.stage]!.label}</span></>} title={`Pay run #${r.number} · ${usd(d.total)}`}
      sub={<>{shortDay(r.from_d)} to {shortDay(r.to_d)} · started by {r.created_by}{r.first_approved_by ? ` · first approval ${r.first_approved_by}` : ""}{r.approved_by ? ` · approved by ${r.approved_by}` : ""}{r.settled_d ? ` · paid ${shortDay(r.settled_d)}${r.settled_ref ? ` (${r.settled_ref})` : ""}` : ""}</>} />
    <ActionNote msg={sp.msg} />
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.7fr) minmax(300px,1fr)", gap: 18, alignItems: "start" }}>
      <Panel title="Turnovers">
        {d.lines.length ? <table className="lt"><thead><tr><th>Cleaner</th><th>Date</th><th>Home</th><th>Stay</th><th className="num">Pay</th>{draft ? <th /> : null}</tr></thead>
          <tbody>{d.lines.map((l: any) => (
            <tr key={l.id}><td>{l.cleaner}</td><td className="soft">{shortDay(l.cleaned_on)}</td><td>{l.home}</td>
              <td className="soft">{l.reservation_id ? `Checkout${l.confirmation_code ? ` · ${l.confirmation_code}` : ""}` : l.note ?? "Added by hand"}</td><td className="num">{usd(l.amount_minor)}</td>
              {draft ? <td><form action={removeRunLineAction}><input type="hidden" name="run" value={r.id} /><input type="hidden" name="line" value={l.id} /><button className="linkish" type="submit">Take off</button></form></td> : null}</tr>))}</tbody></table>
          : <p className="soft" style={{ margin: 0 }}>No turnovers in these dates at homes with a rate.</p>}
        {draft ? <details style={{ marginTop: 14 }}><summary className="linkish">Add a line by hand (deep clean, missed turnover)</summary>
          <form action={addRunLineAction} style={{ display: "grid", gap: 8, marginTop: 10, maxWidth: 520 }}>
            <input type="hidden" name="run" value={r.id} />
            <div className="sel-row"><select name="home" required defaultValue="" aria-label="Home"><option value="" disabled>Which home…</option>{d.homes.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}</select>
              <input name="cleaner" placeholder="Cleaner" required aria-label="Cleaner" /></div>
            <div className="sel-row"><input name="on" type="date" required aria-label="Date" /><input name="amount" placeholder="$ amount" inputMode="decimal" required aria-label="Amount" style={{ width: 110 }} />
              <input name="note" placeholder="What for" aria-label="Note" style={{ flex: 1 }} /></div>
            <div><button className="btn-line" type="submit">Add line</button></div>
          </form></details> : null}
      </Panel>
      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Pay sheet">
          {d.cleaners.map((c) => <div key={c.cleaner} className="kv"><span>{c.cleaner} · {c.count} turnover{c.count === 1 ? "" : "s"}</span><b>{usd(c.total)}</b></div>)}
          <div className="kv"><span><b>Total</b></span><b>{usd(d.total)}</b></div>
        </Panel>
        <Panel title="Next step">
          {d.stage === "DRAFT" || d.stage === "NEEDS_2ND" ? (
            <form action={approveRunAction}><input type="hidden" name="run" value={r.id} />
              <button className="btn-dark" type="submit" disabled={!d.lines.length}>{d.stage === "NEEDS_2ND" ? "Give the 2nd approval" : "Approve"}</button>
              <p className="soft" style={{ fontSize: 12.5, margin: "8px 0 0" }}>{d.stage === "NEEDS_2ND" ? `${r.first_approved_by} approved first. A different person gives the second approval.` : "Approving books the cost. Lines can't change after that."}</p></form>
          ) : d.stage === "TO_PAY" ? (
            <form action={runPaidAction} style={{ display: "grid", gap: 8 }}><input type="hidden" name="run" value={r.id} />
              <div className="sel-row"><input name="on" type="date" defaultValue={d.today} max={d.today} required aria-label="Paid on" /><input name="ref" placeholder="How (Zelle, payroll)" aria-label="How" /></div>
              <div><button className="btn-dark" type="submit">Mark paid</button></div>
              <p className="soft" style={{ fontSize: 12.5, margin: 0 }}>Pay the cleaners as you usually do, then record it here.</p></form>
          ) : <p style={{ margin: 0 }}>{d.stage === "PAID" ? "Paid and booked." : `Voided by ${r.voided_by}.`}</p>}
          {d.stage !== "PAID" && d.stage !== "VOID" ? <details style={{ marginTop: 14 }}><summary className="soft" style={{ cursor: "pointer", fontSize: 13 }}>Void this pay run</summary>
            <form action={voidRunAction} style={{ marginTop: 8 }}><input type="hidden" name="run" value={r.id} /><button className="btn-line" type="submit">Void</button></form>
            <p className="soft" style={{ fontSize: 12, margin: "6px 0 0" }}>Its turnovers go back to the open list for a new run.</p></details> : null}
        </Panel>
      </div>
    </div>
  </>);
}
