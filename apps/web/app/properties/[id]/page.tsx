import { notFound } from "next/navigation";
import { getProperty, MODEL_LABELS } from "@/lib/queries";
import { usd, sevClass } from "@/lib/format";
import { setModelAction } from "./actions";

export default async function PropertyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const d = await getProperty(id);
  if (!d) notFound();
  const current = d.models.find((m: any) => !m.valid_to);
  const defaultFrom = d.ids.find((x: any) => x.provider === "guesty")?.valid_from ?? new Date().toISOString().slice(0, 10);
  return (
    <>
      <h1>{d.p.display_name}</h1>
      <p className="sub">{d.p.address?.full ?? ""} · {d.p.timezone} · {d.p.status}</p>

      <div className="grid">
        <div className="card">
          <h2 style={{ marginTop: 0 }}>How this home works</h2>
          {current ? <p><span className="pill ok">{MODEL_LABELS[current.operating_model]}</span><br /><span className="muted">since {current.valid_from}, set by {current.confirmed_by}</span></p>
            : <p><span className="pill warn">Not set</span> Nothing from this home is booked to the ledger until this is set.</p>}
          <form action={setModelAction} className="model">
            <input type="hidden" name="propertyId" value={id} />
            {Object.entries(MODEL_LABELS).map(([k, label]) => (
              <label key={k}><input type="radio" name="model" value={k} required defaultChecked={current?.operating_model === k} /> {label}</label>
            ))}
            <label>From <input type="date" name="validFrom" defaultValue={current ? new Date().toISOString().slice(0, 10) : defaultFrom} required /></label>
            <button type="submit">{current ? "Record a change" : "Save"}</button>
          </form>
        </div>
        <div className="card">
          <h2 style={{ marginTop: 0 }}>Owners</h2>
          {d.owners.length ? d.owners.map((o: any, i: number) => (
            <div key={i}>{o.display_name} · {(o.share_bps / 100).toFixed(2)}% <span className="muted">from {o.valid_from}</span></div>
          )) : <p className="muted">No owner linked in Guesty.</p>}
          <h2>Known as</h2>
          {d.ids.map((x: any, i: number) => <div key={i}><span className="pill">{x.provider}</span> {x.external_type} {x.external_id}</div>)}
          {d.aliases.map((a: any, i: number) => <div key={`a${i}`} className="muted">{a.alias_kind}: {a.alias}</div>)}
        </div>
      </div>

      {d.problems.length > 0 && (<>
        <h2>Open problems</h2>
        <table><tbody>{d.problems.map((p: any, i: number) => (
          <tr key={i}><td><span className={`pill ${sevClass(p.severity)}`}>{p.severity}</span></td><td>{p.title}</td></tr>
        ))}</tbody></table>
      </>)}

      <h2>Reservations (latest 60)</h2>
      <table>
        <thead><tr><th>Code</th><th>Channel</th><th>Status</th><th>Stay</th><th className="num">Rent</th><th className="num">Cleaning</th><th className="num">OTA fee</th><th className="num">Tax in payout</th><th className="num">Payout</th></tr></thead>
        <tbody>{d.reservations.map((r: any) => {
          const c = r.components ?? {}; const comp = c.components ?? {};
          return (
            <tr key={r.id}>
              <td>{r.confirmation_code}{r.current_version > 1 && <span className="muted"> v{r.current_version}</span>}</td>
              <td>{r.channel}</td><td>{r.status}</td>
              <td>{r.check_in} → {r.check_out} <span className="muted">({r.nights})</span></td>
              <td className="num">{usd(comp.rent)}</td><td className="num">{usd(comp.cleaning_fee)}</td>
              <td className="num">{usd(c.otaHostFee)}</td><td className="num">{usd(c.taxesInPayout)}</td>
              <td className="num">{usd(r.expected_payout_minor)}</td>
            </tr>
          );
        })}</tbody>
      </table>
    </>
  );
}
