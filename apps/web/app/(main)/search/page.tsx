import Link from "next/link";
import { searchAll } from "@/lib/stock";
import { usd, shortDay } from "@/lib/format";
import { LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const q = ((await searchParams).q ?? "").trim().slice(0, 80);
  const head = <LedgerHeader eyebrow="Search" title={q ? <>Results for &ldquo;{q}&rdquo;</> : "Search everything"}
    sub="Purchases, bills, owner charges, work orders, invoices, stays (by confirmation code), homes, owners and vendors. Type an amount like 186.40 to find it by amount." />;
  const form = <form action="/search" className="sel-row" style={{ marginBottom: 18 }}><input name="q" defaultValue={q} placeholder="Search…" aria-label="Search" style={{ width: 360 }} autoFocus /><button className="btn-dark" type="submit">Search</button></form>;
  if (q.length < 2) return (<>{head}{form}</>);
  const r = await searchAll(q);
  if (!r) return (<>{head}<WaitingForGuesty /></>);
  const total = Object.values(r).reduce((a, x) => a + x.length, 0);
  const sec = (title: string, n: number, body: React.ReactNode) => (n ? <Panel className="mb" title={`${title} · ${n}`}>{body}</Panel> : null);
  return (<>
    {head}{form}
    {!total ? <Panel title="Nothing found"><p className="soft" style={{ margin: 0 }}>Try fewer letters, a vendor name, a home, or an amount.</p></Panel> : null}
    {sec("Homes", r.homes.length, r.homes.map((h: any) => <div key={h.id} className="kv"><Link href={`/properties/${h.id}`}>{h.display_name}</Link></div>))}
    {sec("Owners", r.owners.length, r.owners.map((o: any) => <div key={o.id} className="kv"><Link href={`/owners/${o.id}`}>{String(o.display_name).replace(/\s+/g, " ")}</Link></div>))}
    {sec("Purchases and bills", r.expenses.length, <table className="lt"><tbody>{r.expenses.map((e: any) => <tr key={e.id}><td className="soft">{shortDay(e.d)}</td><td><Link href={`/expenses/${e.id}`}>{e.name}</Link>{e.bill_no ? <span className="soft"> · bill {e.bill_no}</span> : null}{e.note ? <span className="soft"> · {e.note}</span> : null}</td><td className="num">{usd(e.amount_minor)}</td></tr>)}</tbody></table>)}
    {sec("Owner charges", r.charges.length, <table className="lt"><tbody>{r.charges.map((c: any) => <tr key={c.id} style={c.voided_at ? { opacity: .5 } : undefined}><td className="soft">{shortDay(c.d)}</td><td>{c.source_type === "EXPENSE_SPLIT" ? <Link href={`/expenses/${c.source_id}`}>{c.description}</Link> : c.source_type === "WORK_ORDER" ? <Link href={`/work-orders/${c.source_id}`}>{c.description}</Link> : c.description}</td><td>{c.home}</td><td className="num">{usd(c.total)}</td></tr>)}</tbody></table>)}
    {sec("Work orders", r.workOrders.length, r.workOrders.map((w: any) => <div key={w.id} className="kv"><Link href={`/work-orders/${w.id}`}>#{w.number} {w.title}</Link><span className="soft">{w.home}</span></div>))}
    {sec("Co-host invoices", r.invoices.length, r.invoices.map((i: any) => <div key={i.id} className="kv"><Link href={`/cohost-invoices/${i.id}`}>#{i.number} · {String(i.owner).replace(/\s+/g, " ")}</Link><span>{usd(i.total_minor)}</span></div>))}
    {sec("Stays", r.stays.length, r.stays.map((s: any) => <div key={s.id} className="kv"><span>{s.confirmation_code} · {s.home}</span><span className="soft">{shortDay(s.ci)} to {shortDay(s.co)} · {s.channel}</span></div>))}
    {sec("Vendors", r.vendors.length, r.vendors.map((v: any) => <div key={v.id} className="kv"><Link href={`/search?q=${encodeURIComponent(v.name)}`}>{v.name}</Link></div>))}
  </>);
}
