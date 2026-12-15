import Link from "next/link";
import { workOrdersPage } from "@/lib/spend";
import { createWorkOrderAction } from "@/lib/spend-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function WorkOrdersPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Work orders" title="Jobs, billed to the owner once."
    sub="A work order is a job at a home: the time it took plus the materials bought for it. When it's done, bill it and the owner sees one line on their statement with labor, materials and your markup." />;
  const d = await workOrdersPage();
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const open = d.rows.filter((w: any) => !w.voided_at && !w.charge_id);
  const billed = d.rows.filter((w: any) => !w.voided_at && w.charge_id);
  const voided = d.rows.filter((w: any) => w.voided_at);
  const table = (rows: any[]) => (
    <table className="lt"><thead><tr><th>#</th><th>Job</th><th>Home</th><th>Done</th><th className="num">Labor</th><th className="num">Materials</th><th className="num">Billed</th></tr></thead>
      <tbody>{rows.map((w) => (
        <tr key={w.id}><td><Link href={`/work-orders/${w.id}`}>#{w.number}</Link></td><td><Link href={`/work-orders/${w.id}`}><b>{w.title}</b></Link>{w.done_by ? <div className="soft" style={{ fontSize: 12 }}>{w.done_by}</div> : null}</td>
          <td>{w.home}</td><td className="soft">{w.done_on ? shortDay(w.done_on) : "Not yet"}</td>
          <td className="num">{w.labor_minutes ? `${(w.labor_minutes / 60).toFixed(2).replace(/\.?0+$/, "")} h` : <span className="soft">–</span>}</td>
          <td className="num">{w.materials ? `${usd(w.materials_minor)} (${w.materials})` : <span className="soft">–</span>}</td>
          <td className="num">{w.charge_id ? usd(w.charged_minor) : w.voided_at ? <span className="soft">Voided</span> : <span className="pill warn">Not yet</span>}</td></tr>))}</tbody></table>
  );
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.7fr) minmax(320px,1fr)", gap: 18, alignItems: "start" }}>
      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Open" right={`${open.length}`}>{open.length ? table(open) : <p className="soft" style={{ margin: 0 }}>No open jobs.</p>}</Panel>
        {billed.length ? <Panel title="Billed" right={`${billed.length}`}>{table(billed)}</Panel> : null}
        {voided.length ? <details><summary className="soft" style={{ cursor: "pointer" }}>{voided.length} voided</summary><Panel title="Voided">{table(voided)}</Panel></details> : null}
      </div>
      <Panel title="New work order">
        <form action={createWorkOrderAction} style={{ display: "grid", gap: 10 }}>
          <select name="home" required defaultValue="" aria-label="Home"><option value="" disabled>Which home…</option>{d.homes.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}</select>
          <input name="title" placeholder="The job, e.g. Replace garbage disposal" required aria-label="Job" />
          <div className="sel-row"><label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Done on</span><input name="done" type="date" /></label>
            <label style={{ display: "grid", gap: 4, flex: 1 }}><span className="soft" style={{ fontSize: 12.5 }}>Done by</span><input name="doneBy" placeholder="Name" /></label></div>
          <div className="sel-row"><label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Hours</span><input name="hours" inputMode="decimal" placeholder="1.5" style={{ width: 80 }} /></label>
            <label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Rate per hour</span><input name="rate" inputMode="decimal" placeholder="$65" style={{ width: 100 }} /></label></div>
          <input name="note" placeholder="Note (optional)" aria-label="Note" />
          <div><button className="btn-dark" type="submit">Open work order</button></div>
        </form>
        <p className="soft" style={{ fontSize: 12.5, margin: "10px 0 0" }}>Then link the materials: on each purchase in Expenses, pick this work order on the line for it. Lumina&apos;s leased homes aren&apos;t listed; there&apos;s no owner to bill.</p>
      </Panel>
    </div>
  </>);
}
