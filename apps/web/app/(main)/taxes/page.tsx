import { taxData, taxCalendar, todayKey, type TaxCalendarRow } from "@/lib/ledger";
import { usd, shortDay } from "@/lib/format";
import { LedgerHeader, Panel, Thumb } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export default async function TaxesPage({ searchParams }: { searchParams: Promise<{ y?: string }> }) {
  const sp = await searchParams;
  const year = Number(sp.y) || Number(todayKey().slice(0, 4));
  const [d, cal] = await Promise.all([taxData(year), taxCalendar()]);
  const head = <LedgerHeader eyebrow="Taxes & 1099" title="Lodging taxes and 1099s, ready to file." sub="Occupancy tax collected per home and month, what Airbnb already paid for you, and who gets a 1099. You still file; Ledger hands you the numbers." />;
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const total = d.homes.reduce((s, h) => s + h.taxes, 0n);
  const months = MONTHS.map((_, i) => `${year}-${String(i + 1).padStart(2, "0")}`).filter((k) => k <= todayKey().slice(0, 7));
  const showMonths = months.slice(-4);
  const over600 = d.owners.filter((o) => o.amount >= 60000n);
  return (<>
    {head}
    {cal ? <div style={{ marginBottom: 18 }}><TaxCalendar rows={cal} /></div> : null}
    <div className="cols-main">
      <Panel title={`Occupancy tax collected · ${year}`} right={`${usd(total)} total`}>
        <div style={{ overflowX: "auto" }}><table className="lt">
          <thead><tr><th>Home</th><th>City</th>{showMonths.map((k) => <th key={k} className="num">{MONTHS[Number(k.slice(5)) - 1]}</th>)}<th className="num">Year</th></tr></thead>
          <tbody>{d.homes.filter((h) => h.taxes !== 0n).map((h) => (
            <tr key={h.home}><td><span className="homecell"><Thumb url={h.photoUrl} />{h.home}</span></td><td className="soft">{[h.city, h.state].filter(Boolean).join(", ")}</td>
              {showMonths.map((k) => <td key={k} className="num soft">{h.byMonth.get(k) ? usd(h.byMonth.get(k)!) : "–"}</td>)}<td className="num"><b>{usd(h.taxes)}</b></td></tr>))}</tbody>
        </table></div>
        {d.homes.every((h) => h.taxes === 0n) ? <p className="muted">No tax collected through Guesty in {year} yet.</p> : null}
        <p className="ghost-note" style={{ margin: "12px 0 0" }}>Tax that Guesty collected in the guest's payment, by check-out month. Rates and due dates per city are in the filing calendar above.</p>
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

function dueText(r: TaxCalendarRow) {
  if (!r.period) return <span className="soft">–</span>;
  const d = r.daysLeft ?? 0;
  const tone = d <= 7 ? "bad" : d <= 21 ? "warn" : "ok";
  return <span><b>{shortDay(r.period.due)}</b><small className={`pill ${tone}`} style={{ marginLeft: 8 }}>{d === 0 ? "today" : `${d} days`}</small>{r.j && !r.j.dueConfirmed ? <small className="muted" style={{ display: "block", fontSize: 12 }}>due day to confirm</small> : null}</span>;
}

function TaxCalendar({ rows }: { rows: TaxCalendarRow[] }) {
  const lumina = rows.filter((r) => r.j?.files !== "Owner");
  const next = lumina.find((r) => r.period);
  const toCheck = rows.filter((r) => r.j?.files !== "Owner").filter((r) => !r.j || !r.j.confirmed || r.j.ratePct == null).length;
  return (
    <Panel title="Filing calendar" right={next?.period ? `Next: ${next.label.split(" ")[0]} ${shortDay(next.period.due)}` : undefined}>
      <p style={{ margin: "0 0 12px" }}>Each place your homes pay lodging tax, its rate, who files, and the next return due. Ledger adds up the tax guests paid for that period; you still file.{toCheck ? ` ${toCheck} ${toCheck === 1 ? "place needs" : "places need"} a quick check before the first filing (marked Check).` : ""}</p>
      <div style={{ overflowX: "auto" }}><table className="lt">
        <thead><tr><th>Where</th><th>Homes</th><th className="num">Rate</th><th>Who files</th><th>Next return</th><th>Due</th><th className="num">Tax collected</th><th className="num">At the rate</th><th></th></tr></thead>
        <tbody>{rows.map((r) => {
          const gap = r.expected != null ? r.collected - r.expected : null;
          const off = !r.airbnbRemits && gap != null && r.expected! > 0n && (gap < 0n ? -gap : gap) * 20n > r.expected!;
          return (
            <tr key={r.j?.id ?? r.label}>
              <td><b>{r.label}</b>{r.j?.note ? <small className="muted" style={{ display: "block", fontSize: 12, maxWidth: 340 }}>{r.j.note}</small> : null}</td>
              <td className="soft">{r.homes.join(", ")}</td>
              <td className="num">{r.j?.ratePct != null ? `${r.j.ratePct}%` : "–"}</td>
              <td>{r.j?.files ?? "Lumina"}{r.j?.platformCollects ? <small className="muted" style={{ display: "block", fontSize: 12 }}>Airbnb and Vrbo collect</small> : null}</td>
              <td className="soft">{r.j?.frequency ? `${r.period?.label ?? ""}` : r.j?.files === "Owner" ? "Owner's return" : "Not set up"}{r.j?.frequency ? <small className="muted" style={{ display: "block", fontSize: 12 }}>{r.j.frequency}</small> : null}</td>
              <td>{dueText(r)}</td>
              <td className="num">{r.period ? usd(r.collected) : "–"}</td>
              <td className="num">{r.expected != null ? <span style={off ? { color: "var(--warn)", fontWeight: 600 } : undefined}>{usd(r.expected)}</span> : <span className="soft">–</span>}{off ? <small className="muted" style={{ display: "block", fontSize: 12 }}>{gap! < 0n ? "collected less" : "collected more"}</small> : r.airbnbRemits && r.expected != null ? <small className="muted" style={{ display: "block", fontSize: 12 }}>Airbnb pays part itself</small> : null}</td>
              <td>{r.j?.files === "Owner" ? <span className="pill ghost">Owner</span> : !r.j || !r.j.confirmed || r.j.ratePct == null ? <span className="pill warn">Check</span> : <span className="pill ok">Set</span>}{r.j?.source ? <a href={r.j.source} target="_blank" rel="noreferrer" style={{ display: "block", fontSize: 12, marginTop: 4 }}>Source</a> : null}</td>
            </tr>);
        })}</tbody>
      </table></div>
      <p className="ghost-note" style={{ margin: "12px 0 0" }}>"At the rate" is rent and fees for stays checking out in that period times the rate, so you can spot a listing that's charging guests the wrong tax. Rates were looked up on Dec 14, 2026 from the linked pages.</p>
    </Panel>);
}
