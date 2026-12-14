import Link from "next/link";
import { payoutRun, month, shiftMonth, todayKey } from "@/lib/ledger";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, Hero, MonthPicker, Panel, Ring, Thumb } from "@/components/ledger-ui";
import { reserveRows } from "@/lib/controls";
import { approveRunAction, setReserveAction } from "@/lib/actions";
import { WaitingForGuesty } from "@/components/ui";

export default async function PayoutsPage({ searchParams }: { searchParams: Promise<{ m?: string; msg?: string }> }) {
  const sp = await searchParams;
  const d = await payoutRun(sp.m);
  if (!d) return <WaitingForGuesty />;
  const { m, runs, total, ready, bank, booksStart, approvals, approvalsNeeded } = d;
  const reserves = await reserveRows();
  const approved = approvals.length >= approvalsNeeded;
  const live = booksStart && booksStart <= todayKey();
  const pct = bank && bank.balance > 0n ? Math.min(100, Math.round(Number((total * 1000n) / bank.balance) / 10)) : null;
  const after = bank ? bank.balance - total : null;
  const months = Array.from({ length: 6 }, (_, i) => month(shiftMonth(todayKey().slice(0, 7), 1 - i)));
  const hero = runs.find((r) => r.homes[0]?.photoUrl)?.homes[0]?.photoUrl ?? null;
  const fix = runs.filter((r) => r.issues.length || r.hold).length;

  return (<>
    <ActionNote msg={sp.msg} />
    <div className="cols-main">
      <Hero photo={hero} className="">
        <div>
          <div className="eyebrow">Payout run · {m.label}</div>
          <h1>Pay {runs.length} owners {usd(total)}</h1>
          <p>{after != null ? `Trust balance after this run: ${usd(after)} (bank as of ${shortDay(bank!.asOf)}). ` : ""}
            {live ? "Approving records the decision. Send the payments from Relay as you do today; Ledger posts them when they show in the bank." : `Preview only. Nothing is sent until the books start ${booksStart ? shortDay(booksStart) : "soon"}.`}</p>
        </div>
        <div className="hero-actions">
          <a className="btn-gold" href="#approve">{approved ? `Approved by ${approvals.map((a: any) => a.approver).join(" and ")}` : `Approve ${ready} ready payouts`}</a>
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
                <td className="num"><b>{usd(r.send ?? r.amount)}</b></td>
                <td className="num soft">{r.reserve ? usd(r.reserve) : "–"}</td>
                <td>{r.hold ? <span className="chip bad">On hold: {r.hold}</span> : r.issues.length ? <span className="chip warn">{r.issues[0]}</span> : (r.send ?? r.amount) === 0n ? <span className="chip wait">Nothing to pay</span> : <span className="chip">Ready</span>}</td>
              </tr>))}</tbody>
            <tfoot><tr><td>{runs.length} owners</td><td /><td className="num">{usd(total)}</td><td /><td /></tr></tfoot>
          </table>)}
        <p className="ghost-note" style={{ margin: "12px 0 0" }}>Worked out from Guesty bookings that check out in {m.label} and each home's commission. <Link href="/payouts/accounts">See where Airbnb paid</Link></p>
      </Panel>

      <div className="stack">
        <Panel title="Approvals" id="approve" right={`${approvals.length} of ${approvalsNeeded}`}>
          <p style={{ margin: "0 0 10px" }}>{approvalsNeeded === 2 ? `Runs over $25,000 need two different people.` : "One approval is enough for this run."} Approving records the decision; nothing is sent from here.</p>
          {approvals.map((a: any) => <div className="legend-row" key={a.approver}><span><span className="pill ok" style={{ marginRight: 8 }}>✓</span>{a.approver}</span><b className="muted" style={{ fontWeight: 400 }}>{shortDay(new Date(a.approved_at).toISOString())}</b></div>)}
          {!approved && runs.length ? (
            <form action={approveRunAction} className="ask-box" style={{ marginTop: 8 }}>
              <input type="hidden" name="month" value={m.key} /><input type="hidden" name="total" value={total.toString()} />
              <input name="by" placeholder="Your name" aria-label="Your name" required /><button className="btn-dark" type="submit">Approve {usd(total)}</button>
            </form>) : null}
          {approved ? <p className="ghost-note" style={{ margin: "8px 0 0" }}>Fully approved. If any amount changes, the approvals reset.</p> : null}
        </Panel>
        <Panel title="What happens next">
          <div className="step-list">
            <div className="s"><i className="now" /><div><b>Statements published</b><small>Owners see them in their app on the 5th</small></div></div>
            <div className="s"><i className={approved ? "done" : ""} /><div><b>You approve the run</b><small>{approvalsNeeded === 2 ? "Two different people, because this run is over $25,000" : "One approval"}{approved ? " · done" : ""}</small></div></div>
            <div className="s"><i /><div><b>You send the payments from Relay</b><small>As you do today; Ramp later, once it confirms trust payouts</small></div></div>
            <div className="s"><i /><div><b>Ledger sees them in the bank</b><small>Each payment comes off what that owner is owed</small></div></div>
          </div>
        </Panel>
        <Panel title="Ask Ledger">
          <form action="/ask" className="ask-box"><input name="q" placeholder={`What did ${runs[0]?.homes[0]?.name ?? "a home"} earn in ${m.label.split(" ")[0]}?`} aria-label="Ask Ledger" /></form>
          <p className="ghost-note" style={{ margin: "10px 0 0" }}>Answers come straight from the bookings, with every number linked to its source.</p>
        </Panel>
      </div>
    </div>
    <Panel title="Owner reserves" id="reserves" right="Kept in trust for repairs and supplies">
      <p style={{ margin: "0 0 10px" }}>Each managed home can keep a set amount back from the owner's payout. Co-owners share it by their ownership split. In this preview the reserve starts empty in January, so the first payout tops it up.</p>
      <table className="lt"><thead><tr><th>Home</th><th className="num">Reserve now</th><th>Change it</th></tr></thead>
        <tbody>{reserves.map((h: any) => (
          <tr key={h.id}><td>{h.display_name}</td><td className="num">{h.target != null ? usd(h.target) : <span className="muted">None</span>}</td>
            <td><form action={setReserveAction} className="sel-row" style={{ gap: 6 }}><input type="hidden" name="property" value={h.id} />
              <input name="target" placeholder="$ amount" style={{ width: 110 }} aria-label="Reserve amount" required /><input name="by" placeholder="Your name" style={{ width: 120 }} aria-label="Your name" />
              <button className="btn-line" type="submit">Save</button></form></td></tr>))}</tbody></table>
    </Panel>
  </>);
}
