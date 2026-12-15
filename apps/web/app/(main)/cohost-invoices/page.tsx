import Link from "next/link";
import { cohostPage } from "@/lib/payables";
import { createInvoiceAction } from "@/lib/payables-actions";
import { usd, shortDay } from "@/lib/format";
import { month, shiftMonth } from "@/lib/ledger";
import { INVOICE_STAGE } from "@/lib/stages";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function CohostInvoicesPage({ searchParams }: { searchParams: Promise<{ msg?: string; m?: string }> }) {
  const sp = await searchParams;
  const m = month(sp.m);
  const head = <LedgerHeader eyebrow="Co-host invoices" title="Bill co-hosted owners for what they owe."
    sub="At co-hosted homes the booking money goes to the owner, so repairs, supplies and work orders Lumina paid for are invoiced to them. Lumina's commission is added only at homes where Lumina invoices it instead of the booking site splitting the payout. Nothing is emailed from here." />;
  const d = await cohostPage(m.key);
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const unpaid = d.invoices.filter((i: any) => i.stage === "SENT" || i.stage === "DRAFT");
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="stats" style={{ gridTemplateColumns: "repeat(3, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Ready to invoice · {m.short}</div><div className="stat-value">{usd(d.open.reduce((a, o) => a + o.total, 0n))}</div><div className="stat-note">{d.open.length} owner{d.open.length === 1 ? "" : "s"}</div></div>
      <div className="stat"><div className="stat-label">Invoiced, not paid</div><div className="stat-value">{usd(unpaid.reduce((a: bigint, i: any) => a + BigInt(i.total_minor), 0n))}</div><div className="stat-note">{unpaid.length} invoice{unpaid.length === 1 ? "" : "s"}</div></div>
      <div className="stat"><div className="stat-label">Co-hosted homes</div><div className="stat-value">{d.homes.length}</div><div className="stat-note">{d.homes.map((h: any) => h.home).join(", ") || "None"}</div></div>
    </div>
    <div className="sel-row" style={{ marginBottom: 14 }}>
      <nav className="tabs" aria-label="Month">
        <Link className="tab" href={`/cohost-invoices?m=${shiftMonth(m.key, -1)}`}>‹ {month(shiftMonth(m.key, -1)).short}</Link>
        <span className="tab on">{m.label}</span>
        <Link className="tab" href={`/cohost-invoices?m=${shiftMonth(m.key, 1)}`}>{month(shiftMonth(m.key, 1)).short} ›</Link>
      </nav>
    </div>
    <Panel className="mb" title={`Ready to invoice for ${m.label}`}>
      {d.open.length ? d.open.map((o) => (
        <div key={`${o.propertyId}|${o.partyId}`} style={{ borderBottom: "1px solid var(--line)", padding: "10px 0" }}>
          <div className="sel-row" style={{ justifyContent: "space-between" }}>
            <div><b>{o.owner}</b> · {o.home}<div className="soft" style={{ fontSize: 12.5 }}>{o.model === "NON_CUSTODIAL_INVOICE" ? "Commission invoiced by Lumina" : "Booking site splits the payout; charges only"}</div></div>
            <form action={createInvoiceAction} className="sel-row"><input type="hidden" name="month" value={m.key} /><input type="hidden" name="home" value={o.propertyId} /><input type="hidden" name="owner" value={o.partyId} />
              <b>{usd(o.total)}</b><button className="btn-dark" type="submit">Make invoice</button></form>
          </div>
          <table className="lt" style={{ marginTop: 6 }}><tbody>{o.lines.map((l) => <tr key={`${l.kind}${l.ref}`}><td className="soft" style={{ width: 80 }}>{shortDay(l.on)}</td><td>{l.description}</td><td className="num">{usd(l.amountMinor)}</td></tr>)}</tbody></table>
        </div>)) : <p className="soft" style={{ margin: 0 }}>Nothing open for {m.label}. Owner charges at co-hosted homes show up here (add them on <Link href="/expenses">Expenses</Link>, <Link href="/work-orders">Work orders</Link> or <Link href="/charges">Owner charges</Link>).</p>}
    </Panel>
    <Panel title="Invoices">
      {d.invoices.length ? <table className="lt"><thead><tr><th>#</th><th>Owner</th><th>Home</th><th>Month</th><th className="num">Total</th><th>Status</th></tr></thead>
        <tbody>{d.invoices.map((i: any) => (
          <tr key={i.id} style={i.stage === "VOID" ? { opacity: .5 } : undefined}><td><Link href={`/cohost-invoices/${i.id}`}>#{i.number}</Link></td><td>{i.owner}</td><td>{i.home}</td>
            <td>{month(i.month.slice(0, 7)).label}</td><td className="num"><b>{usd(i.total_minor)}</b></td>
            <td><span className={`pill ${INVOICE_STAGE[i.stage]!.cls}`}>{INVOICE_STAGE[i.stage]!.label}</span></td></tr>))}</tbody></table>
        : <p className="soft" style={{ margin: 0 }}>No invoices yet.</p>}
    </Panel>
  </>);
}
