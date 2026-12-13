import Link from "next/link";
import { listProperties, MODEL_LABELS } from "@/lib/queries";
import { usd } from "@/lib/format";

export default async function PropertiesPage() {
  const year = new Date().getFullYear();
  const rows = await listProperties(year);
  const unset = rows.filter((r) => r.status === "active" && !r.model).length;
  return (
    <>
      <h1>Properties</h1>
      <p className="sub">
        {rows.length} homes from Guesty. {unset > 0 ? `${unset} active homes still need "how this home works" before anything is booked to the ledger.` : "Every active home is set up."}
      </p>
      <table>
        <thead>
          <tr><th>Home</th><th>State</th><th>How it works</th><th className="num">Owners</th><th className="num">{year} stays</th><th className="num">{year} payouts (Guesty)</th><th className="num">Upcoming</th><th className="num">Problems</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td><Link href={`/properties/${r.id}`}>{r.name}</Link>{r.status !== "active" && <> <span className="pill">{r.status}</span></>}</td>
              <td>{r.state ?? "–"}</td>
              <td>{r.model ? MODEL_LABELS[r.model] : r.status === "active" ? <span className="pill warn">Not set</span> : <span className="muted">–</span>}</td>
              <td className="num">{r.owners}</td>
              <td className="num">{r.stays}</td>
              <td className="num">{usd(r.payoutMinor)}</td>
              <td className="num">{r.upcoming}</td>
              <td className="num">{r.problems ? <span className="pill warn">{r.problems}</span> : 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="sub" style={{ marginTop: 12 }}>Payouts are what Guesty expects to be paid, before any bank match. Stays count confirmed reservations by check-out date.</p>
    </>
  );
}
