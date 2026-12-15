import Link from "next/link";
import { cleaningPage } from "@/lib/payables";
import { cleaningRateAction, createRunAction } from "@/lib/payables-actions";
import { usd, shortDay } from "@/lib/format";
import { month, shiftMonth, todayKey } from "@/lib/ledger";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";
import { RUN_STAGE } from "@/lib/stages";

export const dynamic = "force-dynamic";
const STAGE = RUN_STAGE;

export default async function CleaningPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Cleaner pay" title="Pay cleaners for every turnover, once."
    sub="Each home has a cleaner and a set rate per turnover. A pay run gathers every checkout in its dates at that rate, one line per turnover, so nothing is paid twice or missed. Homes with no rate are listed, never guessed. Nothing here pays anyone." />;
  const cur = month(todayKey().slice(0, 7));
  const prev = month(shiftMonth(cur.key, -1));
  const d = await cleaningPage(prev.from, cur.to);
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const owed = d.runs.filter((r) => r.stage === "TO_PAY").reduce((a, r) => a + r.total, 0n);
  const openRated = d.open.filter((x: any) => x.rate);
  const openNoRate = [...new Set(d.open.filter((x: any) => !x.rate).map((x: any) => x.home))];
  const rated = d.setup.filter((h: any) => h.rate).length;
  const defFrom = d.start && d.start > prev.from ? d.start : prev.from;
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="stats" style={{ gridTemplateColumns: "repeat(4, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Turnovers not on a run</div><div className="stat-value">{openRated.length}</div><div className="stat-note">{prev.short} and {cur.short}, with a rate</div></div>
      <div className="stat"><div className="stat-label">Homes with no rate</div><div className={`stat-value${d.setup.length - rated ? " bad" : ""}`}>{d.setup.length - rated}</div><div className="stat-note">{openNoRate.length ? `${openNoRate.length} had checkouts` : "of " + d.setup.length}</div></div>
      <div className="stat"><div className="stat-label">Approved, to pay</div><div className="stat-value">{usd(owed)}</div><div className="stat-note">Mark paid once sent</div></div>
      <div className="stat"><div className="stat-label">Pay runs</div><div className="stat-value">{d.runs.length}</div><div className="stat-note">{d.over ? `Two people over ${usd(d.over)}` : "One approver"}</div></div>
    </div>
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.5fr) minmax(320px,1fr)", gap: 18, alignItems: "start" }}>
      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Start a pay run">
          <form action={createRunAction} className="sel-row">
            <label className="soft" style={{ fontSize: 12.5, display: "grid", gap: 4 }}>From<input name="from" type="date" defaultValue={defFrom} required /></label>
            <label className="soft" style={{ fontSize: 12.5, display: "grid", gap: 4 }}>Up to (not including)<input name="to" type="date" defaultValue={d.today} required /></label>
            <button className="btn-dark" type="submit" style={{ alignSelf: "end" }}>Start pay run</button>
          </form>
          {openNoRate.length ? <p className="notice warn" style={{ marginTop: 12 }}>No rate set for {openNoRate.join(", ")}, so their turnovers stay off pay runs. Set a rate below.</p> : null}
        </Panel>
        <Panel title="Pay runs">
          {d.runs.length ? <table className="lt"><thead><tr><th>#</th><th>Dates</th><th>Cleaners</th><th className="num">Turnovers</th><th className="num">Total</th><th>Status</th></tr></thead>
            <tbody>{d.runs.map((r) => (
              <tr key={r.run.id} style={r.stage === "VOID" ? { opacity: .5 } : undefined}>
                <td><Link href={`/cleaning/${r.run.id}`}>#{r.run.number}</Link></td><td>{shortDay(r.run.from_d)} to {shortDay(r.run.to_d)}</td>
                <td>{r.cleaners.map((c) => c.cleaner).join(", ") || <span className="soft">–</span>}</td><td className="num">{r.lines.length}</td><td className="num"><b>{usd(r.total)}</b></td>
                <td><span className={`pill ${STAGE[r.stage]!.cls}`}>{STAGE[r.stage]!.label}</span></td></tr>))}</tbody></table>
            : <p className="soft" style={{ margin: 0 }}>No pay runs yet. Set rates, then start one.</p>}
        </Panel>
      </div>
      <Panel title="Cleaners and rates" id="rates">
        <table className="lt"><thead><tr><th>Home</th><th>Cleaner</th><th className="num">Per turnover</th></tr></thead>
          <tbody>{d.setup.map((h: any) => <tr key={h.id}><td>{h.home}</td><td>{h.rate?.cleaner ?? <span className="soft">Not set</span>}</td><td className="num">{h.rate ? usd(h.rate.rateMinor) : "–"}</td></tr>)}</tbody></table>
        <form action={cleaningRateAction} style={{ display: "grid", gap: 8, marginTop: 14 }}>
          <select name="home" required defaultValue="" aria-label="Home"><option value="" disabled>Which home…</option>{d.setup.map((h: any) => <option key={h.id} value={h.id}>{h.home}</option>)}</select>
          <div className="sel-row"><input name="cleaner" placeholder="Cleaner's name" aria-label="Cleaner" style={{ flex: 1 }} /><input name="rate" placeholder="$ per turnover" inputMode="decimal" aria-label="Rate" style={{ width: 120 }} /></div>
          <div className="sel-row"><label className="soft" style={{ fontSize: 12.5 }}>Starting <input name="from" type="date" defaultValue={d.start ?? d.today} required /></label><button className="btn-line" type="submit">Save rate</button></div>
        </form>
        <p className="soft" style={{ fontSize: 12.5, margin: "10px 0 0" }}>Leave the cleaner blank to stop paying turnovers at a home from that date. A rate change applies to checkouts from its start date.</p>
      </Panel>
    </div>
  </>);
}
