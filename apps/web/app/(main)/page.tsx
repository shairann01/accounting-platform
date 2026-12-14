import Link from "next/link";
import { todayOverview } from "@/lib/queries";
import { usd } from "@/lib/format";
import { PageHeader, Stat, WaitingForGuesty } from "@/components/ui";
import { Icon } from "@/components/icons";
import { KIND_LABELS } from "@/lib/labels";

const TZ = "America/Los_Angeles";
const shortDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const ago = (d: Date | string | null) => {
  if (!d) return "never";
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  if (m < 2) return "just now"; if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};

function greeting() {
  const h = Number(new Date().toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: TZ }));
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export default async function TodayPage() {
  const d = await todayOverview();
  const month = new Date().toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: TZ });
  if (!d || d.k.homes === 0) {
    return (<>
      <PageHeader title={`${greeting()}.`} sub={`${month} · setting up Lumina Books`} />
      <WaitingForGuesty />
      <SetupSteps loaded={false} unset={0} booksStart={d?.k.books_start ?? null} bank={false} />
    </>);
  }
  const { k, top, arrivals, lastSync, plaid } = d;
  const headline = k.open_items === 0 ? "Nothing needs you today." : `${k.open_items} ${k.open_items === 1 ? "thing needs" : "things need"} a person.`;
  const liveBank = plaid.find((p: any) => p.environment === "production");
  return (<>
    <PageHeader title={`${greeting()}. ${headline}`}
      sub={`${month} · everything else is read automatically from Guesty, Airbnb and the bank`}
      actions={k.open_items > 0 ? <Link className="btn" href="/problems">Open the Inbox</Link> : null} />

    <div className="stats">
      <Stat label="Needs a person" value={k.open_items} tone={k.urgent ? "bad" : undefined} note={k.urgent ? `${k.urgent} urgent` : "none urgent"} />
      <Stat label="Homes" value={k.active} note={k.unset ? `${k.unset} still need setup` : "all set up"} />
      <Stat label="Guests staying now" value={<Link href="/stays?when=now" style={{ color: "inherit" }}>{k.in_house}</Link>} note={`${k.arriving} arriving in the next 30 days`} />
      <Stat label={`Payouts expected, ${month.split(" ")[0]}`} value={usd(k.month_payout)} note="from Guesty, by check-out" />
    </div>

    <div className="grid-2">
      <div className="card">
        <div className="section-title" style={{ margin: 0 }}><h2>Top of the Inbox</h2><Link href="/problems">See all</Link></div>
        {top.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>All clear.</p> : (
          <div style={{ marginTop: 6 }}>
            {top.map((e: any) => (
              <div className="kv" key={e.id}>
                <span><span className={`dot ${e.severity === "HIGH" || e.severity === "CRITICAL" ? "bad" : e.severity === "MEDIUM" ? "warn" : ""}`} /> {KIND_LABELS[e.kind] ?? e.title}
                  <span className="sub muted" style={{ display: "block", fontSize: 12, marginLeft: 14 }}>{e.property ?? "Not tied to one home"}</span></span>
                <span className="num">{e.amount_at_risk_minor != null ? usd(e.amount_at_risk_minor) : ""}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="card">
        <div className="section-title" style={{ margin: 0 }}><h2>Next arrivals</h2><Link href="/properties">All homes</Link></div>
        {arrivals.length === 0 ? <p className="muted" style={{ marginBottom: 0 }}>No upcoming stays.</p> : (
          <div style={{ marginTop: 6 }}>
            {arrivals.map((a: any, i: number) => (
              <div className="kv" key={i}>
                <span><Link href={`/properties/${a.property_id}`}>{a.home}</Link>
                  <span className="sub muted" style={{ display: "block", fontSize: 12 }}>{shortDate(a.check_in)} to {shortDate(a.check_out)} · {a.nights} nights · {a.channel}</span></span>
                <span className="num">{usd(a.expected_payout_minor)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>

    <div className="grid-2">
      <div className="card">
        <h2>Connections</h2>
        <div className="kv"><span>Guesty</span><span>{lastSync ? <><span className={`dot ${lastSync.status === "SUCCEEDED" ? "ok" : lastSync.status === "FAILED" ? "bad" : "warn"}`} /> {lastSync.status === "SUCCEEDED" ? "Healthy" : lastSync.status === "FAILED" ? "Last load failed" : "Loading"} · {ago(lastSync.finished_at ?? lastSync.started_at)}</> : "Not loaded yet"}</span></div>
        <div className="kv"><span>Bank (Plaid)</span><span>{liveBank ? <><span className="dot ok" /> {liveBank.institution_name} · {ago(liveBank.last_synced_at)}</> : <><span className="dot warn" /> Test mode only, real bank not linked yet</>}</span></div>
        <div className="kv"><span>Airbnb</span><span className="muted">From the earnings export you upload</span></div>
      </div>
      <SetupSteps loaded unset={k.unset} booksStart={k.books_start} bank={Boolean(liveBank)} />
    </div>
  </>);
}

function SetupSteps({ loaded, unset, booksStart, bank }: { loaded: boolean; unset: number; booksStart: string | null; bank: boolean }) {
  const steps = [
    { done: loaded, title: "Homes and owners loaded from Guesty", note: loaded ? "Refreshes every morning" : "Happens automatically at 5 AM Pacific" },
    { done: loaded && unset === 0, title: "Every home set up (how it works, commission)", note: unset ? `${unset} left: open Properties` : "Done" },
    { done: Boolean(booksStart), title: "Books start January 1, 2027", note: booksStart ? "Set" : "Set automatically after the first load" },
    { done: false, title: "Starting balances entered", note: <Link href="/opening">Enter what the trust account held on December 31</Link> },
    { done: bank, title: "Real trust bank account linked", note: bank ? "Done" : "Waiting on Plaid live access" },
  ];
  const firstOpen = steps.findIndex((s) => !s.done);
  return (
    <div className="card">
      <h2>Getting to January 1</h2>
      <div className="steps">
        {steps.map((s, i) => (
          <div className="step" key={i}>
            <span className={`step-mark${s.done ? " done" : i === firstOpen ? " now" : ""}`}>{s.done ? <Icon.check /> : i + 1}</span>
            <div><div style={{ fontWeight: 550 }}>{s.title}</div><div className="muted" style={{ fontSize: 12.5 }}>{s.note}</div></div>
          </div>
        ))}
      </div>
    </div>
  );
}
