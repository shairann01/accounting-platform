import Link from "next/link";
import { bankLinesPage } from "@/lib/rules-data";
import { sortOneLineAction, undoLineAction } from "@/lib/rules-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";

const TABS = [["needs", "Needs sorting"], ["you", "Sorted by you"], ["rule", "Sorted by a rule"], ["auto", "Automatic"], ["airbnb", "Airbnb payouts"], ["all", "All"]] as const;
const ST: Record<string, { tab: string; label: string; cls: string }> = {
  NEEDS: { tab: "needs", label: "Needs sorting", cls: "warn" }, YOU: { tab: "you", label: "Sorted by you", cls: "ok" }, RULE: { tab: "rule", label: "Rule", cls: "trust" },
  AUTO: { tab: "auto", label: "Automatic", cls: "" }, AIRBNB: { tab: "airbnb", label: "Airbnb payout", cls: "" },
};

export default async function BankLinesPage({ searchParams }: { searchParams: Promise<{ msg?: string; f?: string; open?: string; q?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Reconcile · Bank lines" title="Every trust bank line, sorted your way."
    sub="Open any line to say what it was, split a shared bill across homes, add a note, or take your answer back. Your answer always wins over a rule, and your name goes on it. Nothing is guessed: lines nobody and no rule can explain wait here." />;
  const d = await bankLinesPage();
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const counts = Object.fromEntries(TABS.map(([k]) => [k, k === "all" ? d.lines.length : d.lines.filter((l: any) => ST[l.status]!.tab === k).length]));
  const f = (TABS.find(([k]) => k === sp.f)?.[0] ?? (counts.needs ? "needs" : "all")) as string;
  const q = (sp.q ?? "").trim().toLowerCase();
  let rows = f === "all" ? d.lines : d.lines.filter((l: any) => ST[l.status]!.tab === f);
  if (q) rows = rows.filter((l: any) => `${l.description} ${l.how} ${l.note ?? ""}`.toLowerCase().includes(q));
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
      <nav className="tabs" aria-label="Bank line lists">{TABS.map(([k, label]) => <Link key={k} href={`/reconcile/lines?f=${k}`} className={`tab${f === k ? " on" : ""}`}>{label}<span className="n">{counts[k]}</span></Link>)}</nav>
      <form style={{ marginLeft: "auto", display: "flex", gap: 8 }}><input type="hidden" name="f" value={f} /><input name="q" defaultValue={sp.q ?? ""} placeholder="Search description, home, note" aria-label="Search" /><button className="btn-line" type="submit">Search</button></form>
      <Link className="btn-dark" href="/rules">Rules</Link>
    </div>
    <Panel title={TABS.find(([k]) => k === f)![1]} right={`${rows.length} line${rows.length === 1 ? "" : "s"}${d.start ? ` since ${shortDay(d.start)}` : ""}`}>
      {rows.length === 0 ? <p className="muted" style={{ margin: 0 }}>{d.lines.length ? "Nothing here." : "No trust bank lines yet. They arrive from the bank feed (Plaid) or a Relay statement."}</p> : (
        <table className="lt">
          <thead><tr><th>Date</th><th>Description</th><th className="num">Amount</th><th>How it&apos;s sorted</th><th /></tr></thead>
          <tbody>{rows.map((l: any) => {
            const open = sp.open === l.id;
            const dir = l.amt > 0n ? "IN" : "OUT";
            const a = l.answer;
            const splits: any[] = a?.source === "decision" ? (l.decision_splits ?? []) : [];
            return [
              <tr key={l.id} className="line-row" id={`l-${l.id}`}>
                <td className="soft" style={{ whiteSpace: "nowrap" }}>{shortDay(l.d)}</td>
                <td>{l.description}<div className="muted" style={{ fontSize: 12 }}>{l.account}</div></td>
                <td className="num"><b>{l.amt < 0n ? `−${usd(-l.amt)}` : usd(l.amt)}</b></td>
                <td><span className={`pill ${ST[l.status]!.cls}`}>{ST[l.status]!.label}</span> <span className="soft">{l.how}</span>
                  {l.status === "YOU" ? <div className="muted" style={{ fontSize: 12 }}>by {l.decided_by}{l.note ? ` · ${l.note}` : ""}</div> : null}
                  {l.status === "RULE" ? <div className="muted" style={{ fontSize: 12 }}>rule: <Link href={`/rules?edit=${a.ruleId}#r-${a.ruleId}`}>{l.ruleLabel ?? "edit rule"}</Link></div> : null}
                </td>
                <td style={{ whiteSpace: "nowrap" }}>{l.status === "AIRBNB"
                  ? <Link className="btn-line" style={{ fontSize: 12, padding: "4px 10px" }} href={`/reconcile?p=${l.ota_payout_id}`}>See bookings</Link>
                  : <Link className="btn-line" style={{ fontSize: 12, padding: "4px 10px" }} href={open ? `/reconcile/lines?f=${f}` : `/reconcile/lines?f=${f}&open=${l.id}#l-${l.id}`}>{open ? "Close" : l.status === "NEEDS" ? "Sort" : "Change"}</Link>}</td>
              </tr>,
              open ? (
                <tr key={`${l.id}-e`} className="line-edit"><td colSpan={5}>
                  <form action={sortOneLineAction} className="rule-form">
                    <input type="hidden" name="bank" value={l.id} /><input type="hidden" name="f" value={f} />
                    <div className="rf-row">
                      <label style={{ flex: 2 }}>What it was<select name="treatment" required defaultValue={a && a.treatment && (d.choices.find((c: any) => c.key === a.treatment)?.dir === dir) ? a.treatment : ""}>
                        <option value="" disabled>Pick one</option>
                        {d.choices.filter((c: any) => c.dir === dir).map((c: any) => <option key={c.key} value={c.key}>{c.label}</option>)}</select></label>
                      <label>Owner (owner payments)<select name="party" defaultValue={a?.partyId ?? ""}><option value="">–</option>{d.owners.map((o: any) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
                      <label>Home<select name="property" defaultValue={a?.propertyId ?? ""}><option value="">–</option>{d.homes.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>
                    </div>
                    <details className="rf-split" open={splits.length > 0}>
                      <summary>Split across homes (dollar amounts that add up to {usd(l.amt < 0n ? -l.amt : l.amt)})</summary>
                      {[0, 1, 2, 3].map((i) => (
                        <div className="rf-row" key={i}>
                          <label style={{ flex: 2 }}>Home {i + 1}<select name={`home${i + 1}`} defaultValue={splits[i]?.propertyId ?? ""}><option value="">–</option>{d.homes.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>
                          <label>$<input name={`amt${i + 1}`} inputMode="decimal" defaultValue={splits[i]?.amountMinor != null ? (Number(splits[i].amountMinor) / 100).toFixed(2) : ""} /></label>
                        </div>))}
                    </details>
                    <div className="rf-row" style={{ alignItems: "flex-end" }}>
                      <label style={{ flex: 3 }}>Note<input name="note" defaultValue={l.note ?? ""} placeholder="Optional" /></label>
                      <label className="check"><input type="checkbox" name="remember" /> Make a rule for lines like this</label>
                    </div>
                    <div className="btn-row"><button className="btn-dark" type="submit">Save</button></div>
                  </form>
                  {l.status === "YOU" ? <form action={undoLineAction} style={{ marginTop: 8 }}><input type="hidden" name="bank" value={l.id} /><button className="btn-line" type="submit" style={{ fontSize: 12, padding: "4px 10px" }}>Take my answer back</button></form> : null}
                </td></tr>) : null,
            ];
          })}</tbody>
        </table>)}
    </Panel>
  </>);
}
