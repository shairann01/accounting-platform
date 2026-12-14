import Link from "next/link";
import { notFound } from "next/navigation";
import { getProperty, MODEL_LABELS } from "@/lib/queries";
import { usd } from "@/lib/format";
import { ModelPill, PageHeader, Stat } from "@/components/ui";
import { setModelAction } from "./actions";
import { Hero } from "@/components/ledger-ui";

const shortDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "2-digit", timeZone: "UTC" });
const STATUS: Record<string, string> = { confirmed: "", canceled: "bad", closed: "ghost" };

function describeTerms(terms: any): string {
  const c = terms?.commission;
  if (!c) return "Custom terms";
  const pct = `${(c.rateBps / 100).toFixed(c.rateBps % 100 ? 1 : 0)}%`;
  const base = Array.isArray(c.basis) && c.basis.includes("*") ? "of the booking" : `of ${(c.basis ?? []).join(", ").replace(/_/g, " ") || "rent"}`;
  return `${pct} ${base}${c.netOfOtaFee ? ", after platform fees" : ""}`;
}

export default async function PropertyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const d = await getProperty(id);
  if (!d) notFound();
  const current = d.models.find((m: any) => !m.valid_to);
  const defaultFrom = d.ids.find((x: any) => x.provider === "guesty")?.valid_from ?? new Date().toISOString().slice(0, 10);
  const year = new Date().getFullYear();
  const address = d.p.address?.full ?? [d.p.address?.city, d.p.address?.state].filter(Boolean).join(", ");
  return (<>
    <div className="muted" style={{ fontSize: 13 }}><Link href="/properties">All homes</Link> / {d.p.display_name}</div>
    <Hero photo={d.p.photo_url}><div><div className="eyebrow">{address || "Home"}</div><h1>{d.p.display_name}</h1></div>
      <div className="hero-actions"><Link className="btn-ghost-light" href={`/statements?h=${d.p.id}`}>Owner statement</Link><Link className="btn-ghost-light" href={`/stays?home=${d.p.id}`}>Stays</Link></div></Hero>
    <PageHeader
      title={<span style={{ display: "inline-flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}><ModelPill model={current?.operating_model ?? null} active={d.p.status === "active"} />{d.p.status !== "active" && <span className="pill ghost">{d.p.status}</span>}</span>}
      sub={address || undefined} />

    <div className="stats">
      <Stat label={`${year} stays`} value={d.year.stays} note={`${d.year.nights} nights`} />
      <Stat label={`${year} payouts (Guesty)`} value={usd(d.year.payout)} />
      <Stat label="Upcoming stays" value={d.year.upcoming} />
      <Stat label="Open items" value={d.problems.length} tone={d.problems.length ? "bad" : undefined} note={d.problems.length ? "see below" : "all clear"} />
    </div>

    <div className="grid-2">
      <div className="card">
        <h2>Owners</h2>
        {d.owners.length ? d.owners.map((o: any, i: number) => (
          <div className="kv" key={i}><span>{o.display_name}</span><span className="muted">{(o.share_bps / 100).toFixed(0)}% · since {shortDate(o.valid_from)}</span></div>
        )) : <p className="muted">No owner linked in Guesty{current?.operating_model === "ARBITRAGE" ? " (normal for Lumina's own lease)" : ""}.</p>}
        <h2 style={{ marginTop: 18 }}>Commission</h2>
        {d.terms.length ? d.terms.map((t: any, i: number) => (
          <div className="kv" key={i}><span>{describeTerms(t.terms)}</span><span className="muted">from {shortDate(t.valid_from)}</span></div>
        )) : <p className="muted" style={{ marginBottom: 0 }}>{current?.operating_model === "ARBITRAGE" ? "None: Lumina keeps the income." : "Not entered yet."}</p>}
      </div>
      <div className="card">
        <h2>How this home works</h2>
        {current
          ? <p className="muted" style={{ margin: "6px 0 4px" }}>{MODEL_LABELS[current.operating_model]} since {shortDate(current.valid_from)}, set by {current.confirmed_by}.</p>
          : <div className="notice warn" style={{ margin: "8px 0" }}>Not set yet. Nothing from this home goes into the books until it is.</div>}
        <details style={{ marginTop: 8 }} open={!current}>
          <summary className="linkish" style={{ fontSize: 13.5 }}>{current ? "Record a change" : "Set it now"}</summary>
          <form action={setModelAction} className="model">
            <input type="hidden" name="propertyId" value={id} />
            {Object.entries(MODEL_LABELS).map(([k, label]) => (
              <label key={k} className="choice"><input type="radio" name="model" value={k} required defaultChecked={current?.operating_model === k} /> <span>{label}</span></label>
            ))}
            <label>Starting <input type="date" name="validFrom" defaultValue={current ? new Date().toISOString().slice(0, 10) : defaultFrom} required /></label>
            <button type="submit">{current ? "Save change" : "Save"}</button>
          </form>
        </details>
        <h2 style={{ marginTop: 18 }}>Also known as</h2>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
          {d.ids.map((x: any, i: number) => <span key={i} className="pill ghost">{x.provider} {x.external_type}</span>)}
          {d.aliases.map((a: any, i: number) => <span key={`a${i}`} className="pill ghost" title={a.alias_kind}>{a.alias}</span>)}
        </div>
      </div>
    </div>

    {d.problems.length > 0 && (<>
      <h2>Needs a look</h2>
      <div className="table-wrap"><table><tbody>{d.problems.slice(0, 6).map((p: any, i: number) => (
        <tr key={i}><td style={{ width: 110 }}><span className={`pill ${p.severity === "HIGH" || p.severity === "CRITICAL" ? "bad" : p.severity === "MEDIUM" ? "warn" : ""}`}>{p.severity === "HIGH" || p.severity === "CRITICAL" ? "Urgent" : p.severity === "MEDIUM" ? "Soon" : "Later"}</span></td><td>{p.title}</td></tr>
      ))}</tbody></table></div>
      {d.problems.length > 6 && <Link href="/problems" style={{ marginTop: -8 }}>{d.problems.length - 6} more in the Inbox</Link>}
    </>)}

    <div className="section-title"><h2>Reservations</h2><span className="muted" style={{ fontSize: 12.5 }}>Latest 60, from Guesty</span></div>
    {d.reservations.length === 0 ? <div className="empty"><h3>No reservations yet</h3></div> : (
      <div className="table-wrap"><table>
        <thead><tr><th>Stay</th><th>Channel</th><th>Status</th><th className="num">Rent</th><th className="num">Cleaning</th><th className="num">Platform fee</th><th className="num">Tax in payout</th><th className="num">Payout</th></tr></thead>
        <tbody>{d.reservations.map((r: any) => {
          const c = r.components ?? {}; const comp = c.components ?? {};
          return (
            <tr key={r.id}>
              <td><b style={{ fontWeight: 600 }}>{shortDate(r.check_in)} – {shortDate(r.check_out)}</b><span className="sub">{r.nights} nights · {r.confirmation_code}{r.current_version > 1 ? ` · changed ${r.current_version - 1}×` : ""}</span></td>
              <td>{r.channel}</td>
              <td><span className={`pill ${STATUS[r.status] ?? ""}`}>{r.status}</span></td>
              <td className="num">{usd(comp.rent)}</td><td className="num">{usd(comp.cleaning_fee)}</td>
              <td className="num">{usd(c.otaHostFee)}</td><td className="num">{usd(c.taxesInPayout)}</td>
              <td className="num"><b style={{ fontWeight: 600 }}>{usd(r.expected_payout_minor)}</b></td>
            </tr>
          );
        })}</tbody>
      </table></div>
    )}
  </>);
}
