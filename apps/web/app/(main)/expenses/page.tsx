import Link from "next/link";
import { expensesPage, categoryLabel, rampPanel } from "@/lib/spend";
import { addExpenseAction, approveReadyAction, cardDefaultAction, importCardFileAction, pullRampAction, retireExpenseRuleAction } from "@/lib/spend-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";

const STATUS: Record<string, { label: string; cls: string }> = {
  NEEDS_CODING: { label: "Needs coding", cls: "warn" }, NEEDS_RECEIPT: { label: "Needs receipt", cls: "warn" },
  READY: { label: "Ready to approve", cls: "trust" }, NEEDS_2ND: { label: "Needs 2nd approval", cls: "trust" }, APPROVED: { label: "Approved", cls: "ok" }, VOID: { label: "Voided", cls: "" },
};
const TABS = [["todo", "To do"], ["ready", "Ready to approve"], ["approved", "Approved"], ["all", "All"], ["rules", "Rules"]] as const;

export default async function ExpensesPage({ searchParams }: { searchParams: Promise<{ msg?: string; tab?: string; q?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Expenses" title="Every purchase, tagged to a home."
    sub="Card charges, bank payments and money people spent themselves. Say which home each one was for and whether the owner pays; approved lines bill the owner (with your markup) on their statement. Nothing here pays anyone." />;
  const d = await expensesPage();
  const ramp = await rampPanel();
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const tab = (TABS.find(([k]) => k === sp.tab)?.[0] ?? "todo") as string;
  const q = (sp.q ?? "").trim().toLowerCase();
  const by = (s: string[]) => d.rows.filter((r: any) => s.includes(r.status));
  const counts = { todo: by(["NEEDS_CODING", "NEEDS_RECEIPT"]).length, ready: by(["READY", "NEEDS_2ND"]).length, approved: by(["APPROVED"]).length, all: d.rows.length, rules: d.rules.length };
  const monthStart = new Date().toISOString().slice(0, 7) + "-01";
  const billedMonth = d.rows.filter((r: any) => r.status === "APPROVED" && r.spent_on >= monthStart).reduce((a: bigint, r: any) => a + BigInt(r.billable_minor), 0n);
  let rows = tab === "todo" ? by(["NEEDS_CODING", "NEEDS_RECEIPT"]) : tab === "ready" ? by(["READY", "NEEDS_2ND"]) : tab === "approved" ? by(["APPROVED"]) : d.rows;
  if (q) rows = rows.filter((r: any) => `${r.merchant} ${r.vendor ?? ""} ${r.homes ?? ""} ${categoryLabel(r.category)} ${r.note ?? ""}`.toLowerCase().includes(q));
  const today = new Date().toISOString().slice(0, 10);
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="stats" style={{ gridTemplateColumns: "repeat(4, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Need coding</div><div className="stat-value">{by(["NEEDS_CODING"]).length}</div><div className="stat-note">Which home, what it was</div></div>
      <div className="stat"><div className="stat-label">Need a receipt</div><div className="stat-value">{by(["NEEDS_RECEIPT"]).length}</div><div className="stat-note">Over $75</div></div>
      <div className="stat"><div className="stat-label">Ready to approve</div><div className="stat-value">{counts.ready}</div><div className="stat-note">{usd(by(["READY"]).reduce((a: bigint, r: any) => a + BigInt(r.amount_minor), 0n))}</div></div>
      <div className="stat"><div className="stat-label">Billed to owners this month</div><div className="stat-value">{usd(billedMonth)}</div><div className="stat-note"><Link href="/owner-check">Owner billing check</Link></div></div>
    </div>

    <div className="card" style={{ padding: "16px 20px", marginBottom: 18, display: "flex", gap: 16, alignItems: "center", flexWrap: "wrap" }}>
      <div style={{ flex: 1, minWidth: 260 }}>
        <div className="eyebrow" style={{ marginBottom: 4 }}>Ramp feed</div>
        {!ramp.configured ? (<>
          <div style={{ fontWeight: 600 }}>Not connected yet. Once it is, Ramp card purchases land here by themselves every morning.</div>
          <details style={{ marginTop: 6 }}><summary className="soft" style={{ cursor: "pointer" }}>How to connect Ramp (about 5 minutes, needs a Ramp admin)</summary>
            <ol className="soft" style={{ fontSize: 13, margin: "8px 0 0", paddingLeft: 18, lineHeight: 1.6 }}>
              <li>In Ramp, open Settings, then Ramp Developer, then Apps (app.ramp.com/settings/ramp-developer).</li>
              <li>Click Create new app (or Start building), name it &quot;Lumina Ledger&quot;, accept the terms and create it.</li>
              <li>Under Grant types, turn on Client credentials.</li>
              <li>Under Scopes, click Configure allowed scopes and tick only transactions:read and receipts:read. Nothing else.</li>
              <li>Copy the Client ID and Client Secret. Don&apos;t paste them in chat.</li>
              <li>In Vercel, open accounting-platform, then Settings, then Environment Variables. Add RAMP_CLIENT_ID and RAMP_CLIENT_SECRET (tick Sensitive), Save.</li>
              <li>Open Deployments, click the three dots on the top one, then Redeploy. Come back here and press Pull from Ramp now.</li>
            </ol></details>
        </>) : ramp.status?.last_error ? (
          <div><span className="pill warn">Last pull failed</span> <span className="soft">{ramp.status.last_error}</span></div>
        ) : (
          <div><span className="pill ok">Connected</span> <span className="soft">{ramp.status?.last_ok_at ? `Last pulled ${new Date(ramp.status.last_ok_at).toLocaleString("en-US", { timeZone: "America/Phoenix", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}. ${ramp.linked} purchases from Ramp so far.` : "Not pulled yet."} Settled purchases from {d.start ? shortDay(d.start) : "the books start"} on, with memos and receipts. Read-only: nothing is changed or paid in Ramp.</span></div>
        )}
      </div>
      {ramp.configured && <form action={pullRampAction}><button className="btn-dark" type="submit">Pull from Ramp now</button></form>}
    </div>

    <div className="sel-row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
      <nav className="tabs" aria-label="Expense lists">{TABS.map(([k, l]) => <Link key={k} href={`/expenses?tab=${k}`} className={`tab${tab === k ? " on" : ""}`}>{l}<span className="n">{counts[k as keyof typeof counts]}</span></Link>)}</nav>
      {tab !== "rules" ? <form className="sel-row" style={{ gap: 6 }}><input type="hidden" name="tab" value={tab} /><input name="q" defaultValue={sp.q ?? ""} placeholder="Search merchant, home, note" aria-label="Search expenses" style={{ width: 240 }} /><button className="btn-line" type="submit">Search</button></form> : null}
    </div>

    {tab === "rules" ? (
      <Panel title="Rules" right={`${d.rules.length} active`}>
        <p style={{ margin: "0 0 12px" }}>Rules fill in new purchases by themselves. They're learned when someone ticks "Remember for this merchant" while coding a purchase, or you can <Link href="/rules#card">build and edit them on the Rules page</Link>. A card can also have a home it always belongs to.</p>
        {d.rules.length ? (
          <table className="lt"><thead><tr><th>When</th><th>Fill in</th><th className="num">Used</th><th /></tr></thead>
            <tbody>{d.rules.map((r: any) => (
              <tr key={r.id}><td>{r.card_last4 ? <>Card ending <b>{r.card_last4}</b></> : <>Merchant starts with <b>{r.match_text}</b></>}</td>
                <td className="soft">{[r.vendor, r.category ? categoryLabel(r.category) : null, r.home, r.owner_billable == null ? null : r.owner_billable ? "owner pays" : "Lumina pays"].filter(Boolean).join(" · ")}</td>
                <td className="num">{r.uses}</td>
                <td style={{ textAlign: "right" }}><form action={retireExpenseRuleAction}><input type="hidden" name="rule" value={r.id} /><button className="btn-line" type="submit">Turn off</button></form></td></tr>))}</tbody></table>
        ) : <p className="soft" style={{ margin: 0 }}>No rules yet.</p>}
        <form action={cardDefaultAction} className="sel-row" style={{ marginTop: 16 }}>
          <span className="soft" style={{ fontSize: 13 }}>Card ending</span><input name="card" placeholder="1234" pattern="[0-9]{4}" required style={{ width: 70 }} />
          <span className="soft" style={{ fontSize: 13 }}>always belongs to</span>
          <select name="home" defaultValue=""><option value="">No home (remove)</option>{d.homes.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}</select>
          <button className="btn-line" type="submit">Save</button>
        </form>
      </Panel>
    ) : (
      <Panel title={TABS.find(([k]) => k === tab)![1]} right={`${rows.length} purchase${rows.length === 1 ? "" : "s"}`}>
        {rows.length ? (
          <form action={approveReadyAction}>
            <div style={{ overflowX: "auto" }}><table className="lt">
              <thead><tr>{tab === "ready" ? <th style={{ width: 28 }} /> : null}<th>Date</th><th>Merchant</th><th>Home</th><th>Category</th><th className="num">Amount</th><th className="num">Owner pays</th><th>Receipt</th><th>Status</th></tr></thead>
              <tbody>{rows.map((r: any) => (
                <tr key={r.id}>
                  {tab === "ready" ? <td><input type="checkbox" name="ids" value={r.id} defaultChecked aria-label={`Approve ${r.merchant}`} /></td> : null}
                  <td className="soft">{shortDay(r.spent_on)}</td>
                  <td><Link href={`/expenses/${r.id}`}><b>{r.vendor ?? r.merchant}</b></Link>{r.vendor && r.vendor.toUpperCase() !== r.merchant.toUpperCase() ? <div className="soft" style={{ fontSize: 12 }}>{r.merchant}</div> : null}
                    {r.duplicate_of && r.status !== "VOID" ? <div><span className="pill warn">Possible duplicate</span></div> : null}</td>
                  <td>{r.homes ?? (r.allocation === "BUSINESS" ? <span className="soft">Lumina (business)</span> : <span className="soft">–</span>)}</td>
                  <td className="soft">{categoryLabel(r.category) || "–"}</td>
                  <td className="num">{usd(r.amount_minor)}</td>
                  <td className="num">{BigInt(r.billable_minor) ? usd(r.billable_minor) : <span className="soft">–</span>}</td>
                  <td>{r.has_receipt ? <a href={`/receipts/${r.receipt_id}`} target="_blank">View</a> : r.no_receipt_reason ? <span className="soft" title={r.no_receipt_reason}>None (noted)</span> : <span className="soft">–</span>}</td>
                  <td><span className={`pill ${STATUS[r.status]!.cls}`}>{STATUS[r.status]!.label}</span></td>
                </tr>))}</tbody>
            </table></div>
            {tab === "ready" ? <div className="sel-row" style={{ marginTop: 12 }}><button className="btn-dark" type="submit">Approve the ticked ones</button><span className="soft" style={{ fontSize: 13 }}>Owner-billable lines go on owners&apos; statements with your markup.</span></div> : null}
          </form>
        ) : <p className="soft" style={{ margin: 0 }}>{tab === "todo" ? "Nothing waiting. New purchases show up here to code." : "Nothing here yet."}</p>}
      </Panel>
    )}

    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(380px, 1fr))", gap: 18, marginTop: 18 }}>
      <Panel title="Add a purchase">
        <form action={addExpenseAction} style={{ display: "grid", gap: 10 }}>
          <div className="sel-row">
            <input name="date" type="date" defaultValue={today} min={d.start ?? undefined} required aria-label="Date" />
            <input name="merchant" placeholder="Where (e.g. Home Depot)" required aria-label="Merchant" style={{ flex: 1, minWidth: 160 }} />
            <input name="amount" placeholder="$ amount" required aria-label="Amount" inputMode="decimal" style={{ width: 110 }} />
          </div>
          <div className="sel-row">
            <select name="paid" defaultValue="LUMINA_CARD" aria-label="Paid with"><option value="LUMINA_CARD">Lumina card (Ramp or other)</option><option value="LUMINA_BANK">Lumina bank account</option><option value="PERSONAL">Lumina owner&apos;s own money</option><option value="TEAM">A teammate&apos;s own money</option></select>
            <input name="paidfor" placeholder="Teammate who paid" aria-label="Teammate who paid (if their own money)" style={{ width: 150 }} />
            <input name="card" placeholder="Card last 4" pattern="[0-9]{4}" aria-label="Card last 4" style={{ width: 110 }} />
            <input name="note" placeholder="Note (optional)" aria-label="Note" style={{ flex: 1, minWidth: 140 }} />
          </div>
          <div><button className="btn-dark" type="submit">Add</button></div>
        </form>
        <p className="soft" style={{ fontSize: 12.5, margin: "10px 0 0" }}>A vendor sent an invoice? Add it on <Link href="/bills">Bills</Link>. A teammate paid? Pick &quot;A teammate&apos;s own money&quot; and they show on <Link href="/reimbursements">Reimbursements</Link>. Paid from the trust account? Those come in with the bank lines and are sorted on the <Link href="/books#sort">Ledger</Link> page instead.</p>
      </Panel>
      <Panel title="No Ramp? Bring in a card file">
        <form action={importCardFileAction} style={{ display: "grid", gap: 10 }}>
          <input type="file" name="file" accept=".csv,text/csv" required aria-label="Card CSV file" />
          <div className="sel-row"><select name="paid" defaultValue="LUMINA_CARD" aria-label="Paid with"><option value="LUMINA_CARD">Lumina card</option><option value="LUMINA_BANK">Lumina bank account</option></select>
            <button className="btn-dark" type="submit">Add purchases</button></div>
        </form>
        <p className="soft" style={{ fontSize: 12.5, margin: "10px 0 0" }}>For cards that aren&apos;t on Ramp: a CSV export from Amex, Chase, Capital One or most banks. Payments to the card are skipped, and purchases already here aren&apos;t added twice. Purchases from before {d.start ? shortDay(d.start) : "the books start"} are left out.</p>
      </Panel>
    </div>
  </>);
}
