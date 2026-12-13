import Link from "next/link";
import { payoutsOverview, MODEL_LABELS, PURPOSE_LABELS } from "@/lib/queries";
import { usd } from "@/lib/format";

const EXTRA: Record<string, string> = { NOT_IN_GUESTY: "Booking not found in Guesty", NO_BOOKING: "Not tied to a booking (Airbnb credit)", UNKNOWN: "Home not set up" };
const label = (m: string | null) => (m ? MODEL_LABELS[m] ?? EXTRA[m] ?? m : EXTRA.NOT_IN_GUESTY);
const wrongPlace = (model: string | null, purpose: string | null) =>
  (model === "CUSTODIAL" && purpose !== "TRUST") || (purpose === "TRUST" && (model === "ARBITRAGE" || model === "EXCLUDED"));

export default async function PayoutsPage() {
  const { accounts, split, homes } = await payoutsOverview();
  return (
    <>
      <h1>Where Airbnb paid the money</h1>
      <p className="sub">From Airbnb's transaction export. This is what Airbnb says it sent; the bank feed will confirm it arrived. Nothing here is posted to the books yet.</p>
      <table>
        <thead><tr><th>Account</th><th>What it's for</th><th className="num">Payouts</th><th className="num">Paid in</th><th>Dates</th></tr></thead>
        <tbody>{accounts.map((a: any) => (
          <tr key={a.label}>
            <td>{a.label}</td><td>{a.purpose ? PURPOSE_LABELS[a.purpose] : <span className="pill warn">Unknown</span>}</td>
            <td className="num">{a.payouts}</td><td className="num">{usd(a.paid)}</td><td>{a.first} to {a.last}</td>
          </tr>
        ))}</tbody>
      </table>
      <h2>Split by how each home works</h2>
      <table>
        <thead><tr><th>Account</th><th>Homes that are…</th><th className="num">Amount</th></tr></thead>
        <tbody>{split.map((s: any, i: number) => {
          const purpose = accounts.find((a: any) => a.last4 === s.last4)?.purpose ?? null;
          return (
            <tr key={i}>
              <td>…{s.last4}</td>
              <td>{label(s.model)} {wrongPlace(s.model, purpose) && <span className="pill bad">wrong account</span>}</td>
              <td className="num">{usd(s.amount)}</td>
            </tr>
          );
        })}</tbody>
      </table>
      <h2>By home</h2>
      <table>
        <thead><tr><th>Home</th><th>How it works</th><th>Paid into</th><th className="num">Payouts</th><th className="num">Amount</th></tr></thead>
        <tbody>{homes.map((h: any, i: number) => (
          <tr key={i}>
            <td>{h.property_id ? <Link href={`/properties/${h.property_id}`}>{h.home}</Link> : h.home}</td>
            <td>{h.model ? label(h.model) : "–"}</td>
            <td>…{h.last4} {h.purpose ? `(${PURPOSE_LABELS[h.purpose]})` : ""} {wrongPlace(h.model, h.purpose) && <span className="pill bad">wrong account</span>}</td>
            <td className="num">{h.payouts}</td><td className="num">{usd(h.amount)}</td>
          </tr>
        ))}</tbody>
      </table>
    </>
  );
}
