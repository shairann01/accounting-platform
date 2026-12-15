import type { ReactNode } from "react";
import Link from "next/link";
import { statementHomes, statementData, month, shiftMonth, todayKey } from "@/lib/ledger";
import { usd, usd0, usdK, range } from "@/lib/format";
import { LedgerHeader, photoBg } from "@/components/ledger-ui";
import { WaitingForGuesty, Empty } from "@/components/ui";

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

/** Plain-English "why this number", from the bookings only (no AI): change vs last month, nights and nightly rate. */
function why(cur: any[], prev: any[], prevLabel: string, hadEarlier: boolean) {
  const a = sum(cur.map((s) => s.ownerNet)), b = sum(prev.map((s) => s.ownerNet));
  const na = cur.reduce((n, s) => n + s.nights, 0), nb = prev.reduce((n, s) => n + s.nights, 0);
  const ra = na ? sum(cur.map((s) => s.ownerGross)) / BigInt(na) : 0n, rb = nb ? sum(prev.map((s) => s.ownerGross)) / BigInt(nb) : 0n;
  if (!cur.length) return <>No stays check out this month yet, so there is nothing to pay. Upcoming stays will show here as guests check out.</>;
  if (!prev.length && hadEarlier) return <>No stays checked out in {prevLabel}, so there's nothing to compare against. This month: {cur.length} {cur.length === 1 ? "stay" : "stays"} and {na} nights at an average of {usd0(ra)} a night.</>;
  if (!prev.length) return <>This is the first month with stays in Ledger: {cur.length} {cur.length === 1 ? "stay" : "stays"} and {na} nights at an average of {usd0(ra)} a night.</>;
  const diff = a - b;
  const nd = na - nb, rd = ra - rb;
  return (<>You earned <b>{usd0(diff < 0n ? -diff : diff)} {diff >= 0n ? "more" : "less"}</b> than {prevLabel}.{" "}
    {nd === 0 ? "The same number of nights were booked" : `${Math.abs(nd)} ${nd > 0 ? "more" : "fewer"} ${Math.abs(nd) === 1 ? "night was" : "nights were"} booked`}
    {rb ? <> and the average nightly rate {rd === 0n ? "held steady" : <>{rd > 0n ? "rose" : "fell"} {usd0(rd < 0n ? -rd : rd)}</>}</> : null}.</>);
}

export default async function StatementsPage({ searchParams }: { searchParams: Promise<{ h?: string; m?: string }> }) {
  const sp = await searchParams;
  const homes = await statementHomes();
  const head = (r?: ReactNode) => <LedgerHeader eyebrow="Statements" title="Statements owners actually understand." sub="Built from the bookings, branded as Lumina, explained in plain English." right={r} />;
  if (!homes.length) return (<>{head()}<WaitingForGuesty /></>);
  const pick = homes.find((h: any) => h.id === sp.h) ?? homes.find((h: any) => h.model === "CUSTODIAL") ?? homes[0];
  const d = await statementData(pick.id, sp.m);
  if (!d) return (<>{head()}<Empty title="Home not found" /></>);
  const { p, m, cur, prev, months, owners, model, next, nextMoney, ytd } = d;
  const charged = sum(d.charges.map((c: any) => BigInt(c.total_minor)));
  const payout = sum(cur.map((s) => s.ownerNet)) - (model === "CUSTODIAL" ? charged : 0n);
  const gross = sum(cur.map((s) => s.ownerGross));
  const fees = sum(cur.map((s) => s.channelFeeOwner));
  const comm = sum(cur.map((s) => s.commission));
  const nights = cur.reduce((n, s) => n + s.nights, 0);
  const rate = cur.find((s) => s.rateBps != null)?.rateBps;
  const issues = cur.filter((s) => s.issue);
  const max = months.reduce((x, y) => (y.owner > x ? y.owner : x), 1n);
  const first = (owners[0]?.display_name ?? "").split(/\s+/)[0] || "there";
  const monthsSel = Array.from({ length: 8 }, (_, i) => month(shiftMonth(todayKey().slice(0, 7), 1 - i)));
  const custodial = model === "CUSTODIAL";

  return (<>
    {head(<>
      <form className="sel-row" action="/statements">
        <select name="h" defaultValue={pick.id} aria-label="Home">{homes.map((h: any) => <option key={h.id} value={h.id}>{h.display_name}{h.owners ? ` · ${h.owners.replace(/\s+/g, " ")}` : ""}</option>)}</select>
        <select name="m" defaultValue={m.key} aria-label="Month">{monthsSel.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select>
        <button className="btn-light" type="submit">Show</button>
      </form>
      <button className="btn-dark" type="button" disabled title="Publishing and paying start with the January books">Publish and pay</button>
    </>)}

    <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
      <section className="panel statement" style={{ flex: 1, minWidth: 0 }}>
        <div className="hero st-hero" style={photoBg(p.photo_url, "linear-gradient(120deg,#3A2F22 0%,#6B5537 45%,#A8875A 100%)")}>
          <div className="wm-name" style={{ fontSize: 18 }}>Lumina</div>
          <div><div className="eyebrow">Owner statement · {m.label}</div><h1 style={{ fontSize: 30, margin: "4px 0 0" }}>{p.display_name}</h1></div>
        </div>
        <div className="st-body">
          <div>
            <div className="muted" style={{ fontSize: 13 }}>{custodial ? "Your payout" : "Your share (paid to you directly by the channel)"}</div>
            <div className="st-pay">{usd(payout)}</div>
            <span className={`chip${issues.length ? " warn" : " wait"}`}>{issues.length ? `${issues.length} ${issues.length === 1 ? "stay needs" : "stays need"} a look first` : "Draft · paid by ACH from January"}</span>
            <div className="st-lines" style={{ marginTop: 14 }}>
              <div className="kv"><span>Rental income · {cur.length} {cur.length === 1 ? "stay" : "stays"}, {nights} nights</span><span className="num">{usd(gross)}</span></div>
              <div className="kv"><span>Airbnb and Vrbo fees</span><span className="num">{usd(-fees)}</span></div>
              <div className="kv"><span>Lumina management{rate != null ? ` ${rate / 100}%` : ""}</span><span className="num">{usd(-comm)}</span></div>
              {d.charges.length ? d.charges.map((c: any) => (
                <div key={c.id} className="kv"><span>{c.description}{BigInt(c.markup_minor) ? <span className="muted"> · incl. {usd(c.markup_minor)} markup</span> : null}{c.source_type === "EXPENSE_SPLIT" ? <> · <a href={`/expenses/${c.source_id}`}>receipt</a></> : null}</span><span className="num">{usd(-BigInt(c.total_minor))}</span></div>
              )) : <div className="kv"><span className="muted">Repairs, supplies and services</span><span className="num muted">None this month</span></div>}
              {!custodial && charged ? <div className="kv"><span className="muted">Charges above are billed to you separately (the channel pays you directly)</span><span /></div> : null}
              <div className="kv total"><span>Paid to you</span><span className="num">{usd(payout)}</span></div>
            </div>
            {cur.length ? (
              <details style={{ marginTop: 10 }}><summary className="linkish">{cur.length === 1 ? "See the stay" : `See the ${cur.length} stays`}</summary>
                <table className="lt" style={{ marginTop: 6 }}><tbody>{cur.map((s) => (
                  <tr key={s.reservationId}><td className="soft">{range(s.checkIn, s.checkOut)}</td><td className="soft">{s.channel}</td><td className="soft">{s.code ?? ""}</td><td className="num">{s.issue ? <span className="chip warn">{s.issue}</span> : usd(s.ownerNet)}</td></tr>))}</tbody></table>
              </details>) : null}
          </div>
          <div>
            <div className="why"><div className="eyebrow gold" style={{ marginBottom: 6 }}>Why this number</div>{why(cur, prev, d.prevM.label.split(" ")[0], months.slice(0, -2).some((x) => x.owner !== 0n))}</div>
            <div className="muted" style={{ fontSize: 13, marginTop: 16 }}>Payouts, last 12 months</div>
            <div className="bars" aria-label="Owner payouts by month">{months.map((x) => <i key={x.key} className={x.key === m.key ? "cur" : ""} title={`${x.short}: ${usd0(x.owner)}`} style={{ height: `${Math.max(4, Number((x.owner * 100n) / max))}%` }} />)}</div>
            <div className="minis">
              <div><small>Occupancy</small><b>{Math.min(100, Math.round((nights / d.daysInMonth) * 100))}%</b></div>
              <div><small>Avg nightly</small><b>{nights ? usd0(gross / BigInt(nights)) : "–"}</b></div>
              <div><small>Year to date</small><b>{usdK(ytd)}</b></div>
            </div>
            <p className="ghost-note">Every line links back to its booking or its receipt.</p>
          </div>
        </div>
      </section>

      <div className="phone" aria-label="Owner app preview">
        <div className="phone-in">
          <div className="hero phone-hero" style={photoBg(p.photo_url, "linear-gradient(160deg,#3A2F22,#A8875A)")}>
            <div className="wm-name" style={{ fontSize: 14, marginBottom: "auto" }}>Lumina</div>
            <div style={{ fontSize: 13, opacity: .9 }}>Good morning, {first}</div>
            <div style={{ fontSize: 15 }}>{p.display_name} earned</div>
            <h3>{usd0(payout)}</h3>
            <div style={{ fontSize: 12.5, color: "#E8D3A6" }}>in {m.label.split(" ")[0]}</div>
          </div>
          <div className="phone-body">
            <div className="phone-card" style={{ display: "flex", gap: 10, alignItems: "center" }}><span className="dot ok" />
              <div><b>{custodial ? "Your money is safe." : "Paid straight to you."}</b><div className="muted" style={{ fontSize: 12 }}>{custodial ? "Held in a separate owner trust account" : "The channel pays you; Lumina keeps its share"}</div></div></div>
            <div className="eyebrow" style={{ fontSize: 10 }}>Next stays</div>
            <div className="phone-card">
              {next.length === 0 ? <span className="muted">No upcoming stays yet.</span> : next.map((s: any, i: number) => (
                <div className="kv" key={i}><span>{range(s.ci, s.co)} · {s.nights} nights</span><span className="num">{nextMoney[i] ? usd0(nextMoney[i].ownerNet) : ""}</span></div>))}
            </div>
            <div className="phone-btns"><span>Statements</span><span>1099</span><span className="dark">Book a stay</span></div>
          </div>
        </div>
      </div>
    </div>
    <p className="ghost-note" style={{ margin: 0 }}>The owner app is a preview of what owners will see. <Link href="/owners">All owners</Link></p>
  </>);
}
