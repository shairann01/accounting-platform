import { openingData } from "@/lib/queries";
import { usd } from "@/lib/format";
import { maybeTenantId } from "@/lib/db";
import { WaitingForGuesty } from "@/components/ui";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { saveOpeningAction } from "./actions";

const asInput = (minor: bigint | undefined | null) => (minor ? (Number(minor) / 100).toFixed(2) : "");
const longDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const monthName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });

export default async function OpeningPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  if (!(await maybeTenantId())) return (<><LedgerHeader eyebrow="Starting balances" title="Where the trust account stood." /><WaitingForGuesty /></>);
  const { summary, rows, asOf, start, suggested, bankAtStart } = await openingData();
  const entered = summary.entered;
  const owedFor = (k: string) => (entered ? summary.owed.get(k) : suggested.owed.get(k));
  const owedTotal = entered ? summary.owedTotalMinor : [...suggested.owed.values()].reduce((a, b) => a + b, 0n);
  const lumina = entered ? summary.luminaDueMinor : suggested.luminaDueMinor;
  const taxes = entered ? summary.taxesHeldMinor : suggested.taxesHeldMinor;
  const bank = entered ? summary.trustBankMinor : bankAtStart ?? 0n;
  const diff = bank - owedTotal - lumina - taxes;
  const prev = monthName(suggested.from);
  return (<>
    <LedgerHeader eyebrow="Starting balances" title={`Where the trust account stood on ${longDate(asOf)}.`}
      sub={<>The books start on {longDate(start)}. Everything after that is posted from the bank; this is the one day you set by hand. {entered ? "You can change these numbers any time; every change is kept." : `Ledger filled these in from ${prev}'s stays (owners are paid around the 10th for the month before). Check them and save.`}</>} />
    <ActionNote msg={sp.msg} />
    <div className="stats" style={{ gridTemplateColumns: "repeat(4, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Trust account</div><div className="stat-value">{usd(bank)}</div><div className="stat-note">{entered ? "saved" : bankAtStart != null ? "from the Relay statement" : "enter it below"}</div></div>
      <div className="stat"><div className="stat-label">Owed to owners</div><div className="stat-value">{usd(owedTotal)}</div><div className="stat-note">{entered ? "saved" : `suggested from ${suggested.stays} stays`}</div></div>
      <div className="stat"><div className="stat-label">Lumina's fees + taxes held</div><div className="stat-value">{usd(lumina + taxes)}</div><div className="stat-note">{usd(lumina)} fees · {usd(taxes)} taxes</div></div>
      <div className="stat"><div className="stat-label">Not explained</div><div className={`stat-value${diff < 0n ? " bad" : ""}`}>{usd(diff)}</div>
        <div className="stat-note">{diff === 0n ? <span className="pill ok">Balanced</span> : diff < 0n ? <span className="pill bad">Shortfall</span> : "Extra money: whose is it?"}</div></div>
    </div>
    <form action={saveOpeningAction}>
      <div className="cols-main">
        <Panel title={`Owners, ${longDate(asOf)}`} right={usd(owedTotal)}>
          {rows.length === 0 ? <WaitingForGuesty /> : <div style={{ overflowX: "auto" }}><table className="lt">
            <thead><tr><th>Home</th><th>Owner</th><th className="num">Owed for this home</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={`${r.property_id}|${r.party_id}`}>
                <td>{r.home}</td>
                <td>{r.owner ?? <span className="pill warn">No owner linked in Guesty</span>}{r.share_bps && r.share_bps < 10000 ? <span className="muted"> ({r.share_bps / 100}%)</span> : null}</td>
                <td className="num">{r.party_id
                  ? <input name={`owed:${r.property_id}:${r.party_id}`} inputMode="decimal" placeholder="0.00" style={{ width: 140, textAlign: "right" }} defaultValue={asInput(owedFor(`${r.property_id}|${r.party_id}`))} />
                  : "–"}</td>
              </tr>))}</tbody>
          </table></div>}
          <p className="ghost-note" style={{ margin: "12px 0 0" }}>What each owner was owed and not yet paid at the end of the day: their share of {prev}'s stays, plus stays that had begun but not ended.</p>
        </Panel>
        <div className="stack">
          <Panel title="Trust account">
            <label className="field"><span>Relay balance at the end of {longDate(asOf)}</span>
              <input name="trustBank" inputMode="decimal" placeholder="0.00" defaultValue={asInput(bank)} /></label>
            <p className="ghost-note" style={{ margin: "6px 0 14px" }}>The ending balance on the {monthName(asOf)} statement.</p>
            <label className="field"><span>Lumina's fees still in the account</span>
              <input name="luminaDue" inputMode="decimal" placeholder="0.00" defaultValue={asInput(lumina)} /></label>
            <p className="ghost-note" style={{ margin: "6px 0 14px" }}>Commission earned on those stays and not yet moved to Lumina.</p>
            <label className="field"><span>Lodging taxes held</span>
              <input name="taxesHeld" inputMode="decimal" placeholder="0.00" defaultValue={asInput(taxes)} /></label>
            <p className="ghost-note" style={{ margin: "6px 0 14px" }}>Tax guests paid that you haven't filed yet.</p>
            <button type="submit" className="btn-dark" disabled={rows.length === 0}>Save starting balances</button>
          </Panel>
          <Panel title="What happens next">
            <p style={{ margin: 0 }}>Anything left over shows as "not explained" until you say whose it is. From {longDate(start)} on, each deposit, owner payment and transfer in the trust account is posted from the bank on its own.</p>
          </Panel>
        </div>
      </div>
    </form>
  </>);
}
