import Link from "next/link";
import { booksOverview } from "@/lib/queries";
import { trustLedger } from "@/lib/ledger";
import { usd, shortDay } from "@/lib/format";
import { LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

const longDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const cell = (v: bigint) => (v ? usd(v) : <span className="soft">–</span>);

export default async function BooksPage() {
  const tl = await trustLedger();
  const head = <LedgerHeader eyebrow="Ledger" title="The trust account, to the cent." sub="Every dollar in the trust account belongs to someone: an owner, a guest, the tax office, or Lumina. Ledger posts each bank line as it comes in and checks the books against the bank." />;
  if (!tl) return (<>{head}<WaitingForGuesty /></>);
  const { books, violations } = await booksOverview();
  const gap = tl.bank ? tl.bank.balance - tl.cash : null;
  const shortfall = tl.checks.some((c: any) => c.invariant === "trust_shortfall_due_to_operating_debit");
  return (<>
    {head}
    <div className="stats" style={{ gridTemplateColumns: "repeat(5, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Trust cash in the books</div><div className="stat-value">{usd(tl.cash)}</div>
        <div className="stat-note">{tl.bank ? (gap === 0n ? <span className="pill ok">Matches the bank</span> : <span className="pill warn">Bank says {usd(tl.bank.balance)}</span>) : "No bank lines yet"}{tl.lastBank ? ` · bank to ${shortDay(tl.lastBank)}` : ""}</div></div>
      <div className="stat"><div className="stat-label">Owed to owners</div><div className="stat-value">{usd(tl.owed)}</div><div className="stat-note">{tl.owners.filter((o) => o.owed !== 0n).length} owners</div></div>
      <div className="stat"><div className="stat-label">Lumina's fees in trust</div><div className={`stat-value${tl.lumina < 0n ? " bad" : ""}`}>{usd(tl.lumina)}</div><div className="stat-note">{tl.lumina < 0n ? "Lumina took more than it has earned" : "Earned, not yet moved out"}</div></div>
      <div className="stat"><div className="stat-label">Taxes and guest deposits</div><div className="stat-value">{usd(tl.taxes + tl.deposits)}</div><div className="stat-note">Held until filed or refunded</div></div>
      <div className="stat"><div className="stat-label">Not explained yet</div><div className={`stat-value${tl.suspense !== 0n ? " bad" : ""}`}>{usd(tl.suspense)}</div><div className="stat-note">{tl.suspense === 0n ? "Nothing in suspense" : <Link href="/problems">See what's open</Link>}</div></div>
    </div>
    {!tl.booksStart ? null : !tl.entries.length ? (
      <Panel title="Getting started"><p style={{ margin: 0 }}>The books start on {longDay(tl.booksStart)}. Add the <Link href="/opening">starting balances</Link>, then upload the trust account's transactions on <Link href="/bank">Bank &amp; cards</Link>. Every line gets posted here.</p></Panel>
    ) : null}
    {shortfall ? <div className="notice warn" role="status" style={{ marginBottom: 18 }}>Lumina has moved out more than it has earned so far ({usd(-tl.lumina)} over). That money belongs to owners until more of Lumina's fees come in, or it's moved back.</div> : null}
    <div className="cols-main">
      <Panel title={`Entries since ${tl.booksStart ? shortDay(tl.booksStart) : "the start"}`} right={`${tl.entries.length}${tl.entries.length === 60 ? "+" : ""}`}>
        {tl.entries.length === 0 ? <p className="muted" style={{ margin: 0 }}>Nothing posted yet.</p> : (
          <div style={{ overflowX: "auto" }}><table className="lt">
            <thead><tr><th>Date</th><th>What</th><th className="num">Bank</th><th className="num">Owners</th><th className="num">Lumina</th><th className="num">Taxes, deposits</th><th className="num">Not explained</th></tr></thead>
            <tbody>{tl.entries.map((e) => (
              <tr key={e.id}><td className="soft">{shortDay(e.d)}</td><td>{e.kind === "OPENING" ? <b>Starting balances</b> : e.memo}{e.kind === "ADJUSTMENT" ? <small className="muted" style={{ display: "block", fontSize: 12 }}>correction</small> : null}</td>
                <td className="num">{cell(e.cash)}</td><td className="num">{cell(e.owners)}</td><td className="num">{cell(e.lumina)}</td><td className="num">{cell(e.held)}</td><td className="num">{cell(e.suspense)}</td></tr>))}</tbody>
          </table></div>)}
        <p className="ghost-note" style={{ margin: "12px 0 0" }}>Positive means money in or owed to that person; negative means paid out or taken. Each row came from one bank line or one stay and can be traced to it.</p>
      </Panel>
      <div className="stack">
        <Panel title="Owners' balances" right={usd(tl.owed)}>
          {tl.owners.length === 0 ? <p className="muted" style={{ margin: 0 }}>Shows once starting balances are in.</p> :
            tl.owners.map((o) => (
              <div className="legend-row" key={`${o.id}${o.home}`} style={{ alignItems: "flex-start", padding: "8px 0" }}><span>{o.name}<small className="muted" style={{ display: "block", fontSize: 12 }}>{o.home} · started {usd(o.opening)} · in {usd(o.credited)} · paid {usd(o.paid)}</small></span><b>{usd(o.owed)}</b></div>))}
        </Panel>
        <Panel title="Checks" right={violations.length === 0 ? <span className="pill ok">All passing</span> : <span className="pill bad">{violations.length} to look at</span>}>
          <p style={{ margin: 0 }}>Every entry balances, owners never borrow from each other, and Lumina's share in trust never goes below zero. Ledger runs these checks after every upload and every night.</p>
        </Panel>
      </div>
    </div>
    <details style={{ marginTop: 18 }}><summary className="muted">All accounts (trial balance)</summary>
      {books.map((b) => (
        <div key={b.entity} style={{ marginTop: 10 }}><div style={{ overflowX: "auto" }}><table className="lt">
          <thead><tr><th>Book</th><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
          <tbody>{b.rows.filter((r) => r.balance !== 0n).map((r) => (
            <tr key={`${r.book}${r.code}`}><td>{r.book === "TRUST" ? "Trust" : "Lumina"}</td><td>{r.code} {r.name}</td><td className="num">{r.balance > 0n ? usd(r.balance) : ""}</td><td className="num">{r.balance < 0n ? usd(-r.balance) : ""}</td></tr>))}</tbody>
        </table></div></div>))}
    </details>
  </>);
}
