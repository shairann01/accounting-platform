import Link from "next/link";
import { payoutRun, month, shiftMonth, todayKey } from "@/lib/ledger";
import { usd, shortDay } from "@/lib/format";
import { Hero, MonthPicker, Panel, Ring, Thumb } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export default async function PayoutsPage({ searchParams }: { searchParams: Promise<{ m?: string }> }) {
  const sp = await searchParams;
  const d = await payoutRun(sp.m);
  if (!d) return <WaitingForGuesty />;
  const { m, runs, total, ready, bank, booksStart } = d;
  const live = booksStart && booksStart <= todayKey();
  const pct = bank && bank.balance > 0n ? Math.min(100, Math.round(Number((total * 1000n) / bank.balance) / 10)) : null;
  const after = bank ? bank.balance - total : null;
  const months = Array.from({ length: 6 }, (_, i) => month(shiftMonth(todayKey().slice(0, 7), 1 - i)));
  const hero = runs.find((r) => r.homes[0]?.photoUrl)?.homes[0]?.photoUrl ?? null;
  const fix = runs.filter((r) => r.issues.length).length;

  return (<>
    <div className="cols-main">
      <Hero photo={hero} className="">
        <div>
          <div className="eyebrow">Payout run · {m.label}</div>
          <h1>Pay {runs.length} owners {usd(total)}</h1>
          <p>{after != null ? `Trust balance after this run: ${usd(after)} (bank as of ${shortDay(bank!.asOf)}). ` : ""}
            {live ? "Held funds stay protected and can't be spent." : `Preview only. Nothing is sent until the books start ${booksStart ? shortDay(booksStart) : "January 1"} and Ramp confirms trust payouts.`}</p>
        </div>
        <div className="hero-actions">
          <button className="btn-gold" type="button" disabled title="Payments are switched off until Ramp confirms trust payouts">Approve {ready} ready payouts</button>
          {fix ? <Link className="btn-ghost-light" href="/problems">Fix {fix} first</Link> : null}
        </div>
      </Hero>
      <Panel title="Cash gate">
        <div className="gate">
          <Ring dark pct={pct ?? 0} label="of trust" />
          <p style={{ margin: 0 }}>{pct != null
            ? <>This run would use <b>{pct}%</b> of the trust balance. Guest deposits for future stays and taxes still owed are ring-fenced and can't be paid out.</>
            : <>Once the trust account is linked, every run is checked against the real balance first. Guest deposits for future stays and taxes owed stay ring-fenced.</>}</p>
        </div>
      </Panel>
    </div>

    <div className="cols-main">
      <Panel title="Owners" right={<MonthPicker path="/payouts" current={m.key} months={months} />}>
        {runs.length === 0 ? <p className="muted">No managed-home stays check out in {m.label}.</p> : (
          <table className="lt">
            <thead><tr><th>Owner</th><th className="num">Stays</th><th className="num">Payout</th><th className="num">Reserve kept</th><th>Status</th></tr></thead>
            <tbody>{runs.map((r) => (
              <tr key={r.partyId}>
                <td><Link href={`/owners/${r.partyId}`} className="homecell" style={{ color: "inherit" }}><Thumb url={r.homes[0]?.photoUrl} />
                  <span>{r.name}<small>{r.homes.map((h) => h.name).join(", ")}</small></span></Link></td>
                <td className="num soft">{r.stays}</td>
                <td className="num"><b>{usd(r.amount)}</b></td>
                <td className="num soft">Not set</td>
                <td>{r.issues.length ? <span className="chip warn">{r.issues[0]}</span> : r.amount === 0n ? <span className="chip wait">Nothing to pay</span> : <span className="chip">Ready</span>}</td>
              </tr>))}</tbody>
            <tfoot><tr><td>{runs.length} owners</td><td /><td className="num">{usd(total)}</td><td /><td /></tr></tfoot>
          </table>)}
        <p className="ghost-note" style={{ margin: "12px 0 0" }}>Worked out from Guesty bookings that check out in {m.label} and each home's commission. <Link href="/payouts/accounts">See where Airbnb paid</Link></p>
      </Panel>

      <div className="stack">
        <Panel title="What happens next">
          <div className="step-list">
            <div className="s"><i className="now" /><div><b>Statements published</b><small>Owners see them in their app on the 5th</small></div></div>
            <div className="s"><i /><div><b>You approve the run</b><small>One tap, with a second person for runs over $25,000</small></div></div>
            <div className="s"><i /><div><b>ACH sent from the trust account</b><small>Through Ramp, once Ramp confirms trust payouts</small></div></div>
            <div className="s"><i /><div><b>Owners paid and notified</b><small>Text and email the same day</small></div></div>
          </div>
        </Panel>
        <Panel title="Ask Ledger">
          <form action="/ask" className="ask-box"><input name="q" placeholder={`What did ${runs[0]?.homes[0]?.name ?? "a home"} earn in ${m.label.split(" ")[0]}?`} aria-label="Ask Ledger" /></form>
          <p className="ghost-note" style={{ margin: "10px 0 0" }}>Answers come straight from the bookings, with every number linked to its source.</p>
        </Panel>
      </div>
    </div>
  </>);
}
