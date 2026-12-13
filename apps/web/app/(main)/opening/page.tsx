import { openingData } from "@/lib/queries";
import { usd } from "@/lib/format";
import { maybeTenantId } from "@/lib/db";
import { PageHeader, WaitingForGuesty } from "@/components/ui";
import { saveOpeningAction } from "./actions";

const asInput = (minor: bigint | undefined) => (minor ? (Number(minor) / 100).toFixed(2) : "");
const longDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

export default async function OpeningPage() {
  if (!(await maybeTenantId())) return (<><PageHeader title="Starting balances" /><WaitingForGuesty /></>);
  const { summary, rows, asOf, start } = await openingData();
  const diff = summary.differenceMinor;
  return (
    <>
      <PageHeader title="Starting balances" sub={<>
        The books start on {longDate(start)}. Enter what the trust account held at the end of {longDate(asOf)} and what each owner
        was owed then. Nothing from before {longDate(start)} is put in the books. You can come back and change these numbers;
        every change is kept.</>} />
      {summary.entered && (
        <div className="stats" style={{ gridTemplateColumns: "repeat(3, minmax(0,1fr))" }}>
          <div className="stat"><div className="stat-label">Trust account balance</div><div className="stat-value">{usd(summary.trustBankMinor)}</div></div>
          <div className="stat"><div className="stat-label">Owed to owners</div><div className="stat-value">{usd(summary.owedTotalMinor)}</div></div>
          <div className="stat"><div className="stat-label">Difference</div><div className="stat-value">{usd(diff)}</div>{" "}
            {diff === 0n ? <span className="pill ok">Balanced</span> : diff < 0n ? <span className="pill bad">Shortfall</span> : <span className="pill warn">Extra money, whose is it?</span>}
          </div>
        </div>
      )}
      <form action={saveOpeningAction} className="model" style={{ display: "flex", flexDirection: "column", gap: 16, alignItems: "flex-start" }}>
        <div className="card" style={{ marginBottom: 16 }}>
          <label>
            Trust account (Lumina Holdings checking …0000) balance at the end of {longDate(asOf)}:{" "}
            <input name="trustBank" inputMode="decimal" placeholder="0.00" defaultValue={asInput(summary.trustBankMinor)} style={{ width: 160 }} />
          </label>
          <div className="muted">Use the bank statement's ending balance for that day.</div>
        </div>
        {rows.length === 0 ? <WaitingForGuesty /> : <div className="table-wrap"><table>
          <thead><tr><th>Home</th><th>Owner</th><th className="num">Owed to this owner for this home</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={`${r.property_id}|${r.party_id}`}>
              <td>{r.home}</td>
              <td>{r.owner ?? <span className="pill warn">No owner linked in Guesty</span>}{r.share_bps && r.share_bps < 10000 ? <span className="muted"> ({r.share_bps / 100}%)</span> : null}</td>
              <td className="num">{r.party_id
                ? <input name={`owed:${r.property_id}:${r.party_id}`} inputMode="decimal" placeholder="0.00" style={{ width: 140, textAlign: "right" }}
                    defaultValue={asInput(summary.owed.get(`${r.property_id}|${r.party_id}`))} />
                : "–"}</td>
            </tr>
          ))}</tbody>
        </table></div>}
        <button type="submit" className="btn" disabled={rows.length === 0}>Save starting balances</button>
      </form>
    </>
  );
}
