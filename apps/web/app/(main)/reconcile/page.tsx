import Link from "next/link";
import { retireRuleAction } from "@/lib/actions";
import { reconcileData } from "@/lib/ledger";
import { usd, range, shortDay } from "@/lib/format";
import { LedgerHeader, Panel, Thumb } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";
import { Icon } from "@/components/icons";
import { KIND_LABELS } from "@/lib/labels";
import { uploadAirbnbAction } from "./actions";
import { payoutAlerts } from "@/lib/controls";

const neg = (v: any) => { if (v == null || BigInt(v) === 0n) return "–"; const a = BigInt(v) < 0n ? -BigInt(v) : BigInt(v); return `-${usd(a)}`; };

export default async function ReconcilePage({ searchParams }: { searchParams: Promise<{ p?: string; upload?: string }> }) {
  const sp = await searchParams;
  const d = await reconcileData(sp.p);
  if (!d) return (<><LedgerHeader eyebrow="Reconcile" title="One deposit. Every dollar explained." /><WaitingForGuesty /></>);
  const { pick, lines, where, k, recent } = d;
  const alerts = await payoutAlerts();
  const pct = k.lines ? Math.round((k.matched / k.lines) * 1000) / 10 : 0;
  const bookings = [...new Set(lines.filter((l) => l.confirmation_code).map((l) => l.confirmation_code))];
  const linesSum = lines.reduce((s, l) => s + BigInt(l.amount_minor), 0n);
  const ties = pick ? linesSum - BigInt(pick.paid_out_minor) : 0n;
  const total = where.owners + where.commission + where.cleaning + where.lumina + (where.other > 0n ? where.other : 0n);
  const w = (v: bigint) => (total > 0n ? `${Number((v * 1000n) / total) / 10}%` : "0");
  const up = sp.upload ? { ok: sp.upload.startsWith("ok:"), text: sp.upload.slice(sp.upload.indexOf(":") + 1) } : null;
  const live = (on: boolean, warn = false) => `src${on ? (warn ? " warn" : "") : " off"}`;

  return (<>
    <LedgerHeader eyebrow="Reconcile" title="One deposit. Every dollar explained."
      sub="Ledger splits each batched Airbnb payout into its bookings, fees and taxes, then matches it to the bank on its own."
      right={k.lines ? <div className="big-count"><b>{k.matched}</b><span>of {k.lines} matched</span><div><span className="chip">{pct}% automatic</span></div></div> : null} />
    <div className="chips-row">
      <span className={live(true)}><i />Guesty</span>
      <span className={live(k.payouts > 0)}><i />Airbnb{k.latest ? ` · to ${shortDay(k.latest)}` : ""}</span>
      <span className={live(k.bank_lines > 0, k.live_banks === 0)}><i />Relay trust{k.live_banks ? " · live" : k.bank_lines ? " · statements" : ""}</span>
      <span className="src off"><i />Vrbo</span>
      <span className="src off"><i />Stripe</span>
      <span className="src"><i />Ramp</span>
      <span className="src off"><i />Breezeway</span>
      <span className="src off"><i />QuickBooks</span>
    </div>

    <div className="cols-main">
      <div className="stack">
      <section className="panel">
        {!pick ? (
          <div className="coming"><Icon.reconcile /><div><b>No Airbnb payouts yet</b><small>Add your Airbnb transaction file below and every deposit shows up here, split by booking.</small></div></div>
        ) : (<>
          <div className="deposit-h">
            <span className="ic"><Icon.bank /></span>
            <div><b>Airbnb payout · {pick.account ?? `account …${pick.destination_last4 ?? "?"}`}</b>
              <small>Paid {shortDay(pick.d)}{pick.reference_code ? ` · ${pick.reference_code}` : ""}</small></div>
            <div className="amt"><b>{usd(pick.paid_out_minor)}</b>
              <span className={`chip${pick.in_bank ? "" : " wait"}`}>{pick.in_bank ? "Bank and Airbnb agree" : pick.purpose === "TRUST" ? "Bank line not seen yet" : "Not the trust account"}</span></div>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="lt">
              <thead><tr><th>Home</th><th>Booking</th><th>Stay</th><th className="num">Booked</th><th className="num">Airbnb fee</th><th className="num">Tax remitted</th><th className="num">Net</th><th></th></tr></thead>
              <tbody>{lines.map((l) => (
                <tr key={l.line_no}>
                  <td><span className="homecell"><Thumb url={l.photo_url} />{l.home ?? <span className="muted">{l.listing_title ?? (l.kind === "Resolution Payout" ? "Airbnb adjustment" : l.kind)}</span>}</span></td>
                  <td className="soft">{l.confirmation_code ?? l.kind}</td>
                  <td className="soft" style={{ whiteSpace: "nowrap" }}>{l.s && l.e ? range(l.s, l.e) : "–"}</td>
                  <td className="num">{l.gross_minor != null ? usd(l.gross_minor) : "–"}</td>
                  <td className="num soft">{neg(l.service_fee_minor)}</td>
                  <td className="num soft">{neg(l.channel_remitted_tax_minor)}</td>
                  <td className="num"><b>{usd(l.amount_minor)}</b></td>
                  <td>{l.reservation_id ? <span className="chip">Matched</span> : l.confirmation_code ? <span className="chip warn">Not in Guesty</span> : <span className="chip wait">Adjustment</span>}</td>
                </tr>))}</tbody>
              <tfoot><tr><td colSpan={6}>{ties === 0n ? `${bookings.length} ${bookings.length === 1 ? "booking adds" : "bookings add"} up to the deposit exactly` : `Items are ${usd(ties < 0n ? -ties : ties)} ${ties < 0n ? "short of" : "over"} the deposit (Airbnb fast-pay fee)`}</td><td className="num">{usd(linesSum)}</td><td /></tr></tfoot>
            </table>
          </div>
          <div className="payout-pick" aria-label="Other payouts">
            {recent.slice(0, 14).map((r: any) => (
              <Link key={r.id} href={`/reconcile?p=${r.id}`} className={r.id === pick.id ? "on" : ""}>{shortDay(r.d)} · {usd(r.paid_out_minor)}</Link>))}
          </div>
        </>)}
      </section>
      <Panel title="Late or missing payouts" right={alerts ? `${alerts.missing.length + alerts.notInBank.length}` : undefined}>
        {!alerts || (!alerts.cover?.a && !alerts.bankCover?.a) ? <p className="muted" style={{ margin: 0 }}>Turns on once an Airbnb file or bank lines are loaded.</p> : (<>
          <p style={{ margin: "0 0 10px" }}>Airbnb pays about a day after check-in. Ledger flags bookings with no payout 3 days after check-in, and trust payouts that haven't reached the bank after 5 days. Co-hosted homes and homes Airbnb pays to another account are skipped. Only dates the files cover are checked{alerts.cover?.a ? ` (Airbnb ${shortDay(alerts.cover.a)} to ${shortDay(alerts.cover.b)}` : ""}{alerts.bankCover?.a ? `, bank ${shortDay(alerts.bankCover.a)} to ${shortDay(alerts.bankCover.b)})` : alerts.cover?.a ? ")" : ""}.</p>
          {alerts.missing.length === 0 && alerts.notInBank.length === 0 ? <span className="chip">Nothing late</span> : (
            <table className="lt"><tbody>
              {alerts.notInBank.slice(0, 8).map((o: any) => (<tr key={o.id}><td><span className="chip bad">Not in bank</span></td><td>Airbnb payout {o.reference_code ?? ""}</td><td className="soft">paid {shortDay(o.d)}</td><td className="num"><b>{usd(o.paid_out_minor)}</b></td></tr>))}
              {alerts.missing.slice(0, 12).map((r: any) => (<tr key={r.id}><td><span className="chip warn">No payout</span></td><td><Link href={`/properties/${r.property_id}`}>{r.home}</Link> · {r.confirmation_code}</td><td className="soft">checked in {shortDay(r.ci)}</td><td className="num"><b>{usd(r.expected_payout_minor)}</b></td></tr>))}
            </tbody></table>)}
          {alerts.missing.length > 12 ? <p className="ghost-note" style={{ margin: "8px 0 0" }}>{alerts.missing.length - 12} more. Often these were paid to another Airbnb account; adding that account's file clears them.</p> : null}
        </>)}
      </Panel>
      </div>

      <div className="stack">
        <Panel title="Where it goes">
          {pick && total > 0n ? (<>
            <div className="bar"><i style={{ width: w(where.owners), background: "#1C1A17" }} /><i style={{ width: w(where.commission), background: "#E2CFA4" }} /><i style={{ width: w(where.cleaning), background: "#B89A68" }} /><i style={{ width: w(where.lumina), background: "#8C7B62" }} />{where.other > 0n ? <i style={{ width: w(where.other), background: "#D8D0C2" }} /> : null}</div>
            {where.owners ? <div className="legend-row"><i style={{ background: "#1C1A17" }} /><span>Owners</span><b>{usd(where.owners)}</b></div> : null}
            {where.commission ? <div className="legend-row"><i style={{ background: "#E2CFA4" }} /><span>Lumina commission</span><b>{usd(where.commission)}</b></div> : null}
            {where.cleaning ? <div className="legend-row"><i style={{ background: "#B89A68" }} /><span>Cleaning and guest fees</span><b>{usd(where.cleaning)}</b></div> : null}
            {where.lumina ? <div className="legend-row"><i style={{ background: "#8C7B62" }} /><span>Lumina's own homes</span><b>{usd(where.lumina)}</b></div> : null}
            {where.other > 0n ? <div className="legend-row"><i style={{ background: "#D8D0C2" }} /><span>Extra items (fees, adjustments)</span><b>{usd(where.other)}</b></div> : null}
            <p className="ghost-note" style={{ margin: "10px 0 0" }}>Commission terms are set once per owner contract and applied to every booking automatically.</p>
          </>) : <p className="muted" style={{ margin: 0 }}>Shows how each deposit splits between owners, Lumina and fees once a payout is loaded.</p>}
        </Panel>

        <div id="rules" />
        <Panel title="Rules" right={<Link href="/rules">Build and edit rules</Link>}>
          <div className="btn-row" style={{ marginTop: 0, marginBottom: 8 }}><Link className="btn-dark" href="/reconcile/lines">Sort bank lines one by one</Link><Link className="btn-line" href="/rules">New rule</Link></div>
          {d.learned.map((r: any) => (
            <div className="rule" key={r.id} style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
              <div style={{ flex: 1 }}><b>Money {r.direction === "IN" ? "in" : "out"} like "{String(r.example).length > 40 ? String(r.example).slice(0, 38) + "…" : r.example}": {r.label}{r.owner ? `, ${r.owner}` : ""}{r.home ? `, ${r.home}` : ""}</b>
                <small>{r.learned ? "Learned from" : "Made by"} {r.created_by} on {r.created} · sorts {r.uses} line{r.uses === 1 ? "" : "s"} · <Link href={`/rules?edit=${r.id}#r-${r.id}`}>Edit</Link></small></div>
              <form action={retireRuleAction}><input type="hidden" name="rule" value={r.id} /><button className="btn-line" type="submit" style={{ fontSize: 12, padding: "4px 10px" }}>Turn off</button></form>
            </div>))}
          {d.learned.length === 0 ? <div className="rule"><b>No rules learned from your choices yet</b><small>When you sort a bank line on the <Link href="/books#sort">Ledger</Link> page, Ledger remembers it and sorts lines like it automatically.</small></div> : null}
          {d.rules.map((r: any) => (<div className="rule" key={r.alias}><b>"{String(r.alias).length > 44 ? String(r.alias).slice(0, 42) + "…" : r.alias}" goes to {r.home}</b><small>Airbnb title linked once, used on every payout</small></div>))}
          {d.accounts.filter((a: any) => a.purpose === "TRUST").map((a: any) => (<div className="rule" key={a.last4}><b>Deposits to account …{a.last4} are trust money</b><small>{a.label}</small></div>))}
          <div className="rule"><b>Airbnb fast-pay fee comes off the payout, not the owner</b><small>Built in for every Airbnb deposit</small></div>
        </Panel>

        <Panel title={`Still open · ${k.needs}`}>
          <p style={{ margin: "0 0 12px" }}>Each one says what happened and what to do. {k.open_all - k.needs > 0 ? `${k.open_all - k.needs} more are small and can wait.` : ""}</p>
          {d.problems.slice(0, 4).map((p: any) => <div className="legend-row" key={p.kind}><span>{KIND_LABELS[p.kind] ?? p.kind}</span><b>{p.n}</b></div>)}
          <div className="btn-row"><Link className="btn-gold" href="/problems">Resolve {k.needs} items</Link></div>
        </Panel>

        <Panel title="Add Airbnb file" id="upload">
          {up ? <div className={`notice ${up.ok ? "ok" : "warn"}`} style={{ marginBottom: 12 }}>{up.text}</div> : null}
          <form action={uploadAirbnbAction} className="stack" style={{ gap: 10 }}>
            <small className="muted">In Airbnb, open Earnings, then Transaction history, and download the CSV. Guest names in the file are dropped, never stored.</small>
            <input type="file" name="file" accept=".csv,text/csv" required />
            <button className="btn-dark" type="submit">Upload and match</button>
          </form>
        </Panel>
      </div>
    </div>
  </>);
}
