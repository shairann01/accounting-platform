import { booksOverview } from "@/lib/queries";
import { usd } from "@/lib/format";
import { maybeTenantId } from "@/lib/db";
import { Empty, PageHeader } from "@/components/ui";

export default async function BooksPage() {
  if (!(await maybeTenantId())) return (<><PageHeader title="Ledger" /><Empty title="The books haven't started">They start on January 1, 2027.</Empty></>);
  const { books, violations, lastSync } = await booksOverview();
  return (
    <>
      <PageHeader title="Ledger" sub="Trust and operating books. Every entry comes from a business event and can be traced to its source." />
      <p className="muted" style={{ margin: 0 }}>
        Ledger checks: {violations.length === 0 ? <span className="pill ok">all passing</span> : <span className="pill bad">{violations.length} failing</span>}
        {lastSync && <> · Last Guesty sync {new Date(lastSync.finished_at ?? lastSync.started_at).toLocaleString("en-US")} ({lastSync.status.toLowerCase()})</>}
      </p>
      {books.map((b) => {
        const nonZero = b.rows.filter((r) => r.balance !== 0n);
        return (
          <div key={b.entity}>
            <h2 style={{ margin: "8px 0 10px" }}>{b.entity}</h2>
            {nonZero.length === 0 ? <Empty title="No entries yet">The books start on January 1, 2027. Entries appear once payouts are matched to the bank.</Empty> : (
              <div className="table-wrap"><table>
                <thead><tr><th>Book</th><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
                <tbody>{nonZero.map((r) => (
                  <tr key={`${r.book}${r.code}`}><td>{r.book}</td><td>{r.code} {r.name}</td>
                    <td className="num">{r.balance > 0n ? usd(r.balance) : ""}</td><td className="num">{r.balance < 0n ? usd(-r.balance) : ""}</td></tr>
                ))}</tbody>
              </table></div>
            )}
          </div>
        );
      })}
    </>
  );
}
