import Link from "next/link";
import { chargesPage } from "@/lib/spend";
import { manualChargeAction, setMarkupAction, voidChargeAction } from "@/lib/spend-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";
import { HomeSelect } from "@/components/home-select";

export const dynamic = "force-dynamic";
const SOURCE: Record<string, string> = { EXPENSE_SPLIT: "Purchase", WORK_ORDER: "Work order", MANUAL: "Added by hand" };

export default async function ChargesPage({ searchParams }: { searchParams: Promise<{ msg?: string; home?: string }> }) {
  const sp = await searchParams;
  const home = sp.home && /^[0-9a-f-]{36}$/i.test(sp.home) ? sp.home : null;
  const head = <LedgerHeader eyebrow="Owner charges" title="What each owner is billed for."
    sub="Everything billed to owners: purchases for their home, finished work orders, and anything added by hand. Each charge is on the owner's statement for its month; managed homes take it from the owner's money in trust, co-hosted homes owe it to Lumina." />;
  const d = await chargesPage(home);
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const live = d.rows.filter((c: any) => !c.voided_at);
  const total = live.reduce((a: bigint, c: any) => a + BigInt(c.total_minor), 0n);
  const earned = live.reduce((a: bigint, c: any) => a + BigInt(c.markup_minor) + BigInt(c.labor_minor), 0n);
  const def = d.markups.find((m: any) => !m.property_id);
  const back = `/charges${home ? `?home=${home}` : ""}`;
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="sel-row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
      <HomeSelect homes={d.homes.map((h) => ({ id: h.id, display_name: h.name }))} value={home} base="/charges" />
      <span className="soft" style={{ fontSize: 13 }}>{live.length} charges · {usd(total)} billed · {usd(earned)} of it is markup and labor</span>
    </div>
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.7fr) minmax(320px,1fr)", gap: 18, alignItems: "start" }}>
      <Panel title="Charges">
        {d.rows.length ? (
          <div style={{ overflowX: "auto" }}><table className="lt">
            <thead><tr><th>Date</th><th>Home</th><th>For</th><th className="num">Cost</th><th className="num">Markup</th><th className="num">Labor</th><th className="num">Owner pays</th><th /></tr></thead>
            <tbody>{d.rows.map((c: any) => (
              <tr key={c.id} style={c.voided_at ? { opacity: .5 } : undefined}>
                <td className="soft">{shortDay(c.charge_on)}</td><td>{c.home}</td>
                <td>{c.source_type === "WORK_ORDER" ? <Link href={`/work-orders/${c.source_id}`}>{c.description}</Link> : c.source_type === "EXPENSE_SPLIT" ? <Link href={`/expenses/${c.source_id}`}>{c.description}</Link> : c.description}
                  <div className="soft" style={{ fontSize: 12 }}>{SOURCE[c.source_type]} · {c.created_by}{c.voided_at ? ` · voided by ${c.voided_by}: ${c.void_reason}` : ""}</div></td>
                <td className="num">{usd(c.cost_minor)}</td><td className="num">{BigInt(c.markup_minor) ? `${usd(c.markup_minor)}` : <span className="soft">–</span>}</td>
                <td className="num">{BigInt(c.labor_minor) ? usd(c.labor_minor) : <span className="soft">–</span>}</td><td className="num"><b>{usd(c.total_minor)}</b></td>
                <td>{!c.voided_at ? <details><summary className="soft" style={{ cursor: "pointer", fontSize: 12 }}>Void</summary>
                  <form action={voidChargeAction} className="sel-row" style={{ marginTop: 6, gap: 6 }}><input type="hidden" name="charge" value={c.id} /><input type="hidden" name="back" value={back} />
                    <input name="reason" placeholder="Why" required style={{ width: 120 }} /><button className="btn-line" type="submit">Void</button></form></details> : null}</td>
              </tr>))}</tbody></table></div>
        ) : <p className="soft" style={{ margin: 0 }}>No charges yet. Approve owner-billable purchases on <Link href="/expenses">Expenses</Link> or bill a <Link href="/work-orders">work order</Link>.</p>}
      </Panel>
      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Add a charge by hand">
          <form action={manualChargeAction} style={{ display: "grid", gap: 10 }}>
            <select name="home" required defaultValue={home ?? ""} aria-label="Home"><option value="" disabled>Which home…</option>{d.homes.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}</select>
            <input name="description" placeholder="What for, e.g. Hot tub service visit" required aria-label="What for" />
            <div className="sel-row"><input name="amount" placeholder="$ amount" inputMode="decimal" required aria-label="Amount" style={{ width: 110 }} /><input name="on" type="date" aria-label="Date (today if blank)" /></div>
            <div><button className="btn-dark" type="submit">Add charge</button></div>
          </form>
          <p className="soft" style={{ fontSize: 12.5, margin: "10px 0 0" }}>No markup is added to charges entered by hand.</p>
        </Panel>
        <Panel title="Markup on materials" id="markup">
          <p style={{ margin: "0 0 10px" }}>Added to purchases and work order materials billed to owners. {def ? <>Default: <b>{def.markup_bps / 100}%</b> (since {shortDay(def.valid_from)}).</> : <>No default yet, so <b>no markup</b> is added.</>}</p>
          {d.markups.filter((m: any) => m.property_id).map((m: any) => <div key={m.property_id} className="kv"><span>{m.home}</span><span>{m.markup_bps / 100}%</span></div>)}
          <form action={setMarkupAction} className="sel-row" style={{ marginTop: 10 }}>
            <select name="home" defaultValue="" aria-label="Home"><option value="">Default (all homes)</option>{d.homes.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}</select>
            <input name="pct" placeholder="10" inputMode="decimal" required aria-label="Markup percent" style={{ width: 60 }} /><span className="soft">%</span>
            <input name="from" type="date" aria-label="Starting (today if blank)" />
            <button className="btn-line" type="submit">Save</button>
          </form>
          <p className="soft" style={{ fontSize: 12.5, margin: "8px 0 0" }}>Use what your management agreements allow. Changing it doesn&apos;t change charges already made.</p>
        </Panel>
      </div>
    </div>
  </>);
}
