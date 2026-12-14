import Link from "next/link";
import { listStays, type StayWhen } from "@/lib/queries";
import { maybeTenantId } from "@/lib/db";
import { usd } from "@/lib/format";
import { HomeSelect } from "@/components/home-select";
import { Empty, ModelPill, PageHeader, WaitingForGuesty } from "@/components/ui";

const fmt = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const CHANNEL: Record<string, string> = { airbnb: "Airbnb", vrbo: "Vrbo", direct: "Direct", wander: "Wander", other: "Other" };
const TABS: { key: StayWhen; label: string }[] = [{ key: "now", label: "Staying now" }, { key: "upcoming", label: "Upcoming" }, { key: "past", label: "Past" }];

export default async function StaysPage({ searchParams }: { searchParams: Promise<{ when?: string; channel?: string; home?: string }> }) {
  if (!(await maybeTenantId())) return (<><PageHeader title="Stays" /><WaitingForGuesty /></>);
  const sp = await searchParams;
  const when: StayWhen = sp.when === "now" || sp.when === "past" ? sp.when : "upcoming";
  const channel = sp.channel && CHANNEL[sp.channel] ? sp.channel : null;
  const home = sp.home && /^[0-9a-f-]{36}$/i.test(sp.home) ? sp.home : null;
  const { rows, counts, channels, homes } = await listStays(when, channel, home);
  if (homes.length === 0) return (<><PageHeader title="Stays" /><WaitingForGuesty /></>);
  const q = (over: Record<string, string | null>) => {
    const p = new URLSearchParams();
    const v = { when, channel, home, ...over };
    for (const [k, x] of Object.entries(v)) if (x) p.set(k, x);
    return `/stays?${p.toString()}`;
  };
  const total = rows.reduce((s: bigint, r: any) => s + BigInt(r.expected_payout_minor ?? 0), 0n);
  return (<>
    <PageHeader title="Stays" sub="Confirmed reservations from Guesty. Guest names aren't kept here on purpose; each stay shows its home, dates and booking code." />
    <div className="toolbar">
      <nav className="tabs" aria-label="When">
        {TABS.map((t) => <Link key={t.key} href={q({ when: t.key })} className={`tab${t.key === when ? " on" : ""}`}>{t.label}<span className="n">{counts[t.key]}</span></Link>)}
      </nav>
      <nav className="tabs" aria-label="Channel">
        <Link href={q({ channel: null })} className={`tab${!channel ? " on" : ""}`}>All channels</Link>
        {channels.filter((c: any) => CHANNEL[c.channel]).map((c: any) => <Link key={c.channel} href={q({ channel: c.channel })} className={`tab${channel === c.channel ? " on" : ""}`}>{CHANNEL[c.channel]}</Link>)}
      </nav>
      <div className="search"><HomeSelect homes={homes} value={home} base={q({ home: null })} /></div>
    </div>
    {rows.length === 0 ? <Empty title="No stays here">Try another filter.</Empty> : (<>
      <div className="table-wrap"><table>
        <thead><tr><th>Dates</th><th>Home</th><th>Channel</th><th className="num">Nights</th><th className="num">Expected payout</th></tr></thead>
        <tbody>{rows.map((r: any) => (
          <tr key={r.id}>
            <td><b style={{ fontWeight: 600 }}>{fmt(r.check_in)} – {fmt(r.check_out)}</b><span className="sub">{r.confirmation_code}</span></td>
            <td><Link href={`/properties/${r.property_id}`}>{r.home}</Link><span className="sub"><ModelPill model={r.model} /></span></td>
            <td>{CHANNEL[r.channel] ?? r.channel}</td>
            <td className="num">{r.nights}</td>
            <td className="num">{usd(r.expected_payout_minor)}</td>
          </tr>
        ))}</tbody>
      </table></div>
      <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>{rows.length === 150 ? "Showing the first 150. " : ""}{rows.length} stays · {usd(total)} expected from these, before any bank match.</p>
    </>)}
  </>);
}
