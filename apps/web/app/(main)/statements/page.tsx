import type { ReactNode } from "react";
import Link from "next/link";
import { statementHomes, statementData, month, shiftMonth, todayKey } from "@/lib/ledger";
import { addLineAction, removeLineAction, noteAction, finalAction, settingsAction, collectionAction } from "@/lib/statement-actions";
import { usd, usd0 } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel, photoBg } from "@/components/ledger-ui";
import { WaitingForGuesty, Empty } from "@/components/ui";
import { PrintButton } from "../cohost-invoices/[id]/print-button";

export const dynamic = "force-dynamic";

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
const SECTION_LABEL: Record<string, string> = {
  CARE: "Property care & supplies", CLEANING: "Cleaning", CHARGE: "Other charge to the owner", HELD: "Held back (pending)",
  UPSELL: "Guest upsell (to the owner)", CREDIT: "Credit to the owner",
};
const GETS = new Set(["UPSELL", "CREDIT"]);
const DEFAULT_FOOTER = "602.932.0520 · owners@staywithlumina.com · staywithlumina.com";
const DEFAULT_TAGLINE = "Transparent reporting. Exceptional care. Maximum returns.";
const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** A small donut: where the money collected went. */
function Donut({ parts }: { parts: { label: string; v: bigint; c: string }[] }) {
  const total = sum(parts.map((p) => (p.v > 0n ? p.v : 0n)));
  let at = 0;
  const R = 52, C = 2 * Math.PI * R;
  return (
    <svg viewBox="0 0 140 140" width="140" height="140" role="img" aria-label="Where the money went">
      <circle cx="70" cy="70" r={R} fill="none" stroke="#EFE9DE" strokeWidth="22" />
      {total > 0n ? parts.filter((p) => p.v > 0n).map((p) => {
        const f = Number((p.v * 10000n) / total) / 10000;
        const el = <circle key={p.label} cx="70" cy="70" r={R} fill="none" stroke={p.c} strokeWidth="22" strokeDasharray={`${f * C} ${C}`} strokeDashoffset={-at * C} transform="rotate(-90 70 70)" />;
        at += f; return el;
      }) : null}
    </svg>);
}

export default async function StatementsPage({ searchParams }: { searchParams: Promise<{ h?: string; m?: string; msg?: string }> }) {
  const sp = await searchParams;
  const homes = await statementHomes();
  const head = (r?: ReactNode) => <LedgerHeader eyebrow="Statements" title="Owner statements" sub="Built from the bookings and the owner's charges. Drafts can be edited: add supplies, cleaning, upsells or adjustments, write a note, then mark it final." right={r} />;
  if (!homes.length) return (<>{head()}<WaitingForGuesty /></>);
  const pick = homes.find((h: any) => h.id === sp.h) ?? homes.find((h: any) => h.model === "CUSTODIAL") ?? homes[0];
  const d = await statementData(pick.id, sp.m);
  if (!d) return (<>{head()}<Empty title="Home not found" /></>);
  const { p, m, cur, owners, model } = d;
  const custodial = model === "CUSTODIAL";
  const st = d.draft.statement, final = st?.status === "FINAL";
  const lines = d.draft.lines as any[];
  const chargeIdsFromLines = new Set(lines.filter((l) => l.charge_id).map((l) => l.charge_id));
  const sectionOfCharge = new Map(lines.filter((l) => l.charge_id).map((l) => [l.charge_id, l.section]));

  // Stays: owner stays (no money) are listed but not counted as paid nights.
  const ownerStay = (s: any) => s.payout === 0n && s.ownerGross === 0n;
  const paid = cur.filter((s) => !ownerStay(s));
  const collected = sum(paid.map((s) => s.payout));
  const accommodation = sum(paid.map((s) => s.ownerGross));
  const channelFees = sum(paid.map((s) => s.channelFeeOwner));
  const adj = d.adjustment;
  const commission = sum(paid.map((s) => s.commission)) - (adj?.reductionMinor ?? 0n);
  const taxes = sum(paid.map((s) => s.taxes));
  const cleaningFees = sum(paid.map((s) => s.luminaNet - s.commission));
  const nightsPaid = paid.reduce((n, s) => n + s.nights, 0);
  const adr = nightsPaid ? accommodation / BigInt(nightsPaid) : 0n;
  const revpar = d.daysInMonth ? accommodation / BigInt(d.daysInMonth) : 0n;
  const rate = paid.find((s) => s.rateBps != null)?.rateBps;
  const issues = cur.filter((s) => s.issue);

  // Care & supplies: owner charges billed this month (receipts, work orders, statement lines), plus statement-only lines.
  const charges = (d.charges as any[]).map((c) => ({ id: c.id, day: c.charge_on, label: c.description, amt: BigInt(c.total_minor), section: sectionOfCharge.get(c.id) ?? "CARE", fromLine: chargeIdsFromLines.has(c.id), source: c }));
  const extra = lines.filter((l) => !l.charge_id).map((l) => ({ id: l.id, day: l.line_on, label: l.label, amt: BigInt(l.amount_minor), section: l.section as string, line: l }));
  const ownerPays = [...charges, ...extra.filter((x) => !GETS.has(x.section))];
  const ownerGets = extra.filter((x) => GETS.has(x.section));
  const bySection = (k: string) => ownerPays.filter((x) => x.section === k);
  const care = sum(bySection("CARE").map((x) => x.amt)), cleaning = sum(bySection("CLEANING").map((x) => x.amt));
  const otherCharges = sum(bySection("CHARGE").map((x) => x.amt)), held = sum(bySection("HELD").map((x) => x.amt));
  const credits = sum(ownerGets.map((x) => x.amt));
  const dueLumina = commission + cleaningFees + taxes + (custodial ? care + cleaning + otherCharges : 0n);
  const distribution = custodial ? collected - dueLumina - held + credits : sum(paid.map((s) => s.ownerNet));
  const lineIdOf = (x: any) => x.line?.id ?? lines.find((l) => l.charge_id === x.id)?.id ?? null;
  const monthsSel = Array.from({ length: 8 }, (_, i) => month(shiftMonth(todayKey().slice(0, 7), 1 - i)));
  const city = [p.address?.city, p.address?.state].filter(Boolean).join(", ");
  const street = (p.address?.street ?? p.display_name) as string;
  const beforeBooks = d.booksStart ? m.to <= d.booksStart : true;
  const owe = (v: bigint) => (v ? `−${usd(v)}` : "–");

  return (<>
    <div className="no-print">
      {head(<>
        <form className="sel-row" action="/statements">
          <select name="h" defaultValue={pick.id} aria-label="Home">{homes.map((h: any) => <option key={h.id} value={h.id}>{h.display_name}{h.owners ? ` · ${h.owners.replace(/\s+/g, " ")}` : ""}</option>)}</select>
          <select name="m" defaultValue={m.key} aria-label="Month">{monthsSel.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select>
          <button className="btn-light" type="submit">Show</button>
        </form>
        <PrintButton />
      </>)}
      <ActionNote msg={sp.msg} />
      <div className="chips-row" style={{ marginBottom: 12 }}>
        <span className={`pill ${final ? "ok" : "warn"}`}>{final ? `Final · ${st.finalized_by}` : "Draft · editable"}</span>
        {beforeBooks ? <span className="pill ghost">Before the books start ({d.booksStart ? fmtDay(d.booksStart) : "not set"}): a preview, nothing here is in the books</span> : null}
        {issues.length ? <span className="pill bad">{issues.length} {issues.length === 1 ? "stay needs" : "stays need"} a look: {issues[0]!.issue}</span> : null}
      </div>
    </div>

    <article className="ostmt">
      <header className="os-hero">
        <div className="os-hero-txt">
          <div className="os-logo">Lumina</div>
          <div className="os-addr">{street.toUpperCase()}</div>
          {city ? <div className="os-city">{city}</div> : null}
          <div className="os-label">Owner statement · {m.label.replace(/ (\d{4})$/, "")} 1–{d.daysInMonth}, {m.key.slice(0, 4)}</div>
          {owners.length ? <div className="os-city" style={{ marginTop: 6 }}>Prepared for {owners.map((o: any) => o.display_name).join(" & ")}</div> : null}
        </div>
        <div className="os-photo" style={photoBg(p.photo_url, "linear-gradient(135deg,#2A3A55,#4B6283)")} />
      </header>

      <div className="os-kpis">
        <div><small>{custodial ? "Payouts received" : "Booked revenue"}</small><b>{usd(custodial ? collected : accommodation)}</b></div>
        <div className="hl"><small>{custodial ? "Owner distribution" : "Your share"}</small><b>{usd(distribution)}</b></div>
        <div><small>Paid occupancy</small><b>{d.daysInMonth ? Math.round((nightsPaid / d.daysInMonth) * 100) : 0}%</b><span>{nightsPaid} of {d.daysInMonth} nights</span></div>
        <div><small>Average daily rate</small><b>{nightsPaid ? usd(adr) : "–"}</b></div>
      </div>

      <div className="os-two">
        <section>
          <h3>Property performance</h3>
          <table className="os-t"><tbody>
            <tr><td>Reservations</td><td className="num">{paid.length}</td></tr>
            <tr><td>Nights booked</td><td className="num">{nightsPaid}</td></tr>
            <tr><td>Paid occupancy</td><td className="num">{d.daysInMonth ? Math.round((nightsPaid / d.daysInMonth) * 100) : 0}%</td></tr>
            <tr><td>Average daily rate</td><td className="num">{nightsPaid ? usd(adr) : "–"}</td></tr>
            <tr><td>Accommodation revenue</td><td className="num">{usd(accommodation)}</td></tr>
            <tr><td>RevPAR</td><td className="num">{usd(revpar)}</td></tr>
          </tbody></table>
          <p className="os-foot">ADR is accommodation revenue per paid night. RevPAR is accommodation revenue per calendar night. Owner stays are not counted as paid nights.</p>
        </section>
        <section>
          <h3>Reservation summary</h3>
          <table className="os-t">
            <thead><tr><th>Booking</th><th>In</th><th>Out</th><th className="num">Nights</th><th className="num">Fare</th><th className="num">{custodial ? "Payout" : "Your share"}</th></tr></thead>
            <tbody>{cur.length === 0 ? <tr><td colSpan={6} className="muted">No stays this month.</td></tr> : cur.map((s) => (
              <tr key={s.reservationId}><td>{ownerStay(s) ? "Owner stay" : `${s.channel === "airbnb" ? "Airbnb" : s.channel === "vrbo" ? "Vrbo" : s.channel.charAt(0).toUpperCase() + s.channel.slice(1)}${s.code ? ` · ${s.code}` : ""}`}</td>
                <td>{fmtDay(s.checkIn)}</td><td>{fmtDay(s.checkOut)}</td><td className="num">{s.nights}</td>
                <td className="num">{ownerStay(s) ? "$0.00" : usd(s.ownerGross)}</td><td className="num">{s.issue ? <span className="pill warn">check</span> : s.ownerCollected ? <span className="soft">Paid to owner</span> : usd(custodial ? s.payout : s.ownerNet)}</td></tr>))}</tbody>
          </table>
          <p className="os-foot">Guest names are left off. Each booking is shown by its channel confirmation code.{cur.some((s) => s.ownerCollected) ? " \"Paid to owner\" stays were paid to you directly: they're shown for information and are not part of the money Lumina holds or the distribution." : ""}</p>
        </section>
      </div>

      <div className="os-two">
        <section>
          <h3>Financial summary</h3>
          {custodial ? (
            <table className="os-t fin"><tbody>
              <tr><td>Payouts received by Lumina ({paid.filter((s) => !s.ownerCollected).length} {paid.filter((s) => !s.ownerCollected).length === 1 ? "stay" : "stays"})</td><td className="num">{usd(collected)}</td></tr>
              <tr className="sub"><td>Total collected</td><td className="num">{usd(collected)}</td></tr>
              <tr><td>Management commission{rate != null ? ` (${rate / 100}%)` : ""}</td><td className="num">{owe(commission)}</td></tr>
              {cleaningFees ? <tr><td>{cleaning ? "Guest fees kept by Lumina" : "Cleaning and guest fees kept by Lumina"}</td><td className="num">{owe(cleaningFees)}</td></tr> : null}
              <tr><td>Occupancy taxes to remit</td><td className="num">{owe(taxes)}</td></tr>
              {cleaning ? <tr><td>Cleaning</td><td className="num">{owe(cleaning)}</td></tr> : null}
              <tr><td>Property care & supplies</td><td className="num">{owe(care)}</td></tr>
              {otherCharges ? <tr><td>Other charges</td><td className="num">{owe(otherCharges)}</td></tr> : null}
              <tr className="sub"><td>Total due to Lumina</td><td className="num">{usd(dueLumina)}</td></tr>
              {ownerGets.map((x) => <tr key={x.id}><td>{SECTION_LABEL[x.section]}: {x.label}</td><td className="num">+{usd(x.amt)}</td></tr>)}
              {bySection("HELD").map((x) => <tr key={x.id}><td>Held back: {x.label}</td><td className="num">−{usd(x.amt)}</td></tr>)}
            </tbody></table>
          ) : (
            <table className="os-t fin"><tbody>
              <tr><td>Accommodation revenue</td><td className="num">{usd(accommodation)}</td></tr>
              <tr><td>Channel host fees</td><td className="num">{owe(channelFees)}</td></tr>
              <tr><td>Management commission{rate != null ? ` (${rate / 100}%)` : ""}</td><td className="num">{owe(commission)}</td></tr>
              <tr className="sub"><td>Your share (the channel pays you directly)</td><td className="num">{usd(distribution)}</td></tr>
              {ownerPays.length ? <tr><td colSpan={2} className="muted">Charges below are invoiced to you separately.</td></tr> : null}
            </tbody></table>
          )}
          <div className="os-net"><span>Net owner distribution</span><b>{usd(distribution)}</b></div>
          {adj && rate != null ? <p className="os-foot">Commission is {adj.rateBps / 100}% of {usd(adj.baseMinor - adj.chargesMinor > 0n ? adj.baseMinor - adj.chargesMinor : 0n)}: net revenue of {usd(adj.baseMinor)} less {adj.sections.map((x: string) => SECTION_LABEL[x]?.toLowerCase()).join(" and ")} of {usd(adj.chargesMinor)}.</p> : null}
          {cleaning && !cleaningFees ? <p className="os-foot">The guest cleaning fees are part of the payouts; the cleaning line is the actual cost of cleaning the home this month.</p> : null}
          <p className="os-foot">{custodial
            ? `Guests' payments for ${m.label.split(" ")[0]} stays came into Lumina's owner trust account. Lumina's commission, the cleaning and guest fees, the occupancy taxes Lumina remits, and the costs of caring for the home come out first; the rest is your distribution.`
            : "The channel pays you directly. Lumina's commission and any charges are invoiced to you."}</p>
        </section>
        <section>
          <h3>Where the {usd0(custodial ? collected : accommodation)} went</h3>
          <div className="os-donut">
            <Donut parts={[{ label: "Owner", v: distribution, c: "#1F2E4A" }, { label: "Commission", v: commission, c: "#C8AE78" }, { label: "Cleaning & fees", v: cleaningFees + cleaning, c: "#8FA3BF" }, { label: "Taxes", v: taxes, c: "#B9B2A6" }, { label: "Care", v: care + otherCharges, c: "#6F8A6A" }]} />
            <div className="os-legend">
              {[["#1F2E4A", "Owner distribution", distribution], ["#C8AE78", "Management commission", commission], ["#8FA3BF", "Cleaning and guest fees", cleaningFees + cleaning], ["#B9B2A6", "Occupancy taxes", taxes], ["#6F8A6A", "Care & supplies", care + otherCharges]]
                .filter(([, , v]) => (v as bigint) > 0n).map(([c, l, v]) => <div key={l as string}><i style={{ background: c as string }} />{l as string}<b>{usd(v as bigint)}</b></div>)}
            </div>
          </div>
          {rate != null ? <p className="os-foot">Commission is {rate / 100}% under your management agreement.</p> : null}
        </section>
      </div>

      <section className="os-full">
        <h3>Property care & supplies</h3>
        <table className="os-t">
          <thead><tr><th>Date</th><th>Item</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {ownerPays.filter((x) => x.section !== "HELD").length === 0 ? <tr><td colSpan={3} className="muted">Nothing this month.</td></tr> : ownerPays.filter((x) => x.section !== "HELD").map((x) => (
              <tr key={x.id}><td>{x.day ? fmtDay(x.day) : "–"}</td><td>{x.label}</td><td className="num">{usd(x.amt)}</td></tr>))}
          </tbody>
          <tfoot><tr><td colSpan={2}>Total</td><td className="num">{usd(care + cleaning + otherCharges)}</td></tr></tfoot>
        </table>
      </section>

      {ownerGets.some((x) => x.section === "UPSELL") ? (
        <section className="os-full"><h3>Guest upsells</h3>
          <table className="os-t"><tbody>{ownerGets.filter((x) => x.section === "UPSELL").map((x) => <tr key={x.id}><td>{x.label}</td><td className="num">{usd(x.amt)}</td></tr>)}</tbody></table>
          <p className="os-foot">Upsells go 100% to the owner.</p></section>) : null}

      {st?.note ? <section className="os-full"><h3>Notes</h3><p style={{ whiteSpace: "pre-wrap", margin: 0 }}>{st.note}</p></section> : null}

      <footer className="os-footer">
        <div>{d.settings.footer ?? DEFAULT_FOOTER}</div>
        <div className="os-tag">{(d.settings.tagline ?? DEFAULT_TAGLINE).toUpperCase()}</div>
      </footer>
    </article>

    <div className="no-print" id="edit" style={{ marginTop: 18 }}>
      <div className="cols-main">
        <div className="stack">
          <Panel title={final ? "This statement is final" : "Edit this draft"} right={final ? `by ${st.finalized_by}` : `${lines.length} added line${lines.length === 1 ? "" : "s"}`}>
            {!final ? (<>
              <form action={addLineAction} className="rule-form" style={{ marginTop: 0 }}>
                <input type="hidden" name="h" value={pick.id} /><input type="hidden" name="m" value={m.key} />
                <div className="rf-row">
                  <label>Kind<select name="section" defaultValue="CARE">{Object.entries(SECTION_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
                  <label style={{ flex: 2 }}>What it is<input name="label" required placeholder="e.g. Pool filter, Target supplies, Pet fee" /></label>
                  <label>$<input name="amount" required inputMode="decimal" placeholder="125.00" /></label>
                  <label>Date<input name="on" type="date" min={m.from} max={shiftMonth(m.key, 1) + "-01"} /></label>
                </div>
                <div className="btn-row"><button className="btn-dark" type="submit">Add line</button>
                  <small className="muted">{beforeBooks ? "This month is before the books start, so lines stay on the statement only." : custodial ? "Lines the owner pays are billed to them in the books. Credits and held amounts stay on the statement." : "The owner is invoiced for lines they pay."}</small></div>
              </form>
              {d.cleaningSuggestion ? <form action={addLineAction} className="btn-row" style={{ marginTop: 10 }}>
                <input type="hidden" name="h" value={pick.id} /><input type="hidden" name="m" value={m.key} /><input type="hidden" name="section" value="CLEANING" />
                <input type="hidden" name="label" value={`${d.cleaningSuggestion.count} ${d.cleaningSuggestion.count === 1 ? "cleaning" : "cleanings"} × ${usd(d.cleaningSuggestion.eachMinor)}`} />
                <input type="hidden" name="amount" value={(Number(d.cleaningSuggestion.totalMinor) / 100).toFixed(2)} />
                <button className="btn-light" type="submit">Add cleaning: {d.cleaningSuggestion.count} × {usd(d.cleaningSuggestion.eachMinor)} = {usd(d.cleaningSuggestion.totalMinor)}</button>
                <small className="muted">This home is charged its actual cleaning cost per stay, owner stays included.</small>
              </form> : null}
              {cur.filter((s) => !/^airbnb/i.test(s.channel) && !ownerStay(s)).map((s) => (
                <form key={s.reservationId} action={collectionAction} className="btn-row" style={{ marginTop: 10 }}>
                  <input type="hidden" name="h" value={pick.id} /><input type="hidden" name="m" value={m.key} /><input type="hidden" name="res" value={s.reservationId} />
                  <input type="hidden" name="who" value={s.ownerCollected ? "LUMINA" : "OWNER"} />
                  <small>{s.channel.charAt(0).toUpperCase() + s.channel.slice(1)} stay {fmtDay(s.checkIn)}–{fmtDay(s.checkOut)}: {s.ownerCollected ? "the guest paid the owner directly." : "the guest paid Lumina."}</small>
                  <button className="btn-line" style={{ fontSize: 12, padding: "4px 10px" }} type="submit">{s.ownerCollected ? "Guest paid Lumina" : "Guest paid the owner"}</button>
                </form>))}
              {lines.length ? <table className="lt" style={{ marginTop: 12 }}><tbody>{lines.map((l) => (
                <tr key={l.id}><td>{SECTION_LABEL[l.section]}</td><td>{l.label}</td><td className="num">{GETS.has(l.section) ? "+" : "−"}{usd(l.amount_minor)}</td>
                  <td className="soft">{l.charge_id ? "in the books" : "statement only"} · {l.created_by}</td>
                  <td><form action={removeLineAction}><input type="hidden" name="h" value={pick.id} /><input type="hidden" name="m" value={m.key} /><input type="hidden" name="line" value={l.id} /><button className="btn-line" style={{ fontSize: 12, padding: "4px 10px" }} type="submit">Remove</button></form></td></tr>))}</tbody></table> : null}
              <form action={noteAction} className="rule-form">
                <input type="hidden" name="h" value={pick.id} /><input type="hidden" name="m" value={m.key} />
                <label>Note to the owner (prints on the statement)<textarea name="note" rows={3} defaultValue={st?.note ?? ""} style={{ width: "100%", border: "1px solid #D0D5DD", borderRadius: 8, padding: 8 }} /></label>
                <div><button className="btn-line" type="submit">Save note</button></div>
              </form>
              <form action={finalAction} style={{ marginTop: 14 }}>
                <input type="hidden" name="h" value={pick.id} /><input type="hidden" name="m" value={m.key} /><input type="hidden" name="total" value={distribution.toString()} />
                <button className="btn-gold" type="submit" disabled={issues.length > 0} title={issues.length ? "Sort the stays that need a look first" : ""}>Mark final ({usd(distribution)})</button>
                {issues.length ? <small className="muted" style={{ marginLeft: 8 }}>Sort the stays that need a look first.</small> : null}
              </form>
            </>) : (
              <form action={finalAction} className="rule-form" style={{ marginTop: 0 }}>
                <input type="hidden" name="h" value={pick.id} /><input type="hidden" name="m" value={m.key} /><input type="hidden" name="do" value="reopen" />
                <p style={{ margin: 0 }}>Marked final by {st.finalized_by} on {new Date(st.finalized_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })} at {usd(st.final_total_minor)}. Reopen it to change anything.</p>
                <div className="rf-row"><label style={{ flex: 3 }}>Why reopen<input name="reason" required placeholder="e.g. Late plumbing invoice" /></label></div>
                <div><button className="btn-line" type="submit">Reopen as draft</button></div>
              </form>)}
            <p className="ghost-note" style={{ margin: "12px 0 0" }}>Receipts approved on <Link href="/expenses">Expenses</Link> and charges on <Link href="/charges">Owner charges</Link> show here by themselves. Nothing here pays the owner; payouts are approved on <Link href="/payouts">Payouts</Link>.</p>
          </Panel>
        </div>
        <div className="stack">
          <Panel title="History">
            {d.draft.history.length === 0 ? <p className="muted" style={{ margin: 0 }}>No edits yet.</p> : d.draft.history.map((h: any, i: number) => (
              <div className="rule" key={i}><b>{h.by_name} {h.action}{h.detail?.label ? `: ${h.detail.label}` : ""}{h.detail?.reason ? ` (${h.detail.reason})` : ""}</b><small>{new Date(h.at).toLocaleString("en-US", { timeZone: "America/Phoenix", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small></div>))}
          </Panel>
          <Panel title="Statement footer">
            <form action={settingsAction} className="rule-form" style={{ marginTop: 0 }}>
              <input type="hidden" name="h" value={pick.id} /><input type="hidden" name="m" value={m.key} />
              <label>Contact line<input name="footer" defaultValue={d.settings.footer ?? DEFAULT_FOOTER} /></label>
              <label>Tagline<input name="tagline" defaultValue={d.settings.tagline ?? DEFAULT_TAGLINE} /></label>
              <div><button className="btn-line" type="submit">Save for all statements</button></div>
            </form>
          </Panel>
        </div>
      </div>
    </div>
  </>);
}
