import Link from "next/link";
import { reimbursementsPage } from "@/lib/payables";
import { markPaidAction, undoPaidAction } from "@/lib/payables-actions";
import { usd, shortDay } from "@/lib/format";
import { categoryLabel } from "@/lib/spend";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function ReimbursementsPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Reimbursements" title="Paying teammates back."
    sub="Purchases a teammate made with their own money. Once approved, Lumina owes them; mark it repaid after the money is sent. Add these on Expenses with &quot;A teammate's own money&quot;." />;
  const d = await reimbursementsPage();
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const owed = d.people.reduce((a, p) => a + p.owed, 0n);
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="stats" style={{ gridTemplateColumns: "repeat(3, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Owed to teammates</div><div className="stat-value">{usd(owed)}</div><div className="stat-note">Approved, not repaid</div></div>
      <div className="stat"><div className="stat-label">People owed</div><div className="stat-value">{d.people.filter((p) => p.owed > 0n).length}</div><div className="stat-note">&nbsp;</div></div>
      <div className="stat"><div className="stat-label">Waiting for approval</div><div className="stat-value">{usd(d.people.reduce((a, p) => a + p.waiting, 0n))}</div><div className="stat-note"><Link href="/expenses?tab=ready">Approve on Expenses</Link></div></div>
    </div>
    {d.people.length ? d.people.map((p) => (
      <Panel key={p.name} className="mb" title={p.name} right={<b>{usd(p.owed)} owed</b>}>
        {p.open.length ? (
          <form action={markPaidAction}>
            <input type="hidden" name="back" value="/reimbursements" />
            <table className="lt"><thead><tr><th /><th>Date</th><th>Where</th><th>What</th><th className="num">Amount</th><th>Status</th></tr></thead>
              <tbody>{p.open.map((e: any) => (
                <tr key={e.id}><td>{e.status === "APPROVED" ? <input type="checkbox" name="ids" value={e.id} defaultChecked aria-label={`Repaid ${e.merchant}`} /> : null}</td>
                  <td className="soft">{shortDay(e.spent_on)}</td><td><Link href={`/expenses/${e.id}`}>{e.vendor ?? e.merchant}</Link></td>
                  <td>{categoryLabel(e.category) || <span className="soft">Not coded yet</span>}{e.homes ? <span className="soft"> · {e.homes}</span> : null}</td>
                  <td className="num">{usd(e.amount_minor)}</td>
                  <td>{e.status === "APPROVED" ? <span className="pill warn">Owed</span> : <span className="pill trust">Needs approval</span>}</td></tr>))}</tbody></table>
            {p.owed > 0n ? <div className="sel-row" style={{ marginTop: 12 }}>
              <input name="on" type="date" defaultValue={d.today} max={d.today} required aria-label="Repaid on" />
              <input name="ref" placeholder="How (Zelle, payroll, check #)" aria-label="How" style={{ width: 200 }} />
              <button className="btn-dark" type="submit">Mark the ticked ones repaid</button></div> : null}
          </form>) : <p className="soft" style={{ margin: 0 }}>Nothing owed.</p>}
        {p.paid.length ? <details style={{ marginTop: 12 }}><summary className="soft" style={{ cursor: "pointer", fontSize: 13 }}>Repaid ({p.paid.length})</summary>
          <table className="lt" style={{ marginTop: 8 }}><tbody>{p.paid.map((e: any) => (
            <tr key={e.id}><td className="soft">{shortDay(e.spent_on)}</td><td><Link href={`/expenses/${e.id}`}>{e.vendor ?? e.merchant}</Link></td><td className="num">{usd(e.amount_minor)}</td>
              <td className="soft">Repaid {shortDay(e.settled_on)}{e.settled_ref ? ` · ${e.settled_ref}` : ""}</td>
              <td><form action={undoPaidAction}><input type="hidden" name="expense" value={e.id} /><input type="hidden" name="back" value="/reimbursements" /><button className="linkish" type="submit" style={{ fontSize: 12 }}>undo</button></form></td></tr>))}</tbody></table></details> : null}
      </Panel>
    )) : <Panel title="Nobody is owed anything"><p className="soft" style={{ margin: 0 }}>When a teammate buys something with their own money, add it on <Link href="/expenses">Expenses</Link> and pick &quot;A teammate&apos;s own money&quot;.</p></Panel>}
  </>);
}
