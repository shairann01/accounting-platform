import Link from "next/link";
import { WhoField } from "@/components/who-field";
import { refundsPage } from "@/lib/refunds";
import { addAdjustmentAction, decideLineAction, settleChargebackAction, undoLineAction, voidAdjustmentAction } from "@/lib/refund-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

const KIND: Record<string, string> = { REFUND: "Refund", CHARGEBACK: "Chargeback", CANCELLATION_FEE: "Cancellation fee kept" };
const BORNE: Record<string, string> = { SHARED: "Split like the stay", OWNER: "The owner", LUMINA: "Lumina" };
const Borne = () => <select name="borne" defaultValue="SHARED" aria-label="Who it belongs to">{Object.entries(BORNE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>;

export default async function RefundsPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const d = await refundsPage();
  const head = <LedgerHeader eyebrow="Refunds" title="Refunds, chargebacks and held money."
    sub="Say whose money it was, and Ledger corrects the owner's balance, Lumina's fee and the taxes together. An owner is never taken below zero: Lumina covers the rest until their next earnings." />;
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <Panel title="Airbnb money waiting for your answer" right={`${d.held.length}`}>
      {d.held.length === 0 ? <p className="muted" style={{ margin: 0 }}>Nothing is held. Airbnb refunds and adjustments on stays Ledger can split are handled on their own.</p> : (
        <table className="lt"><thead><tr><th>Item</th><th className="num">Amount</th><th>Whose is it?</th></tr></thead>
          <tbody>{d.held.map((h) => (
            <tr key={`${h.payout_id}:${h.line_no}`}>
              <td><b>{h.home ?? "No home yet"}</b> <span className="soft">{h.code} · {h.kind} · paid {shortDay(h.payout_date)}</span><small className="muted" style={{ display: "block", marginTop: 3, maxWidth: 620 }}>{h.why}</small></td>
              <td className="num"><b>{usd(h.amount)}</b></td>
              <td><form action={decideLineAction} className="sel-row" style={{ gap: 6 }}>
                <input type="hidden" name="payout" value={h.payout_id} /><input type="hidden" name="line" value={h.line_no} />
                <select name="goes" required defaultValue="" aria-label="Whose is it"><option value="" disabled>Pick one</option>
                  {h.canShare ? <option value="SHARED">Split like the stay</option> : null}{h.canOwner ? <option value="OWNER">The owner</option> : null}<option value="LUMINA">Lumina</option></select>
                <WhoField style={{ width: 110 }} required /><button className="btn-line" type="submit">Save</button>
              </form></td>
            </tr>))}</tbody></table>)}
    </Panel>
    <Panel title="Record a refund, chargeback or kept fee" id="record">
      <p style={{ margin: "0 0 12px" }}>For stays booked outside Airbnb (Vrbo, Stripe, direct). This records what happened; it doesn&apos;t send money. When the money leaves the bank, sort that line as &ldquo;Guest refund or chargeback&rdquo; on <Link href="/reconcile/lines">bank lines</Link>.</p>
      {d.stays.length === 0 ? <p className="muted" style={{ margin: 0 }}>No stays outside Airbnb at managed homes in the last 200 days.</p> : (
        <form action={addAdjustmentAction} className="sel-row" style={{ flexWrap: "wrap" }}>
          <select name="kind" defaultValue="REFUND" aria-label="What happened">{Object.entries(KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <select name="stay" required defaultValue="" aria-label="Stay" style={{ maxWidth: 380 }}><option value="" disabled>Which stay</option>
            {d.stays.map((s: any) => <option key={s.id} value={s.id}>{s.home} · {shortDay(s.ci)} · {s.code} · {s.channel}{s.status === "confirmed" ? "" : " · cancelled"}</option>)}</select>
          <input name="amount" placeholder="Amount $" inputMode="decimal" required style={{ width: 110 }} aria-label="Amount" />
          <input type="date" name="on" required aria-label="Date" />
          <Borne />
          <input name="note" placeholder="Why, like broken heating" required minLength={3} maxLength={300} style={{ minWidth: 240 }} aria-label="Why" />
          <WhoField required />
          <button className="btn-dark" type="submit">Record</button>
        </form>)}
    </Panel>
    {d.records.length ? (
      <Panel title="Recorded" right={`${d.records.length}`}>
        <table className="lt"><thead><tr><th>Stay</th><th>What</th><th className="num">Amount</th><th>Who bears it</th><th /></tr></thead>
          <tbody>{d.records.map((r: any) => { const open = r.kind === "CHARGEBACK" && r.state === "OPEN" && !r.voided_by; return (
            <tr key={r.id} style={r.voided_by ? { opacity: 0.6 } : undefined}>
              <td>{r.home}<small className="muted" style={{ display: "block" }}>{r.code} · {shortDay(r.on_date)}</small></td>
              <td>{KIND[r.kind]} {open ? <span className="chip warn">Disputed</span> : r.kind === "CHARGEBACK" ? <span className="chip">{r.state === "WON" ? "Won" : "Lost"}</span> : null}<small className="muted" style={{ display: "block" }}>{r.note} · {r.created_by}</small></td>
              <td className="num"><b>{usd(r.amount_minor)}</b></td>
              <td className="soft">{open ? "Lumina, until it's decided" : r.state === "WON" ? "Nobody" : BORNE[r.borne_by]}</td>
              <td>{r.voided_by ? <span className="ghost-note">Taken back by {r.voided_by}</span> : (<>
                {open ? (<form action={settleChargebackAction} className="sel-row" style={{ gap: 6, marginBottom: 6 }}><input type="hidden" name="record" value={r.id} />
                  <select name="outcome" aria-label="Outcome"><option value="WON">Won</option><option value="LOST">Lost</option></select><Borne /><input type="date" name="on" required aria-label="Closed on" /><WhoField style={{ width: 110 }} required /><button className="btn-line" type="submit">Close</button></form>) : null}
                <form action={voidAdjustmentAction} className="sel-row" style={{ gap: 6 }}><input type="hidden" name="record" value={r.id} /><input name="reason" placeholder="Why take it back" required style={{ width: 150 }} aria-label="Why take it back" /><WhoField style={{ width: 110 }} required /><button className="btn-line" type="submit">Take back</button></form></>)}</td>
            </tr>); })}</tbody></table>
      </Panel>) : null}
    {d.decided.length ? (
      <Panel title="Airbnb answers given">
        <table className="lt"><tbody>{d.decided.map((r: any) => (
          <tr key={`${r.payout_id}:${r.line_no}`}><td>{r.home ?? "No home"} <span className="soft">{r.code} · {r.line_kind} · {shortDay(r.payout_date)}</span></td><td className="num">{usd(r.amount_minor)}</td><td>{BORNE[r.goes_to]}<small className="muted" style={{ display: "block" }}>{r.decided_by}</small></td>
            <td><form action={undoLineAction} className="sel-row" style={{ gap: 6 }}><input type="hidden" name="payout" value={r.payout_id} /><input type="hidden" name="line" value={r.line_no} /><WhoField style={{ width: 110 }} required /><button className="btn-line" type="submit">Take back</button></form></td></tr>))}</tbody></table>
      </Panel>) : null}
  </>);
}
