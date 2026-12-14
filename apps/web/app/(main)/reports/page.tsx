import Link from "next/link";
import { reportData, month, shiftMonth, todayKey } from "@/lib/ledger";
import { usd0 } from "@/lib/format";
import { LedgerHeader, Panel, Thumb } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export default async function ReportsPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const sp = await searchParams;
  const cur = todayKey().slice(0, 7);
  const to = sp.to && /^\d{4}-\d{2}$/.test(sp.to) ? sp.to : cur;
  const from = sp.from && /^\d{4}-\d{2}$/.test(sp.from) ? sp.from : shiftMonth(to, -2);
  const d = await reportData(from <= to ? from : to, to);
  const head = <LedgerHeader eyebrow="Reports" title="Every home, every month." sub="Profit by home and revenue by month, worked out from the bookings. Expenses join when Ramp is connected." />;
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const opts = Array.from({ length: 14 }, (_, i) => month(shiftMonth(cur, 1 - i)));
  const tot = d.homes.reduce((s, h) => ({ gross: s.gross + h.gross, taxes: s.taxes + h.taxes, fees: s.fees + h.channelFees, lumina: s.lumina + h.lumina, owner: s.owner + h.owner, nights: s.nights + h.nights }), { gross: 0n, taxes: 0n, fees: 0n, lumina: 0n, owner: 0n, nights: 0 });
  const max = d.months.reduce((m, x) => (x.gross > m ? x.gross : m), 1n);
  return (<>
    {head}
    <form className="sel-row" action="/reports">
      <select name="from" defaultValue={d.a.key} aria-label="From">{opts.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}</select>
      <span className="muted">to</span>
      <select name="to" defaultValue={d.b.key} aria-label="To">{opts.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}</select>
      <button className="btn-light" type="submit">Show</button>
      {d.dataFrom ? <span className="ghost-note">Bookings in Ledger run from {d.dataFrom} to {d.dataTo}.</span> : null}
    </form>
    <Panel title="Revenue by month">
      <table className="lt">
        <thead><tr><th>Month</th><th></th><th className="num">Stays</th><th className="num">Nights</th><th className="num">Gross</th><th className="num">Lumina</th><th className="num">Owners</th></tr></thead>
        <tbody>{d.months.map((m) => (
          <tr key={m.key}><td><b>{m.label}</b></td>
            <td style={{ width: "28%" }}><div className="bar" style={{ margin: 0 }}><i style={{ width: `${Number((m.gross * 100n) / max)}%`, background: "#C8AE78" }} /></div></td>
            <td className="num soft">{m.stays}</td><td className="num soft">{m.nights}</td><td className="num">{usd0(m.gross)}</td><td className="num soft">{usd0(m.lumina)}</td><td className="num"><b>{usd0(m.owner)}</b></td></tr>))}</tbody>
      </table>
    </Panel>
    <Panel title="Profit by home" right={`${d.homes.length} homes`}>
      <div style={{ overflowX: "auto" }}><table className="lt">
        <thead><tr><th>Home</th><th className="num">Stays</th><th className="num">Nights</th><th className="num">Gross</th><th className="num">Taxes</th><th className="num">Channel fees</th><th className="num">Lumina</th><th className="num">To owner</th></tr></thead>
        <tbody>{d.homes.map((h) => (
          <tr key={h.propertyId}><td><Link href={`/properties/${h.propertyId}`} className="homecell" style={{ color: "inherit" }}><Thumb url={h.photoUrl} />{h.home}</Link></td>
            <td className="num soft">{h.stays}</td><td className="num soft">{h.nights}</td><td className="num">{usd0(h.gross)}</td><td className="num soft">{usd0(h.taxes)}</td>
            <td className="num soft">{h.model === "ARBITRAGE" ? "–" : usd0(h.channelFees)}</td><td className="num">{usd0(h.lumina)}</td><td className="num"><b>{h.model === "ARBITRAGE" ? "–" : usd0(h.owner)}</b></td></tr>))}</tbody>
        <tfoot><tr><td>Total</td><td /><td className="num">{tot.nights}</td><td className="num">{usd0(tot.gross)}</td><td className="num">{usd0(tot.taxes)}</td><td className="num">{usd0(tot.fees)}</td><td className="num">{usd0(tot.lumina)}</td><td className="num">{usd0(tot.owner)}</td></tr></tfoot>
      </table></div>
    </Panel>
  </>);
}
