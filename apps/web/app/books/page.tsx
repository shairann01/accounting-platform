import { booksOverview } from "@/lib/queries";
import { usd } from "@/lib/format";

export default async function BooksPage() {
  const { books, violations, lastSync } = await booksOverview();
  return (
    <>
      <h1>Books</h1>
      <p className="sub">
        Ledger checks: {violations.length === 0 ? <span className="pill ok">all passing</span> : <span className="pill bad">{violations.length} failing</span>}
        {lastSync && <> · Last Guesty sync {new Date(lastSync.finished_at ?? lastSync.started_at).toLocaleString("en-US")} ({lastSync.status.toLowerCase()})</>}
      </p>
      {books.map((b) => {
        const nonZero = b.rows.filter((r) => r.balance !== 0n);
        return (
          <div key={b.entity}>
            <h2>{b.entity}</h2>
            {nonZero.length === 0 ? <p className="muted">No entries yet. Bookings start once each home's setup is done and payouts are matched to the bank.</p> : (
              <table>
                <thead><tr><th>Book</th><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
                <tbody>{nonZero.map((r) => (
                  <tr key={`${r.book}${r.code}`}><td>{r.book}</td><td>{r.code} {r.name}</td>
                    <td className="num">{r.balance > 0n ? usd(r.balance) : ""}</td><td className="num">{r.balance < 0n ? usd(-r.balance) : ""}</td></tr>
                ))}</tbody>
              </table>
            )}
          </div>
        );
      })}
    </>
  );
}
