import Link from "next/link";
import { listProblems } from "@/lib/queries";
import { usd, sevClass } from "@/lib/format";

const KIND_LABELS: Record<string, string> = {
  operating_model_missing: "Home not set up (how it works)",
  ownership_shares_needed: "Ownership shares missing",
  reservation_property_unmapped: "Reservation for an unknown listing",
  guesty_payout_does_not_tie: "Guesty payout doesn't add up",
  security_deposit_in_invoice: "Security deposit charged as a fee",
  ota_resolution_adjustment: "Airbnb Resolution Center item to review",
  unknown_fee_type: "Fee type not recognised",
  guesty_amount_rounded: "Amount had extra decimals",
};

export default async function ProblemsPage() {
  const { summary, items } = await listProblems();
  return (
    <>
      <h1>Problems</h1>
      <p className="sub">Things the system will not guess about. Each one waits for a person; nothing is auto-assigned.</p>
      <table>
        <thead><tr><th>Severity</th><th>Problem</th><th className="num">Open</th></tr></thead>
        <tbody>{summary.map((s: any, i: number) => (
          <tr key={i}><td><span className={`pill ${sevClass(s.severity)}`}>{s.severity}</span></td><td>{KIND_LABELS[s.kind] ?? s.kind}</td><td className="num">{s.n}</td></tr>
        ))}</tbody>
      </table>
      <h2>All open problems</h2>
      <table>
        <thead><tr><th>Severity</th><th>Home</th><th>What</th><th className="num">Booking payout</th></tr></thead>
        <tbody>{items.map((e: any) => (
          <tr key={e.id}>
            <td><span className={`pill ${sevClass(e.severity)}`}>{e.severity}</span></td>
            <td>{e.property_id ? <Link href={`/properties/${e.property_id}`}>{e.property}</Link> : "–"}</td>
            <td>{e.title}</td>
            <td className="num">{e.amount_at_risk_minor !== null ? usd(e.amount_at_risk_minor) : "–"}</td>
          </tr>
        ))}</tbody>
      </table>
    </>
  );
}
