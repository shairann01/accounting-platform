import Link from "next/link";
import { deposits, DEPOSIT_DECIDE_DAYS } from "@/lib/controls";
import { decideDepositAction } from "@/lib/actions";
import { usd, range, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel, Thumb } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

const STATE: Record<string, [string, string]> = {
  upcoming: ["wait", "Held · stay ahead"], in_stay: ["wait", "Held · guest staying"], to_decide: ["warn", "Decide"], overdue: ["bad", "Overdue"], decided: ["", "Done"],
};
const OUTCOME: Record<string, string> = { REFUNDED: "Refunded in full", KEPT: "Kept in full", PARTLY_KEPT: "Partly kept" };

export default async function DepositsPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const d = await deposits();
  const head = <LedgerHeader eyebrow="Deposits" title="Every guest deposit, held and settled."
    sub={`A security deposit is the guest's money, not rent. Ledger keeps it out of owner and Lumina totals and asks for a decision within ${DEPOSIT_DECIDE_DAYS} days of check-out.`} />;
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const open = d.list.filter((x) => !x.outcome);
  const done = d.list.filter((x) => x.outcome);
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="stats">
      <div className="stat"><div className="stat-label">Held for guests now</div><div className="stat-value">{usd(d.held)}</div><div className="stat-note">{open.length} deposits</div></div>
      <div className="stat"><div className="stat-label">Waiting on a decision</div><div className={`stat-value${d.toDecide ? " bad" : ""}`}>{d.toDecide}</div><div className="stat-note">{d.overdue} past {DEPOSIT_DECIDE_DAYS} days</div></div>
      <div className="stat"><div className="stat-label">Kept for damage (all time)</div><div className="stat-value">{usd(done.reduce((s, x) => s + x.kept, 0n))}</div><div className="stat-note">goes to the owner's statement</div></div>
      <div className="stat"><div className="stat-label">Settled</div><div className="stat-value">{done.length}</div><div className="stat-note">refunded or kept</div></div>
    </div>
    <Panel title="Open deposits" right={`${open.length}`}>
      {open.length === 0 ? <p className="muted" style={{ margin: 0 }}>No deposits waiting. New ones appear when Guesty bookings include a security deposit.</p> : (
        <table className="lt">
          <thead><tr><th>Home</th><th>Booking</th><th>Stay</th><th className="num">Deposit</th><th>Status</th><th>Decide</th></tr></thead>
          <tbody>{open.map((x) => (
            <tr key={x.id}>
              <td><Link href={`/properties/${x.property_id}`} className="homecell" style={{ color: "inherit" }}><Thumb url={x.photo_url} />{x.home}</Link></td>
              <td className="soft">{x.confirmation_code}<small className="muted" style={{ display: "block" }}>{x.channel}</small></td>
              <td className="soft" style={{ whiteSpace: "nowrap" }}>{range(x.ci, x.co)}</td>
              <td className="num"><b>{usd(x.amount)}</b></td>
              <td><span className={`chip ${STATE[x.state]![0]}`}>{STATE[x.state]![1]}</span><small className="muted" style={{ display: "block", marginTop: 3 }}>by {shortDay(x.dueBy)}</small></td>
              <td>{x.state === "upcoming" ? <span className="ghost-note">After check-out</span> : (
                <form action={decideDepositAction} className="sel-row" style={{ gap: 6 }}>
                  <input type="hidden" name="reservation" value={x.id} />
                  <select name="outcome" defaultValue="REFUNDED" aria-label="Outcome"><option value="REFUNDED">Refunded</option><option value="PARTLY_KEPT">Partly kept</option><option value="KEPT">Kept in full</option></select>
                  <input name="kept" placeholder="Kept $" style={{ width: 90 }} aria-label="Amount kept" />
                  <input name="by" placeholder="Your name" style={{ width: 110 }} aria-label="Your name" required />
                  <button className="btn-line" type="submit">Save</button>
                </form>)}</td>
            </tr>))}</tbody>
        </table>)}
    </Panel>
    {done.length ? (
      <Panel title="Settled">
        <table className="lt"><tbody>{done.map((x) => (
          <tr key={x.id}><td>{x.home}</td><td className="soft">{x.confirmation_code}</td><td className="soft">{range(x.ci, x.co)}</td><td className="num">{usd(x.amount)}</td>
            <td>{OUTCOME[x.outcome]}{x.kept ? ` · kept ${usd(x.kept)}` : ""}</td><td className="soft">{x.decided_by}{x.note ? ` · ${x.note}` : ""}</td></tr>))}</tbody></table>
      </Panel>) : null}
    <p className="ghost-note" style={{ margin: 0 }}>Refunds themselves still go out through Guesty or the channel. Ledger records the decision so trust, statements and the owner's damage claim agree.</p>
  </>);
}
