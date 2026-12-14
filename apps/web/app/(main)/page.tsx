import Link from "next/link";
import { ledgerToday, NEED_ACTIONS, TZ } from "@/lib/ledger";
import { usd, usd0, shortDay } from "@/lib/format";
import { Hero, Panel, Ring, Thumb } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";
import { KIND_LABELS } from "@/lib/labels";
import { deposits, payoutAlerts } from "@/lib/controls";

const ago = (d: Date | string | null) => {
  if (!d) return "not yet";
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  if (m < 2) return "just now"; if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
const MODEL_STATUS: Record<string, string> = { ARBITRAGE: "Lumina's own", NON_CUSTODIAL_SPLIT: "Co-hosted", NON_CUSTODIAL_INVOICE: "Co-hosted" };

export default async function TodayPage({ searchParams }: { searchParams: Promise<{ m?: string }> }) {
  const sp = await searchParams;
  const d = await ledgerToday(sp.m);
  const now = new Date();
  const dayLine = now.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: TZ });
  if (!d || d.k.homes === 0) return (<><Hero><div><div className="eyebrow">Getting started</div><h1>Your homes are on their way.</h1><p>The app fills itself from Guesty every morning at 5 AM Pacific.</p></div></Hero><WaitingForGuesty /></>);

  const { m, homes, k, bank, opening } = d;
  const [dep, alerts] = await Promise.all([deposits(), payoutAlerts()]);
  const extra: Array<{ id: string; bad: boolean; title: string; sub: string; href: string; label: string }> = [];
  if (d.holds) extra.push({ id: "holds", bad: true, title: `${d.holds} ${d.holds === 1 ? "owner's" : "owners'"} payouts on hold`, sub: "New bank details need a phone check before any money goes out", href: "/payouts", label: "See who" });
  if (dep?.toDecide) extra.push({ id: "dep", bad: dep.overdue > 0, title: `${dep.toDecide} security ${dep.toDecide === 1 ? "deposit" : "deposits"} to settle`, sub: dep.overdue ? `${dep.overdue} past the 14-day mark` : "Refund or keep for damage", href: "/deposits", label: "Decide" });
  const late = (alerts?.missing.length ?? 0) + (alerts?.notInBank.length ?? 0);
  if (late) extra.push({ id: "late", bad: (alerts?.notInBank.length ?? 0) > 0, title: `${late} late or missing ${late === 1 ? "payout" : "payouts"}`, sub: "Bookings with no Airbnb payout, or payouts not seen in the bank", href: "/reconcile", label: "Check" });
  const n = (k.needs as number) + extra.length;
  const hero = homes.find((h) => h.photoUrl)?.photoUrl ?? null;
  const live = k.books_start && k.books_start <= now.toISOString().slice(0, 10);
  const headline = n === 0 ? <>Your {m.label.split(" ")[0]} is worked out.<br />Nothing needs you.</>
    : <>Your {m.label.split(" ")[0]} is worked out.<br />{n <= 10 ? words[n] : n} {n === 1 ? "thing needs" : "things need"} you.</>;
  const shown = homes.slice(0, 8);

  return (<>
    <Hero photo={hero}>
      <div>
        <div className="eyebrow">{m.label.split(" ")[0]} close · {dayLine}</div>
        <h1>{headline}</h1>
        <p>{d.clean} of {d.stays} stays that check out in {m.label.split(" ")[0]} were split between owners and Lumina on their own.
          {live ? ` The trust books are live since ${shortDay(k.books_start)}: each bank line is posted as it comes in. Payouts are approved here and sent from Relay; Ledger never moves money.` : ` Books go live ${k.books_start ? shortDay(k.books_start) : "soon"}, so these are previews and no money moves.`}</p>
      </div>
      <div className="hero-row">
        <div className="glass"><div className="l">Trust account</div><div className="v">{bank ? usd(bank.balance) : "Not linked yet"}</div>
          <div className="n">{bank ? `${bank.source}, ${shortDay(bank.asOf)}` : "Links when Plaid goes live"}</div></div>
        <div className="glass"><div className="l">Owed to owners ({m.short})</div><div className="v">{usd(d.owed)}</div><div className="n">{d.owners} owners · preview</div></div>
        <div className="glass"><div className="l">Lumina earned ({m.short})</div><div className="v">{usd(d.lumina)}</div><div className="n">Commission, fees and own homes</div></div>
        <Ring pct={d.autoPct} label="automatic" />
      </div>
    </Hero>

    <div className="cols-3">
      <Panel title="Needs you" right={n ? `Est. ${Math.max(2, Math.min(n, 4) * 2)} min` : "All clear"}>
        {extra.map((x) => (
          <div className="need" key={x.id}><span className={`d${x.bad ? " bad" : ""}`} /><div><b>{x.title}</b><small>{x.sub}</small></div><Link className="btn-line" href={x.href}>{x.label}</Link></div>))}
        {d.needs.length === 0 && !extra.length ? <p className="muted">Nothing is waiting on a person.</p> : d.needs.slice(0, Math.max(1, 4 - extra.length)).map((e: any) => {
          const a = NEED_ACTIONS[e.kind] ?? { label: "Review", href: "/problems" };
          return (
            <div className="need" key={e.id}>
              <span className={`d${e.severity === "HIGH" || e.severity === "CRITICAL" ? " bad" : ""}`} />
              <div><b>{KIND_LABELS[e.kind] ?? "Needs a look"}{e.amount_at_risk_minor ? ` · ${usd(e.amount_at_risk_minor)}` : ""}</b>
                <small>{e.home ? `${e.home} · ` : ""}{String(e.title).length > 96 ? String(e.title).slice(0, 93) + "…" : e.title}</small></div>
              <Link className="btn-line" href={a.href}>{a.label}</Link>
            </div>
          );
        })}
        {n > d.needs.length ? <p style={{ margin: "10px 0 0" }}><Link href="/problems">See all {n}</Link></p> : null}
      </Panel>

      <Panel title="Month-end close" right={live ? "Live" : "Practice run"}>
        <div className="close-row"><span className="d" /><span className="t">Bookings synced from Guesty</span><span className="chip">{d.stays}</span></div>
        <div className="close-row"><span className={`d${k.lines ? "" : " wait"}`} /><span className="t">Airbnb payouts split</span>
          <span className={`chip${k.lines ? (k.lines_matched < k.lines ? " warn" : "") : " wait"}`}>{k.lines ? `${k.lines_matched} of ${k.lines}` : "Add file"}</span></div>
        <div className="close-row"><span className={`d${k.bank_lines ? " warn" : " wait"}`} /><span className="t">Bank matched to the cent</span>
          <span className={`chip${k.bank_lines ? (k.bank_known < k.bank_lines ? " warn" : "") : " wait"}`}>{k.bank_lines ? `${k.bank_known} of ${k.bank_lines}` : "Bank not live"}</span></div>
        <div className="close-row"><span className="d wait" /><span className="t">Expenses coded and billed</span><span className="chip wait">Ramp next</span></div>
        <div className="close-row"><span className="d" /><span className="t">Owner statements drafted</span><span className="chip">{d.owners}</span></div>
        <div className="close-row"><span className="d wait" /><span className="t">Owners paid</span><span className="chip wait">{live ? "Ready" : "From Jan"}</span></div>
        <div className="btn-row">
          <Link className="btn-dark" href={`/payouts?m=${m.key}`}>Review payout run</Link>
          <Link className="btn-light" href={`/statements?m=${m.key}`}>Preview statements</Link>
        </div>
      </Panel>

      <Panel title="Trust check">
        <div className="tc">
          <div><div className="l">Bank says</div><div className={`v${bank ? "" : " wait"}`}>{bank ? usd(bank.balance) : "Waiting for the bank link"}</div></div>
          <div><div className="l">Books say</div><div className={`v${live && opening?.entered ? "" : " wait"}`}>{live && opening?.entered ? usd(d.books.cash) : `Start ${k.books_start ? shortDay(k.books_start) : "soon"}`}</div></div>
          <div><div className="l">Owners + guests + taxes owed</div><div className={`v${opening?.entered ? "" : " wait"}`}>{opening?.entered ? usd(d.books.owed) : `Enter ${k.books_start ? shortDay(new Date(Date.parse(k.books_start) - 86400000).toISOString()) : "starting"} balances`}</div></div>
          <div>{!opening?.entered ? <span className="chip wait"><Link href="/opening">Add starting balances</Link></span>
            : bank && bank.balance === d.books.cash && d.books.cash >= d.books.owed
            ? <span className="chip">Bank and books agree, owners covered · checked {ago(k.last_sync)}</span>
            : <span className="chip wait"><Link href="/books">{bank && bank.balance !== d.books.cash ? `Bank and books differ by ${usd(bank.balance - d.books.cash)}` : "Owed is more than the account holds"}</Link></span>}</div>
        </div>
      </Panel>
    </div>

    <Panel title="Homes this month" right={`${homes.length} homes · showing ${shown.length}`}>
      <table className="lt">
        <thead><tr><th>Home</th><th className="num">Stays</th><th className="num">Gross</th><th className="num">Lumina</th><th className="num">To owner</th><th>Status</th></tr></thead>
        <tbody>{shown.map((h) => (
          <tr key={h.propertyId}>
            <td><Link href={`/properties/${h.propertyId}`} className="homecell" style={{ color: "inherit" }}><Thumb url={h.photoUrl} />{h.home}</Link></td>
            <td className="num soft">{h.stays}</td>
            <td className="num">{usd0(h.gross)}</td>
            <td className="num soft">{usd0(h.lumina)}</td>
            <td className="num"><b>{h.model === "CUSTODIAL" || h.model?.startsWith("NON_") ? usd0(h.owner) : "–"}</b></td>
            <td>{h.issues.length ? <span className="chip warn">{h.issues[0]}</span>
              : h.problems ? <span className="chip warn">{KIND_LABELS[h.problemTitle ?? ""] ?? "Needs a look"}</span>
              : MODEL_STATUS[h.model ?? ""] ? <span className="chip wait">{MODEL_STATUS[h.model ?? ""]}</span>
              : <span className="chip">Balanced</span>}</td>
          </tr>))}</tbody>
      </table>
      {homes.length > shown.length ? <p style={{ margin: "12px 0 0" }}><Link href={`/reports?from=${m.key}&to=${m.key}`}>See all {homes.length} homes</Link></p> : null}
    </Panel>
  </>);
}
