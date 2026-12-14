import Link from "next/link";
import { notFound } from "next/navigation";
import { getOwner } from "@/lib/queries";
import { usd } from "@/lib/format";
import { ModelPill, PageHeader, Stat } from "@/components/ui";
import { ActionNote, Panel } from "@/components/ledger-ui";
import { bankChanges } from "@/lib/controls";
import { recordBankChangeAction, verifyBankChangeAction } from "@/lib/actions";

const fmt = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export default async function OwnerPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const d = await getOwner(id);
  if (!d) notFound();
  const year = new Date().getFullYear();
  const name = d.o.display_name.replace(/\s+/g, " ");
  const stays = d.homes.reduce((s: number, h: any) => s + h.stays, 0);
  const upcoming = d.homes.reduce((s: number, h: any) => s + h.upcoming, 0);
  const payout = d.homes.reduce((s: bigint, h: any) => s + (BigInt(h.payout) * BigInt(h.share_bps)) / 10000n, 0n);
  const changes = await bankChanges(id);
  const pending = changes.find((c: any) => !c.verified_at);
  return (<>
    <div className="muted" style={{ fontSize: 13 }}><Link href="/owners">Owners</Link> / {name}</div>
    <ActionNote msg={sp.msg} />
    <PageHeader title={name} sub="What this owner is owed in trust is on the Ledger page; statements come from the stays below." />
    <div className="stats">
      <Stat label="Homes" value={d.homes.length} />
      <Stat label={`${year} stays`} value={stays} />
      <Stat label="Upcoming stays" value={upcoming} />
      <Stat label={`${year} payouts, their share`} value={usd(payout)} note="Guesty's expected payouts × ownership share, before fees" />
    </div>
    <h2>Homes</h2>
    <div className="table-wrap"><table>
      <thead><tr><th>Home</th><th>How it works</th><th className="num">Share</th><th className="num">{year} stays</th><th className="num">Upcoming</th><th className="num">{year} payouts (whole home)</th></tr></thead>
      <tbody>{d.homes.map((h: any) => (
        <tr key={h.id}>
          <td><Link href={`/properties/${h.id}`}>{h.display_name}</Link><span className="sub">owner since {fmt(h.valid_from)}</span></td>
          <td><ModelPill model={h.model} active={h.status === "active"} /></td>
          <td className="num">{h.share_bps / 100}%</td><td className="num">{h.stays}</td><td className="num">{h.upcoming}</td><td className="num">{usd(h.payout)}</td>
        </tr>
      ))}</tbody>
    </table></div>
    <h2>Coming up</h2>
    {d.upcoming.length === 0 ? <div className="empty"><h3>No upcoming stays</h3></div> : (
      <div className="table-wrap"><table>
        <thead><tr><th>Dates</th><th>Home</th><th>Channel</th><th className="num">Expected payout</th></tr></thead>
        <tbody>{d.upcoming.map((r: any, i: number) => (
          <tr key={i}><td>{fmt(r.check_in)} – {fmt(r.check_out)}<span className="sub">{r.nights} nights</span></td><td><Link href={`/properties/${r.property_id}`}>{r.home}</Link></td><td>{r.channel}</td><td className="num">{usd(r.expected_payout_minor)}</td></tr>
        ))}</tbody>
      </table></div>
    )}
    <Panel title="Bank details" right={pending ? <span className="chip bad">Payouts on hold</span> : changes.length ? <span className="chip">Confirmed</span> : undefined}>
      <p style={{ margin: "0 0 12px" }}>When an owner says their bank changed, record it here. Their payouts stop until a second person calls them on the phone number you already had (never one from the email that asked for the change) and confirms it. Only the bank name and last 4 digits are kept.</p>
      {pending ? (
        <form action={verifyBankChangeAction} className="stack" style={{ gap: 8, marginBottom: 14 }}>
          <input type="hidden" name="party" value={id} /><input type="hidden" name="change" value={pending.id} />
          <div><b>{pending.bank_name} …{pending.last4}</b> <span className="muted">recorded by {pending.recorded_by} on {fmt(new Date(pending.created_at).toISOString().slice(0, 10))}</span></div>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" name="called" value="yes" /> I called {name.split(" ")[0]} on the number we already had and they confirmed this bank.</label>
          <div className="sel-row"><input name="by" placeholder="Your name (not the person who recorded it)" style={{ minWidth: 280 }} required aria-label="Your name" /><button className="btn-dark" type="submit">Confirm and lift the hold</button></div>
        </form>) : null}
      <form action={recordBankChangeAction} className="sel-row">
        <input type="hidden" name="party" value={id} />
        <input name="bank" placeholder="New bank's name" required aria-label="Bank name" />
        <input name="last4" placeholder="Last 4 digits" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} style={{ width: 120 }} required aria-label="Last 4 digits" />
        <input name="by" placeholder="Your name" required aria-label="Your name" />
        <button className="btn-light" type="submit">Record a bank change</button>
      </form>
      {changes.length ? (<table className="lt" style={{ marginTop: 12 }}><tbody>{changes.map((c: any) => (
        <tr key={c.id}><td>{c.bank_name} …{c.last4}</td><td className="soft">recorded by {c.recorded_by}, {fmt(new Date(c.created_at).toISOString().slice(0, 10))}</td>
          <td>{c.verified_at ? <span className="chip">Confirmed by {c.verified_by}</span> : <span className="chip bad">Waiting for a phone check</span>}</td></tr>))}</tbody></table>) : null}
    </Panel>
  </>);
}
