import { openingData } from "@/lib/queries";
import { usd } from "@/lib/format";
import { saveOpeningAction } from "./actions";

const asInput = (minor: bigint | undefined) => (minor ? (Number(minor) / 100).toFixed(2) : "");
const longDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

export default async function OpeningPage() {
  const { summary, rows, asOf, start } = await openingData();
  const diff = summary.differenceMinor;
  return (
    <>
      <h1>Starting balances</h1>
      <p className="sub">
        The books start on {longDate(start)}. Enter what the trust account held at the end of {longDate(asOf)} and what each owner
        was owed then. Nothing from before {longDate(start)} is put in the books. You can come back and change these numbers;
        every change is kept.
      </p>
      {summary.entered && (
        <div className="grid" style={{ marginBottom: 20 }}>
          <div className="card"><div className="muted">Trust account balance</div><strong>{usd(summary.trustBankMinor)}</strong></div>
          <div className="card"><div className="muted">Owed to owners</div><strong>{usd(summary.owedTotalMinor)}</strong></div>
          <div className="card"><div className="muted">Difference</div><strong>{usd(diff)}</strong>{" "}
            {diff === 0n ? <span className="pill ok">Balanced</span> : diff < 0n ? <span className="pill bad">Shortfall</span> : <span className="pill warn">Extra money, whose is it?</span>}
          </div>
        </div>
      )}
      <form action={saveOpeningAction} className="model">
        <div className="card" style={{ marginBottom: 16 }}>
          <label>
            Trust account (Lumina Holdings checking …0000) balance at the end of {longDate(asOf)}:{" "}
            <input name="trustBank" inputMode="decimal" placeholder="0.00" defaultValue={asInput(summary.trustBankMinor)} style={{ width: 160 }} />
          </label>
          <div className="muted">Use the bank statement's ending balance for that day.</div>
        </div>
        <table>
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
        </table>
        <button type="submit">Save starting balances</button>
      </form>
    </>
  );
}
