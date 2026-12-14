import Link from "next/link";
import { listOwners } from "@/lib/queries";
import { maybeTenantId } from "@/lib/db";
import { BADGE_COLORS, Empty, ModelPill, PageHeader, WaitingForGuesty, initials } from "@/components/ui";

export default async function OwnersPage() {
  if (!(await maybeTenantId())) return (<><PageHeader title="Owners" /><WaitingForGuesty /></>);
  const owners = await listOwners();
  return (<>
    <PageHeader title="Owners" sub={`${owners.length} owners linked to homes in Guesty. Statements and payouts will appear here once the books start.`} />
    {owners.length === 0 ? <Empty title="No owners yet">Owners come from Guesty. They appear here after the next morning load.</Empty> : (
      <div className="homes">
        {owners.map((o: any) => {
          const [bg, fg] = BADGE_COLORS.trust;
          return (
            <div key={o.id} className="home">
              <div className="home-top">
                <span className="home-badge" style={{ background: bg, color: fg, borderRadius: "50%" }}>{initials(o.display_name)}</span>
                <div style={{ minWidth: 0 }}>
                  <Link href={`/owners/${o.id}`} className="home-name" style={{ color: "var(--ink)" }}>{o.display_name.replace(/\s+/g, " ")}</Link>
                  <div className="home-meta">{o.homes.length} home{o.homes.length > 1 ? "s" : ""}</div>
                </div>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6, borderTop: "1px solid var(--line-2)", paddingTop: 10 }}>
                {o.homes.map((h: any) => (
                  <div key={h.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
                    <Link href={`/properties/${h.id}`}>{h.name}</Link>
                    <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      {h.share < 10000 && <span className="muted" style={{ fontSize: 12 }}>{h.share / 100}%</span>}
                      <ModelPill model={h.model} active={h.status === "active"} />
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    )}
  </>);
}
