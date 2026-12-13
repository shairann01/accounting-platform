import { bankOverview } from "@/lib/queries";
import { usd } from "@/lib/format";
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
  const { connections, lines, plaidReady, plaidEnv } = await bankOverview();
  return (
    <>
      <h1>Bank</h1>
      <p className="sub">Bank activity from statements and from Plaid (read-only: Plaid can see transactions and balances, it can't move money). Each line shows what it was matched to.</p>
      <div className="card" style={{ marginBottom: 16 }}>
        {plaidReady
          ? <><ConnectBank disabled={false} /> <form action={syncAllAction} style={{ display: "inline" }}><button className="btn secondary">Pull new transactions</button></form>
              <div className="muted" style={{ marginTop: 6 }}>Plaid mode: {plaidEnv === "sandbox" ? "test (sandbox, fake bank data)" : "live"}</div></>
          : <span className="muted">Plaid isn't set up yet: the PLAID_CLIENT_ID, PLAID_SECRET and LUMINA_SECRET_KEY settings are missing.</span>}
      </div>
      {connections.length > 0 && (<>
        <h2>Connected accounts</h2>
        <table>
          <thead><tr><th>Bank</th><th>Account</th><th>Our account</th><th className="num">Balance</th><th>As of</th></tr></thead>
          <tbody>{connections.map((c: any, i: number) => (
            <tr key={i}><td>{c.institution_name ?? "–"} {c.environment === "sandbox" && <span className="pill">test</span>}</td><td>{c.name} …{c.mask}</td>
              <td>{c.label ?? <span className="pill warn">Not one of ours</span>}</td><td className="num">{usd(c.current_balance_minor)}</td>
              <td>{c.balance_as_of ? new Date(c.balance_as_of).toLocaleString("en-US") : "–"}</td></tr>
          ))}</tbody>
        </table>
      </>)}
      <h2>Recent bank lines</h2>
      <table>
        <thead><tr><th>Date</th><th>Account</th><th>Description</th><th className="num">Amount</th><th>What it is</th><th>From</th></tr></thead>
        <tbody>{lines.map((l: any, i: number) => {
          const w = whatItIs(l);
          return (<tr key={i}><td>{l.d}</td><td>{l.account}</td><td>{l.description}</td><td className="num">{usd(l.amount_minor)}</td>
            <td><span className={`pill ${w.cls}`}>{w.text}</span></td><td className="muted">{l.via_plaid ? (l.source === "plaid" ? "Plaid" : "Statement + Plaid") : "Statement"}</td></tr>);
        })}</tbody>
      </table>
    </>
  );
}
