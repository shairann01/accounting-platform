import Link from "next/link";
import { billsPage } from "@/lib/payables";
import { addBillAction, markPaidAction, twoPeopleAction, undoPaidAction } from "@/lib/payables-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";
import { ReceiptInput } from "@/components/receipt-input";

export const dynamic = "force-dynamic";
const TABS = [["topay", "To pay"], ["approve", "To approve"], ["paid", "Paid"], ["all", "All"]] as const;
const STAGE: Record<string, { label: string; cls: string }> = { TO_APPROVE: { label: "To approve", cls: "trust" }, TO_PAY: { label: "To pay", cls: "warn" }, PAID: { label: "Paid", cls: "ok" }, VOID: { label: "Voided", cls: "" } };

export default async function BillsPage({ searchParams }: { searchParams: Promise<{ msg?: string; tab?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Bills" title="Vendor bills, from inbox to paid."
    sub="Add a vendor's invoice, say which home it was for, approve it, and mark it paid once the money has gone out through the bank or Ramp. Owner-billable lines go on the owner's statement like any purchase. Nothing here sends a payment." />;
  const d = await billsPage();
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const tab = (TABS.find(([k]) => k === sp.tab)?.[0] ?? "topay") as string;
  const of = (s: string) => d.bills.filter((b: any) => b.stage === s);
  const rows = tab === "topay" ? of("TO_PAY") : tab === "approve" ? of("TO_APPROVE") : tab === "paid" ? of("PAID") : d.bills;
  const counts: Record<string, number> = { topay: of("TO_PAY").length, approve: of("TO_APPROVE").length, paid: of("PAID").length, all: d.bills.length };
  const sum = (xs: any[]) => xs.reduce((a: bigint, b: any) => a + BigInt(b.amount_minor), 0n);
  const overdue = d.bills.filter((b: any) => b.overdue);
  const soon = d.bills.filter((b: any) => b.dueSoon);
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="stats" style={{ gridTemplateColumns: "repeat(4, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Owed to vendors</div><div className="stat-value">{usd(sum(of("TO_PAY")))}</div><div className="stat-note">{counts.topay} approved, not paid</div></div>
      <div className="stat"><div className="stat-label">Overdue</div><div className={`stat-value${overdue.length ? " bad" : ""}`}>{overdue.length}</div><div className="stat-note">{overdue.length ? usd(sum(overdue)) : "None"}</div></div>
      <div className="stat"><div className="stat-label">Due in 7 days</div><div className="stat-value">{soon.length}</div><div className="stat-note">{soon.length ? usd(sum(soon)) : "None"}</div></div>
      <div className="stat"><div className="stat-label">Waiting for approval</div><div className="stat-value">{counts.approve}</div><div className="stat-note">{usd(sum(of("TO_APPROVE")))}</div></div>
    </div>
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.7fr) minmax(320px,1fr)", gap: 18, alignItems: "start" }}>
      <Panel title={<nav className="tabs" aria-label="Bill lists">{TABS.map(([k, l]) => <Link key={k} href={`/bills?tab=${k}`} className={`tab${tab === k ? " on" : ""}`}>{l}<span className="n">{counts[k]}</span></Link>)}</nav>}>
        {rows.length ? (
          <form action={markPaidAction}>
            <input type="hidden" name="back" value={`/bills?tab=${tab}`} />
            <div style={{ overflowX: "auto" }}><table className="lt">
              <thead><tr>{tab === "topay" ? <th /> : null}<th>Vendor</th><th>Bill</th><th>Home</th><th>Due</th><th className="num">Amount</th><th>Status</th></tr></thead>
              <tbody>{rows.map((b: any) => (
                <tr key={b.id} style={b.voided_at ? { opacity: .5 } : undefined}>
                  {tab === "topay" ? <td><input type="checkbox" name="ids" value={b.id} aria-label={`Paid: ${b.vendor ?? b.merchant}`} /></td> : null}
                  <td><Link href={`/expenses/${b.id}`}>{b.vendor ?? b.merchant}</Link><div className="soft" style={{ fontSize: 12 }}>{shortDay(b.spent_on)}{b.has_receipt ? " · invoice attached" : ""}</div></td>
                  <td className="soft">{b.bill_no ?? "–"}</td>
                  <td>{b.homes ?? <span className="soft">{b.category ? "Lumina" : "Not coded yet"}</span>}</td>
                  <td>{b.due_on ? <span className={b.overdue ? "bad" : undefined}>{shortDay(b.due_on)}{b.overdue ? " · overdue" : ""}</span> : <span className="soft">–</span>}</td>
                  <td className="num"><b>{usd(b.amount_minor)}</b></td>
                  <td><span className={`pill ${STAGE[b.stage]!.cls}`}>{b.stage === "TO_APPROVE" && b.status === "NEEDS_2ND" ? "Needs 2nd approval" : STAGE[b.stage]!.label}</span>
                    {b.stage === "PAID" ? <div className="soft" style={{ fontSize: 12 }}>{shortDay(b.settled_on)}{b.settled_ref ? ` · ${b.settled_ref}` : ""}
                      {" · "}<button className="linkish" formAction={undoPaidAction} name="expense" value={b.id} style={{ fontSize: 12 }}>undo</button></div> : null}</td>
                </tr>))}</tbody></table></div>
            {tab === "topay" ? (
              <div className="sel-row" style={{ marginTop: 12 }}>
                <input name="on" type="date" defaultValue={d.today} max={d.today} required aria-label="Paid on" />
                <input name="ref" placeholder="How (ACH, check #, Ramp)" aria-label="Payment reference" style={{ width: 200 }} />
                <button className="btn-dark" type="submit">Mark the ticked ones paid</button>
              </div>) : null}
          </form>
        ) : <p className="soft" style={{ margin: 0 }}>{tab === "topay" ? "Nothing approved and waiting to be paid." : tab === "approve" ? "No bills waiting. New bills land here after you add them." : "No bills yet."}</p>}
      </Panel>
      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Add a bill">
          <form action={addBillAction} style={{ display: "grid", gap: 10 }}>
            <input name="vendor" placeholder="From (e.g. Blue Wave Pools)" required aria-label="Vendor" />
            <div className="sel-row">
              <input name="billno" placeholder="Invoice #" aria-label="Invoice number" style={{ width: 120 }} />
              <input name="amount" placeholder="$ amount" inputMode="decimal" required aria-label="Amount" style={{ width: 110 }} />
            </div>
            <div className="sel-row">
              <label className="soft" style={{ fontSize: 12.5, display: "grid", gap: 4 }}>Bill date<input name="date" type="date" defaultValue={d.today} required /></label>
              <label className="soft" style={{ fontSize: 12.5, display: "grid", gap: 4 }}>Due<input name="due" type="date" /></label>
            </div>
            <input name="note" placeholder="Note (optional)" aria-label="Note" />
            <label className="soft" style={{ fontSize: 12.5, display: "grid", gap: 4 }}>The invoice (photo or PDF, optional)<ReceiptInput /></label>
            <div><button className="btn-dark" type="submit">Add bill</button></div>
          </form>
          <p className="soft" style={{ fontSize: 12.5, margin: "10px 0 0" }}>The same invoice number from the same vendor can&apos;t be added twice.</p>
        </Panel>
        <Panel title="Two-person approval" id="approvals">
          <p style={{ margin: "0 0 10px" }}>{d.over ? <>Bills, purchases and cleaner pay runs over <b>{usd(d.over)}</b> need two different people to approve.</> : <>One approval is enough right now.</>}</p>
          <form action={twoPeopleAction} className="sel-row">
            <input name="over" placeholder="$ amount, e.g. 2500" inputMode="decimal" defaultValue={d.over ? (Number(d.over) / 100).toString() : ""} aria-label="Two people over" style={{ width: 160 }} />
            <button className="btn-line" type="submit">Save</button>
          </form>
          <p className="soft" style={{ fontSize: 12.5, margin: "10px 0 0" }}>Leave it empty for one approver. People need their own sign-in for this to mean anything (see <Link href="/team">Team</Link>).</p>
        </Panel>
      </div>
    </div>
  </>);
}
