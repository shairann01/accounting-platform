import Link from "next/link";
import { notFound } from "next/navigation";
import { cohostInvoicePage } from "@/lib/payables";
import { invoicePaidAction, invoiceSentAction, voidInvoiceAction } from "@/lib/payables-actions";
import { usd, shortDay } from "@/lib/format";
import { month } from "@/lib/ledger";
import { INVOICE_STAGE } from "@/lib/stages";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { PrintButton } from "./print-button";

export const dynamic = "force-dynamic";

export default async function CohostInvoicePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string }> }) {
  const { id } = await params; const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const d = await cohostInvoicePage(id);
  if (!d) notFound();
  const i = d.i; const lines = i.lines as Array<{ kind: string; on: string; description: string; amountMinor: string }>;
  return (<>
    <div className="no-print">
      <LedgerHeader eyebrow={<><Link href="/cohost-invoices">Co-host invoices</Link> · <span className={`pill ${INVOICE_STAGE[i.stage]!.cls}`}>{INVOICE_STAGE[i.stage]!.label}</span></>}
        title={`Invoice #${i.number} · ${usd(i.total_minor)}`} sub={<>Made by {i.created_by}{i.sent_by ? ` · sent (recorded by ${i.sent_by})` : ""}{i.settled_on ? ` · paid ${shortDay(i.settled_on)}${i.settled_ref ? ` (${i.settled_ref})` : ""}` : ""}</>} right={<PrintButton />} />
      <ActionNote msg={sp.msg} />
    </div>
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.6fr) minmax(280px,1fr)", gap: 18, alignItems: "start" }}>
      <section className="panel invoice-sheet">
        <div className="sel-row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
          <div><div className="wm-name" style={{ fontSize: 22 }}>Lumina</div>{/to be confirmed/i.test(d.from) ? null : <div className="soft" style={{ fontSize: 13 }}>{d.from}</div>}</div>
          <div style={{ textAlign: "right" }}><div className="eyebrow">Invoice</div><div style={{ fontSize: 20, fontWeight: 700 }}>#{i.number}</div><div className="soft" style={{ fontSize: 13 }}>{shortDay(String(i.created_at.toISOString?.() ?? i.created_at))}</div></div>
        </div>
        <div style={{ margin: "22px 0 14px" }}><div className="soft" style={{ fontSize: 12.5 }}>Bill to</div><b>{String(i.owner).replace(/\s+/g, " ")}</b><div>{i.home} · {month(i.month.slice(0, 7)).label}</div></div>
        <table className="lt"><thead><tr><th>Date</th><th>For</th><th className="num">Amount</th></tr></thead>
          <tbody>{lines.map((l, n) => <tr key={n}><td className="soft">{shortDay(l.on)}</td><td>{l.description}{l.kind === "COMMISSION" ? <span className="soft"> · management commission</span> : null}</td><td className="num">{usd(l.amountMinor)}</td></tr>)}</tbody></table>
        <div className="kv" style={{ marginTop: 10 }}><span><b>Total due</b></span><b style={{ fontSize: 18 }}>{usd(i.total_minor)}</b></div>
        <p className="soft" style={{ fontSize: 12.5, marginTop: 16 }}>Receipts for each line are available on request. Thank you.</p>
      </section>
      <div className="no-print" style={{ display: "grid", gap: 18 }}>
        <Panel title="Next step">
          {i.stage === "DRAFT" ? (<>
            <p style={{ margin: "0 0 10px" }}>Print it or save it as a PDF and send it to the owner the way you usually do. Then record that it went out.</p>
            <form action={invoiceSentAction}><input type="hidden" name="invoice" value={i.id} /><button className="btn-dark" type="submit">Mark sent</button></form></>) : null}
          {i.stage === "DRAFT" || i.stage === "SENT" ? (
            <form action={invoicePaidAction} style={{ display: "grid", gap: 8, marginTop: 14 }}><input type="hidden" name="invoice" value={i.id} />
              <div className="soft" style={{ fontSize: 12.5 }}>When the owner pays:</div>
              <div className="sel-row"><input name="on" type="date" defaultValue={d.today} max={d.today} required aria-label="Paid on" /><input name="ref" placeholder="How (check #, Zelle)" aria-label="How" /></div>
              <div><button className="btn-line" type="submit">Mark paid</button></div></form>) : <p style={{ margin: 0 }}>{i.stage === "PAID" ? "Paid and booked." : "Voided."}</p>}
          {i.stage === "DRAFT" || i.stage === "SENT" ? <details style={{ marginTop: 14 }}><summary className="soft" style={{ cursor: "pointer", fontSize: 13 }}>Void this invoice</summary>
            <form action={voidInvoiceAction} style={{ marginTop: 8 }}><input type="hidden" name="invoice" value={i.id} /><button className="btn-line" type="submit">Void</button></form>
            <p className="soft" style={{ fontSize: 12, margin: "6px 0 0" }}>Its lines go back to the open list. The owner charges themselves stay.</p></details> : null}
        </Panel>
      </div>
    </div>
  </>);
}
