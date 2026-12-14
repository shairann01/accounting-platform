import Link from "next/link";
import { ownersOverview } from "@/lib/ledger";
import { usd } from "@/lib/format";
import { LedgerHeader, Panel, photoBg } from "@/components/ledger-ui";
import { ModelPill, WaitingForGuesty, initials } from "@/components/ui";

export default async function OwnersPage() {
  const d = await ownersOverview();
  const head = (n?: number) => <LedgerHeader eyebrow="Owners" title="Every owner, every home." sub={n != null ? `${n} owners from Guesty. Amounts are this month's preview from the bookings; statements and payouts go live with the January books.` : undefined} />;
  if (!d) return (<>{head()}<WaitingForGuesty /></>);
  return (<>
    {head(d.owners.length)}
    <div className="homes">
      {d.owners.map((o: any) => (
        <Link key={o.id} href={`/owners/${o.id}`} className="home" style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ ...photoBg(o.homes[0]?.photo), height: 110, position: "relative" }}>
            <span className="avatar" style={{ position: "absolute", left: 14, bottom: -16, width: 40, height: 40, border: "3px solid #fff" }}>{initials(o.display_name)}</span>
          </div>
          <div style={{ padding: "22px 16px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
            <div><div className="home-name">{o.display_name.replace(/\s+/g, " ")}</div>
              <div className="home-meta">{o.homes.map((h: any) => h.name).join(", ")}</div></div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>{o.homes.slice(0, 2).map((h: any) => <ModelPill key={h.id} model={h.model} />)}{o.homes.some((h: any) => h.share < 10000) ? <span className="pill ghost">Co-owned</span> : null}</div>
            <div className="home-stats">
              <div><b>{usd(o.month)}</b><span>{d.m.short} preview</span></div>
              <div><b>{o.upcoming}</b><span>upcoming stays</span></div>
              <div><b>{o.homes.length}</b><span>{o.homes.length === 1 ? "home" : "homes"}</span></div>
            </div>
          </div>
        </Link>
      ))}
    </div>
  </>);
}
