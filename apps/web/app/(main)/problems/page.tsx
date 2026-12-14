import Link from "next/link";
import { listProblems, shellCounts } from "@/lib/queries";
import { maybeTenantId } from "@/lib/db";
import { usd } from "@/lib/format";
import { Empty, PageHeader, Stat, WaitingForGuesty } from "@/components/ui";
import { Icon } from "@/components/icons";
import { KIND_LABELS } from "@/lib/labels";

const SEV_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"];
const sevTone = (s: string) => (s === "HIGH" || s === "CRITICAL" ? "bad" : s === "MEDIUM" ? "warn" : "");
const SEV_WORD: Record<string, string> = { CRITICAL: "Urgent", HIGH: "Urgent", MEDIUM: "Soon", LOW: "When you can", INFO: "FYI" };

export default async function InboxPage() {
  if (!(await maybeTenantId()) || !(await shellCounts()).ready) return (<><PageHeader title="Still open" /><WaitingForGuesty /></>);
  const { items } = await listProblems();
  const groups = new Map<string, any[]>();
  for (const e of items) { const g = groups.get(e.kind) ?? []; g.push(e); groups.set(e.kind, g); }
  const ordered = [...groups.entries()].sort((a, b) =>
    SEV_ORDER.indexOf(a[1][0].severity) - SEV_ORDER.indexOf(b[1][0].severity) || b[1].length - a[1].length);
  const urgent = items.filter((e: any) => e.severity === "HIGH" || e.severity === "CRITICAL").length;
  const atRisk = items.reduce((s: bigint, e: any) => s + (e.amount_at_risk_minor != null ? BigInt(e.amount_at_risk_minor) : 0n), 0n);
  return (<>
    <PageHeader title="Still open" sub="Things the system won't guess about. Each one waits for a person; nothing is assigned automatically." />
    {items.length === 0 ? <Empty title="All clear" icon={<Icon.check />}>Nothing needs a person right now.</Empty> : (<>
      <div className="stats">
        <Stat label="Open items" value={items.length} />
        <Stat label="Urgent" value={urgent} tone={urgent ? "bad" : undefined} />
        <Stat label="Kinds of problem" value={ordered.length} />
        <Stat label="Booking money involved" value={usd(atRisk)} note="sum of the bookings these touch" />
      </div>
      <div className="inbox">
        {ordered.map(([kind, list], gi) => {
          const sev = list[0].severity as string;
          const sum = list.reduce((s: bigint, e: any) => s + (e.amount_at_risk_minor != null ? BigInt(e.amount_at_risk_minor) : 0n), 0n);
          return (
            <details className="group" key={kind} open={gi < 2}>
              <summary>
                <span className={`sev ${sevTone(sev)}`} style={{ height: 36 }} />
                <div>
                  <div className="item-title">{KIND_LABELS[kind] ?? kind}</div>
                  <div className="item-where">{list.length} open · {SEV_WORD[sev] ?? sev}{sum ? ` · ${usd(sum)}` : ""}</div>
                </div>
                <span className="chev"><Icon.chev /></span>
              </summary>
              <div className="rows">
                {list.map((e: any) => (
                  <div className="row" key={e.id}>
                    <span>{e.title}{e.property_id ? <> · <Link href={`/properties/${e.property_id}`}>{e.property}</Link></> : null}</span>
                    <span className="num muted">{e.amount_at_risk_minor != null ? usd(e.amount_at_risk_minor) : ""}</span>
                  </div>
                ))}
              </div>
            </details>
          );
        })}
      </div>
    </>)}
  </>);
}
