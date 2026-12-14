import { taxData, todayKey } from "@/lib/ledger";
import { usd } from "@/lib/format";
import { LedgerHeader, Panel, Thumb } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export default async function TaxesPage({ searchParams }: { searchParams: Promise<{ y?: string }> }) {
  const sp = await searchParams;
  const year = Number(sp.y) || Number(todayKey().slice(0, 4));
  const d = await taxData(year);
  const head = <LedgerHeader eyebrow="Taxes & 1099" title="Lodging taxes and 1099s, ready to file." sub="Occupancy tax collected per home and month, what Airbnb already paid for you, and who gets a 1099. You still file; Ledger hands you the numbers." />;
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const total = d.homes.reduce((s, h) => s + h.taxes, 0n);
  const months = MONTHS.map((_, i) => `${year}-${String(i + 1).padStart(2, "0")}`).filter((k) => k <= todayKey().slice(0, 7));
  const showMonths = months.slice(-4);
  const over600 = d.owners.filter((o) => o.amount >= 60000n);
  return (<>
    {head}
    <div className="cols-main">
      <Panel title={`Occupancy tax collected · ${year}`} right={`${usd(total)} total`}>
        <div style={{ overflowX: "auto" }}><table className="lt">
          <thead><tr><th>Home</th><th>City</th>{showMonths.map((k) => <th key={k} className="num">{MONTHS[Number(k.slice(5)) - 1]}</th>)}<th className="num">Year</th></tr></thead>
          <tbody>{d.homes.filter((h) => h.taxes !== 0n).map((h) => (
            <tr key={h.home}><td><span className="homecell"><Thumb url={h.photoUrl} />{h.home}</span></td><td className="soft">{[h.city, h.state].filter(Boolean).join(", ")}</td>
              {showMonths.map((k) => <td key={k} className="num soft">{h.byMonth.get(k) ? usd(h.byMonth.get(k)!) : "–"}</td>)}<td className="num"><b>{usd(h.taxes)}</b></td></tr>))}</tbody>
        </table></div>
        {d.homes.every((h) => h.taxes === 0n) ? <p className="muted">No tax collected through Guesty in {year} yet.</p> : null}
        <p className="ghost-note" style={{ margin: "12px 0 0" }}>Tax that Guesty collected in the guest's payment, by check-out month. Rates and due dates per city are next on the list.</p>
      </Panel>
      <div className="stack">
        <Panel title="Paid by Airbnb for you">
          {d.remitted.length === 0 ? <p className="muted" style={{ margin: 0 }}>Shows once an Airbnb file with remitted tax is added.</p> :
            d.remitted.slice(0, 8).map((r: any) => <div className="legend-row" key={r.home}><span>{r.home}</span><b>{usd(r.amt)}</b></div>)}
          <p className="ghost-note" style={{ margin: "10px 0 0" }}>Airbnb files these itself, so they're left out of what you owe.</p>
        </Panel>
        <Panel title={`1099s for ${year}`} right={`${over600.length} owners`}>
          <p style={{ margin: "0 0 10px" }}>Owners paid $600 or more in rent get a 1099-MISC by January 31. Preview from the bookings Ledger has:</p>
          {over600.slice(0, 10).map((o) => <div className="legend-row" key={o.id}><span>{o.name}<small className="muted" style={{ display: "block", fontSize: 12 }}>{o.homes.join(", ")}</small></span><b>{usd(o.amount)}</b></div>)}
          <p className="ghost-note" style={{ margin: "10px 0 0" }}>Final 1099 numbers come from the January books onward; owner tax IDs are collected in the owner app.</p>
        </Panel>
      </div>
    </div>
  </>);
}
