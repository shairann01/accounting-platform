import Link from "next/link";
import { listProperties } from "@/lib/queries";
import { maybeTenantId } from "@/lib/db";
import { usd } from "@/lib/format";
import { BADGE_COLORS, Empty, MODEL_SHORT, ModelPill, PageHeader, WaitingForGuesty, initials } from "@/components/ui";

const FILTERS: { key: string; label: string; test: (m: string | null, active: boolean) => boolean }[] = [
  { key: "all", label: "All", test: () => true },
  { key: "managed", label: "Managed", test: (m) => m === "CUSTODIAL" },
  { key: "cohost", label: "Co-hosted", test: (m) => m === "NON_CUSTODIAL_SPLIT" || m === "NON_CUSTODIAL_INVOICE" },
  { key: "own", label: "Lumina's own", test: (m) => m === "ARBITRAGE" },
  { key: "setup", label: "Needs setup", test: (m, a) => a && !m },
  { key: "inactive", label: "Inactive", test: (_m, a) => !a },
];

export default async function PropertiesPage({ searchParams }: { searchParams: Promise<{ show?: string; q?: string }> }) {
  if (!(await maybeTenantId())) return (<><PageHeader title="Properties" /><WaitingForGuesty /></>);
  const sp = await searchParams;
  const year = new Date().getFullYear();
  const all = await listProperties(year);
  if (all.length === 0) return (<><PageHeader title="Properties" /><WaitingForGuesty /></>);
  const show = FILTERS.find((f) => f.key === sp.show) ?? FILTERS[0];
  const q = (sp.q ?? "").trim().toLowerCase();
  const base = show.key === "all" ? all.filter((r) => r.status === "active" || q) : all.filter((r) => show.test(r.model, r.status === "active"));
  const visible = base.filter((r) => !q || r.name.toLowerCase().includes(q) || (r.state ?? "").toLowerCase() === q);
  const inactiveCount = all.filter((r) => r.status !== "active").length;
  const href = (key: string) => `/properties?show=${key}${q ? `&q=${encodeURIComponent(q)}` : ""}`;
  return (<>
    <PageHeader title="Properties" sub={`${all.filter((r) => r.status === "active").length} active homes from Guesty${inactiveCount ? `, ${inactiveCount} inactive` : ""}. Click a home for its owners, setup and reservations.`} />
    <div className="toolbar">
      <nav className="tabs" aria-label="Filter homes">
        {FILTERS.map((f) => {
          const n = all.filter((r) => (f.key === "all" ? r.status === "active" : f.test(r.model, r.status === "active"))).length;
          if (n === 0 && f.key !== "all") return null;
          return <Link key={f.key} href={href(f.key)} className={`tab${f.key === show.key ? " on" : ""}`}>{f.label}<span className="n">{n}</span></Link>;
        })}
      </nav>
      <form className="search" role="search" action="/properties">
        <input type="search" name="q" defaultValue={sp.q ?? ""} placeholder="Search homes" aria-label="Search homes" />
        {show.key !== "all" && <input type="hidden" name="show" value={show.key} />}
      </form>
    </div>
    {visible.length === 0 ? <Empty title="No homes match">Try another filter or clear the search.</Empty> : (
      <div className="homes">
        {visible.map((r) => {
          const tone = r.model ? MODEL_SHORT[r.model]?.cls ?? "ghost" : r.status === "active" ? "warn" : "ghost";
          const [bg, fg] = BADGE_COLORS[tone] ?? BADGE_COLORS.ghost;
          return (
            <Link key={r.id} href={`/properties/${r.id}`} className={`home${r.status !== "active" ? " inactive" : ""}`}>
              <div className="home-top">
                <span className="home-badge" style={{ background: bg, color: fg }}>{initials(r.name)}</span>
                <div style={{ minWidth: 0 }}>
                  <div className="home-name">{r.name}</div>
                  <div className="home-meta">{r.state ?? "No state"} · {r.owners ? `${r.owners} owner${r.owners > 1 ? "s" : ""}` : r.model === "ARBITRAGE" ? "Lumina's lease" : "no owner"}</div>
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <ModelPill model={r.model} active={r.status === "active"} />
                {r.problems > 0 && <span className="pill bad">{r.problems} to check</span>}
              </div>
              <div className="home-stats">
                <div><b>{r.stays}</b><span>{year} stays</span></div>
                <div><b>{r.upcoming}</b><span>upcoming</span></div>
                <div><b>{usd(r.payoutMinor).replace(/\.\d\d$/, "")}</b><span>{year} payouts</span></div>
              </div>
            </Link>
          );
        })}
      </div>
    )}
    <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>Payouts are what Guesty expects to be paid, before any bank match. Stays count confirmed reservations by check-out date.</p>
  </>);
}
