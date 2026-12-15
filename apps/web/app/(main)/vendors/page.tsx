import { vendorsPage } from "@/lib/stock";
import { mergeVendorsAction } from "@/lib/stock-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function VendorsPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Vendors" title="One name per business."
    sub="Everyone Lumina pays, with how often and how much. Names that look like the same business are grouped so you can merge them; purchases and rules move to the name you keep. Nothing is deleted." />;
  const d = await vendorsPage();
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const active = d.vendors.filter((v: any) => !v.merged_into);
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <Panel className="mb" title={`Look like the same business · ${d.groups.length}`}>
      {d.groups.length ? d.groups.map((g: any[], n: number) => (
        <form key={n} action={mergeVendorsAction} style={{ borderBottom: "1px solid var(--line)", padding: "10px 0" }}>
          <table className="lt"><thead><tr><th>Keep</th><th>Merge</th><th>Name</th><th className="num">Purchases</th><th className="num">Spent</th></tr></thead>
            <tbody>{g.map((v: any, i: number) => (
              <tr key={v.id}><td><input type="radio" name="keep" value={v.id} defaultChecked={i === 0} aria-label={`Keep ${v.name}`} /></td>
                <td><input type="checkbox" name="ids" value={v.id} defaultChecked={i > 0} aria-label={`Merge ${v.name}`} /></td>
                <td>{v.name}</td><td className="num">{v.uses}</td><td className="num">{usd(v.spent)}</td></tr>))}</tbody></table>
          <button className="btn-dark" type="submit" style={{ marginTop: 8 }}>Merge</button>
        </form>)) : <p className="soft" style={{ margin: 0 }}>No look-alike names right now.</p>}
    </Panel>
    <Panel title={`All vendors · ${active.length}`}>
      {d.vendors.length ? <table className="lt"><thead><tr><th>Name</th><th className="num">Purchases</th><th className="num">Approved spend</th><th>Last used</th><th className="num">Rules</th></tr></thead>
        <tbody>{d.vendors.map((v: any) => (
          <tr key={v.id} style={v.merged_into ? { opacity: .55 } : undefined}><td>{v.name}{v.merged_into ? <span className="soft"> · merged into {v.merged_name}</span> : null}</td>
            <td className="num">{v.uses}</td><td className="num">{usd(v.spent)}</td><td className="soft">{v.last_used ? shortDay(v.last_used) : "–"}</td><td className="num">{v.rules || "–"}</td></tr>))}</tbody></table>
        : <p className="soft" style={{ margin: 0 }}>Vendors appear as purchases are coded.</p>}
    </Panel>
  </>);
}
