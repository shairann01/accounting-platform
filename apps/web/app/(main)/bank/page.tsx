import { bankOverview } from "@/lib/queries";
import { usd } from "@/lib/format";
import { maybeTenantId } from "@/lib/db";
import { Empty, PageHeader } from "@/components/ui";
import { ConnectBank } from "./connect";
import { syncAllAction } from "./actions";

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

export default async function BankPage() {
  const head = <PageHeader title="Bank" sub="Bank activity from statements and from Plaid. Plaid is read-only: it sees transactions and balances and can't move money. Each line shows what it was matched to." />;
  if (!(await maybeTenantId())) return (<>{head}<Empty title="No bank activity yet">Bank lines appear once the trust account is linked.</Empty></>);
  const { connections, lines, plaidReady, plaidEnv } = await bankOverview();
  return (
    <>
      {head}
      <div className="card">
        {plaidReady
          ? <><ConnectBank disabled={false} /> <form action={syncAllAction} style={{ display: "inline" }}><button className="btn secondary">Pull new transactions</button></form>
              <div className="muted" style={{ marginTop: 6 }}>Plaid mode: {plaidEnv === "sandbox" ? "test (sandbox, fake bank data)" : "live"}</div></>
          : <span className="muted">Linking a bank isn't switched on yet. It needs Plaid live access and one more setting; Claude will walk you through it when it's time.</span>}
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
      {lines.length === 0 ? <Empty title="No bank lines yet">They appear once the trust account is linked or a statement is loaded.</Empty> : null}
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
