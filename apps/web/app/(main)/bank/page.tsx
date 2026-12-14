import { bankOverview } from "@/lib/queries";
import { usd } from "@/lib/format";
import { maybeTenantId } from "@/lib/db";
import { Empty } from "@/components/ui";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { ConnectBank } from "./connect";
import { syncAllAction, uploadRelayCsvAction } from "./actions";

function whatItIs(l: any): { text: string; cls: string } {
  if (l.reference_code || l.payout_date) return { text: `Airbnb payout of ${l.payout_date}${l.reference_code ? ` (${l.reference_code})` : ""}`, cls: "ok" };
  switch (l.counterparty_kind) {
    case "AIRBNB": return { text: "Airbnb deposit not in the Airbnb export", cls: "warn" };
    case "OWNER": return { text: `Paid to owner ${String(l.owner).replace(/\s+/g, " ")}`, cls: "ok" };
    case "OWN_ACCOUNT": return { text: `Transfer to ${l.to_account}`, cls: "warn" };
    case "STRIPE": return { text: "Stripe (not matched yet)", cls: "" };
    case "WANDER": return { text: "Wander (not matched yet)", cls: "" };
    default: return { text: "Not recognised", cls: "bad" };
  }
}

export default async function BankPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Bank & cards" title="Every line in the trust account, explained." sub="Bank activity from Relay files and, once it's switched on, Plaid. Both are read-only: nothing here can move money. Each line shows what it was matched to." />;
  if (!(await maybeTenantId())) return (<>{head}<Empty title="No bank activity yet">Bank lines appear once the trust account is linked.</Empty></>);
  const { connections, lines, plaidReady, plaidEnv, coverage, liveBank } = await bankOverview();
  return (
    <>
      {head}
      <ActionNote msg={sp.msg} />
      <div style={{ marginBottom: 18 }}><Panel title="Where the trust account's lines come from">
        <div className="legend-row"><span>Relay statements you already gave us (October and November)</span><b>{coverage?.first ? <span className="pill ok">Loaded{coverage.last ? ` to ${coverage.last}` : ""}</span> : <span className="pill">Loading tonight</span>}</b></div>
        <div className="legend-row"><span>Relay through Plaid, every night (December onward)</span><b>{liveBank ? <span className="pill ok">Connected{coverage?.plaid_last ? ` · to ${coverage.plaid_last}` : ""}</span> : <span className="pill warn">Waiting for Plaid's approval</span>}</b></div>
        <p className="ghost-note" style={{ margin: "10px 0 0" }}>{liveBank ? "New lines arrive by themselves; nothing to upload." : "Plaid is reviewing the request sent on December 14. When they approve it, Relay gets linked once and December's lines come in by themselves. Nothing to upload meanwhile."}</p>
        <details id="upload" style={{ marginTop: 10 }}><summary className="muted">Want December in sooner? Upload a Relay CSV (optional)</summary>
          <p style={{ margin: "10px 0" }}>In Relay on a computer: <b>Settings</b>, then <b>Account Statements</b>, then <b>Generate a Custom Report</b>. Pick the dates, choose <b>Accounts</b>, tick <b>Lumina Holdings checking</b>, set Format to <b>CSV</b> and click <b>Export</b>. Upload it here. Plaid won't double anything already loaded.</p>
          <form action={uploadRelayCsvAction} className="upload-row"><input type="file" name="file" accept=".csv,text/csv" required /><button className="btn-dark" type="submit">Upload and post</button></form>
        </details>
      </Panel></div>
      <div className="card">
        {plaidReady
          ? <><ConnectBank disabled={false} /> <form action={syncAllAction} style={{ display: "inline" }}><button className="btn secondary">Pull new transactions</button></form>
              <div className="muted" style={{ marginTop: 6 }}>Plaid mode: {plaidEnv === "sandbox" ? "test (sandbox, fake bank data)" : "live"}</div></>
          : <span className="muted">Linking Relay is switched on as soon as Plaid approves live access. Claude will set it up and tell you the one click needed.</span>}
      </div>
      {connections.length > 0 && (<>
        <h2>Connected accounts</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Bank</th><th>Account</th><th>Our account</th><th className="num">Balance</th><th>As of</th></tr></thead>
          <tbody>{connections.map((c: any, i: number) => (
            <tr key={i}><td>{c.institution_name ?? "–"} {c.environment === "sandbox" && <span className="pill">test</span>}</td><td>{c.name} …{c.mask}</td>
              <td>{c.label ?? <span className="pill warn">Not one of ours</span>}</td><td className="num">{usd(c.current_balance_minor)}</td>
              <td>{c.balance_as_of ? new Date(c.balance_as_of).toLocaleString("en-US") : "–"}</td></tr>
          ))}</tbody>
        </table></div>
      </>)}
      <h2>Recent bank lines</h2>
      {lines.length === 0 ? <Empty title="No bank lines yet">Your October and November Relay statements load with tonight's update; December follows through Plaid.</Empty> : null}
      {lines.length > 0 && <div className="table-wrap"><table>
        <thead><tr><th>Date</th><th>Account</th><th>Description</th><th className="num">Amount</th><th>What it is</th><th>From</th></tr></thead>
        <tbody>{lines.map((l: any, i: number) => {
          const w = whatItIs(l);
          return (<tr key={i}><td>{l.d}</td><td>{l.account}</td><td>{l.description}</td><td className="num">{usd(l.amount_minor)}</td>
            <td><span className={`pill ${w.cls}`}>{w.text}</span></td><td className="muted">{l.via_plaid ? (l.source === "plaid" ? "Plaid" : "Statement + Plaid") : "Statement"}</td></tr>);
        })}</tbody>
      </table></div>}
    </>
  );
}
