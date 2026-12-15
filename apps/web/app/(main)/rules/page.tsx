import Link from "next/link";
import { rulesPage } from "@/lib/rules-data";
import { saveBankRuleAction, bankRuleStateAction, saveCardRuleAction, cardRuleStateAction } from "@/lib/rules-actions";
import { usd } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";

const dollars = (v: any) => (v == null ? "" : (Number(v) / 100).toFixed(2));
const small = { fontSize: 12, padding: "4px 10px" } as const;

function BankRuleForm({ d, r }: { d: any; r?: any }) {
  const splits: any[] = r?.splits ?? [];
  return (
    <form action={saveBankRuleAction} className="rule-form">
      {r ? <input type="hidden" name="id" value={r.id} /> : null}
      <section className="rf-step">
        <div className="rf-h"><span>1</span>When a trust bank line…</div>
        <div className="rf-sentence">
          <label className="rf-mode">its description<select name="mode" defaultValue={r?.match_mode ?? "CONTAINS"}>{d.modes.map((m: any) => <option key={m.key} value={m.key}>{m.label}</option>)}</select></label>
          <label className="rf-grow">this text<input name="match" required minLength={3} defaultValue={r?.match_mode === "LIKE" ? r?.example : r?.match_text ?? ""} placeholder="e.g. BLUE WAVE POOLS" /></label>
        </div>
        <div className="rf-sentence">
          <label className="rf-money">and the amount is from $<input name="min" inputMode="decimal" defaultValue={dollars(r?.amount_min_minor)} placeholder="any amount" /></label>
          <label className="rf-money">up to $<input name="max" inputMode="decimal" defaultValue={dollars(r?.amount_max_minor)} placeholder="any amount" /></label>
          <label className="rf-grow">on this account<select name="account" defaultValue={r?.financial_account_id ?? ""}><option value="">Any trust account</option>{d.accounts.filter((a: any) => a.purpose === "TRUST").map((a: any) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        </div>
        <p className="rf-hint">Leave the amounts empty to match any amount.</p>
      </section>
      <section className="rf-step">
        <div className="rf-h"><span>2</span>…then it is</div>
        <div className="rf-sentence">
          <label className="rf-grow">what the money was<select name="treatment" defaultValue={r?.treatment ?? "HOME_EXPENSE"}>
            <optgroup label="Money out">{d.choices.filter((c: any) => c.dir === "OUT").map((c: any) => <option key={c.key} value={c.key}>{c.label}</option>)}</optgroup>
            <optgroup label="Money in">{d.choices.filter((c: any) => c.dir === "IN").map((c: any) => <option key={c.key} value={c.key}>{c.label}</option>)}</optgroup>
          </select></label>
        </div>
        <div className="rf-sentence">
          <label className="rf-grow">for this home<select name="property" defaultValue={r?.property_id ?? ""}><option value="">No home (or split below)</option>{d.homes.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>
          <label className="rf-grow">for this owner (owner payments only)<select name="party" defaultValue={r?.party_id ?? ""}><option value="">No owner</option>{d.owners.map((o: any) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
        </div>
        <details className="rf-split" open={splits.length > 0}>
          <summary>Split a shared bill across homes (by percent)</summary>
          {[0, 1, 2, 3].map((i) => (
            <div className="rf-sentence" key={i}>
              <label className="rf-grow">Home {i + 1}<select name={`home${i + 1}`} defaultValue={splits[i]?.propertyId ?? ""}><option value="">–</option>{d.homes.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>
              <label className="rf-money">share %<input name={`pct${i + 1}`} inputMode="decimal" defaultValue={splits[i]?.bps != null ? String(splits[i].bps / 100) : ""} placeholder="50" /></label>
            </div>))}
          <p className="rf-hint">Leave &quot;for this home&quot; empty when you split. Shares must add up to 100%; each home&apos;s share is charged to its owners by their ownership.</p>
        </details>
      </section>
      <section className="rf-step">
        <div className="rf-h"><span>3</span>Name and notes (optional)</div>
        <div className="rf-sentence">
          <label className="rf-grow">Name<input name="name" defaultValue={r?.name ?? ""} placeholder="e.g. Pool service, shared" /></label>
          <label className="rf-grow">Note<input name="note" defaultValue={r?.note ?? ""} placeholder="Why this rule exists" /></label>
          <label className="rf-money">Order<input name="priority" type="number" min={1} max={999} defaultValue={r?.priority ?? 100} title="Lower numbers are checked first" /></label>
        </div>
        <p className="rf-hint">Order: when two rules fit the same line, the lower number wins.</p>
      </section>
      <div className="btn-row"><button className="btn-dark" type="submit">{r ? "Save changes" : "Save rule"}</button>
        <span className="rf-hint">Lines you sorted by hand always keep your answer. {r ? "Saving keeps the old version in the history." : ""}</span></div>
    </form>);
}

function CardRuleForm({ d, r }: { d: any; r?: any }) {
  return (
    <form action={saveCardRuleAction} className="rule-form">
      {r ? <input type="hidden" name="id" value={r.id} /> : null}
      <section className="rf-step">
        <div className="rf-h"><span>1</span>When a card purchase&apos;s merchant starts with…</div>
        <div className="rf-sentence">
          <label className="rf-grow">Merchant<input name="match" required minLength={3} defaultValue={r?.match_text ?? ""} placeholder="e.g. HOME DEPOT" /></label>
          <label className="rf-grow">Name for this rule (optional)<input name="name" defaultValue={r?.name ?? ""} /></label>
        </div>
      </section>
      <section className="rf-step">
        <div className="rf-h"><span>2</span>…fill in</div>
        <div className="rf-sentence">
          <label className="rf-grow">Vendor<input name="vendor" defaultValue={r?.vendor ?? ""} placeholder="Home Depot" /></label>
          <label className="rf-grow">Category<select name="category" defaultValue={r?.category ?? ""}><option value="">No category</option>{d.categories.map((c: any) => <option key={c.key} value={c.key}>{c.label}</option>)}</select></label>
          <label className="rf-grow">Home<select name="property" defaultValue={r?.property_id ?? ""}><option value="">No home (Lumina&apos;s own cost)</option>{d.homes.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>
        </div>
        <div className="rf-sentence">
          <label className="check"><input type="checkbox" name="billable" defaultChecked={!!r?.owner_billable} /> Bill the home&apos;s owner</label>
          <label className="check"><input type="checkbox" name="apply" defaultChecked /> Also fill in waiting purchases that match</label>
        </div>
      </section>
      <div className="btn-row"><button className="btn-dark" type="submit">{r ? "Save changes" : "Save card rule"}</button></div>
    </form>);
}

export default async function RulesPage({ searchParams }: { searchParams: Promise<{ msg?: string; edit?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Rules" title="Your rules, your way."
    sub="Build the rules that sort trust bank lines and fill in card purchases. Each one says when it applies and what it does. Change one any time: the old version is kept, your name goes on the change, and lines you sorted by hand always keep your answer." />;
  const d = await rulesPage();
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const on = d.bank.filter((r: any) => !r.off), off = d.bank.filter((r: any) => r.off);
  const RuleRow = ({ r }: { r: any }) => (
    <div className={`rule-card${r.off ? " off" : ""}`} id={`r-${r.id}`}>
      <div className="rc-top">
        <div style={{ flex: 1 }}>
          <b>{r.name ?? `Money ${r.direction === "IN" ? "in" : "out"} that ${({ LIKE: "looks like", CONTAINS: "contains", STARTS_WITH: "starts with", EXACT: "is" } as any)[r.match_mode]} "${r.match_mode === "LIKE" ? r.example : r.match_text}"`}</b>
          <small>
            {r.name ? `Description ${({ LIKE: "looks like", CONTAINS: "contains", STARTS_WITH: "starts with", EXACT: "is" } as any)[r.match_mode]} "${r.match_mode === "LIKE" ? r.example : r.match_text}" · ` : ""}
            {r.amount_min_minor != null || r.amount_max_minor != null ? `${r.amount_min_minor != null ? `from ${usd(r.amount_min_minor)}` : ""}${r.amount_max_minor != null ? ` up to ${usd(r.amount_max_minor)}` : ""} · ` : ""}
            {r.account ? `${r.account} · ` : ""}{r.label}{r.owner ? `, ${r.owner}` : ""}{r.home ? `, ${r.home}` : ""}{r.splitText ? `, split ${r.splitText}` : ""}
          </small>
          <small>{r.off ? `Off (turned off by ${r.retired_by ?? "someone"})` : `Sorts ${r.uses} line${r.uses === 1 ? "" : "s"}`} · {r.learned ? "learned from" : "made by"} {r.created_by} on {r.created}{r.priority !== 100 ? ` · order ${r.priority}` : ""}{r.note ? ` · ${r.note}` : ""}</small>
        </div>
        <div className="btn-row" style={{ margin: 0 }}>
          <Link className="btn-line" style={small} href={sp.edit === r.id ? "/rules#bank" : `/rules?edit=${r.id}#r-${r.id}`}>{sp.edit === r.id ? "Close" : "Edit"}</Link>
          <form action={bankRuleStateAction}><input type="hidden" name="rule" value={r.id} /><input type="hidden" name="do" value={r.off ? "on" : "off"} /><button className="btn-line" style={small} type="submit">{r.off ? "Turn on" : "Turn off"}</button></form>
          <form action={bankRuleStateAction}><input type="hidden" name="rule" value={r.id} /><input type="hidden" name="do" value="delete" /><button className="btn-line" style={small} type="submit">Delete</button></form>
        </div>
      </div>
      {sp.edit === r.id ? (<>
        <BankRuleForm d={d} r={r} />
        {(d.history.get(r.id) ?? []).length ? <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>History: {(d.history.get(r.id) ?? []).map((h: any) => `${h.action} by ${h.by_name} ${new Date(h.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`).join(" · ")}</div> : null}
      </>) : null}
    </div>);
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="chips-row" style={{ marginBottom: 14 }}>
      <Link className="chip" href="/reconcile/lines">Bank lines, one by one</Link>
      <Link className="chip" href="/expenses">Card purchases</Link>
      <Link className="chip" href="/reconcile">Airbnb payouts</Link>
    </div>
    <div className="stack">
        <Panel title="Trust bank rules" id="bank" right={`${on.length} on`}>
          {on.length === 0 ? <p className="muted" style={{ margin: 0 }}>No rules yet. Make one below, or sort a line on <Link href="/reconcile/lines">Bank lines</Link> and tick &quot;make a rule&quot;.</p> : null}
          {on.map((r: any) => <RuleRow key={r.id} r={r} />)}
          {off.length ? <details style={{ marginTop: 10 }}><summary className="muted">Turned off ({off.length})</summary>{off.map((r: any) => <RuleRow key={r.id} r={r} />)}</details> : null}
          <p className="ghost-note" style={{ margin: "10px 0 0" }}>Built in and always on: owner payments go to the owner named on the bank line, transfers between Lumina&apos;s own accounts are Lumina money, Stripe and Wander deposits are booking money, and Airbnb payouts are split by booking. A rule or your own answer wins over these where they differ.</p>
        </Panel>
        <Panel title="Card purchase rules" id="card" right={`${d.card.length} on`}>
          {d.card.length === 0 ? <p className="muted" style={{ margin: 0 }}>None yet. Make one below, or code a purchase on Expenses with &quot;remember&quot; ticked.</p> : null}
          {d.card.map((r: any) => (
            <div className="rule-card" key={r.id} id={`c-${r.id}`}>
              <div className="rc-top">
                <div style={{ flex: 1 }}>
                  <b>{r.card_last4 ? `Card …${r.card_last4}: ${r.home ?? "no home"}` : r.name ?? `Merchant starts with "${r.match_text}"`}</b>
                  <small>{[r.vendor, r.category ? d.categories.find((c: any) => c.key === r.category)?.label : null, r.home, r.home ? (r.owner_billable ? "billed to owner" : "not billed") : null].filter(Boolean).join(" · ") || "fills in nothing"}</small>
                  <small>Used on {r.uses} purchase{r.uses === 1 ? "" : "s"} · by {r.created_by}</small>
                </div>
                <div className="btn-row" style={{ margin: 0 }}>
                  {!r.card_last4 ? <Link className="btn-line" style={small} href={sp.edit === r.id ? "/rules#card" : `/rules?edit=${r.id}#c-${r.id}`}>{sp.edit === r.id ? "Close" : "Edit"}</Link> : null}
                  {!r.card_last4 ? <form action={cardRuleStateAction}><input type="hidden" name="rule" value={r.id} /><input type="hidden" name="do" value="apply" /><button className="btn-line" style={small} type="submit">Fill in waiting</button></form> : null}
                  <form action={cardRuleStateAction}><input type="hidden" name="rule" value={r.id} /><input type="hidden" name="do" value="off" /><button className="btn-line" style={small} type="submit">Turn off</button></form>
                  <form action={cardRuleStateAction}><input type="hidden" name="rule" value={r.id} /><input type="hidden" name="do" value="delete" /><button className="btn-line" style={small} type="submit">Delete</button></form>
                </div>
              </div>
              {sp.edit === r.id ? <CardRuleForm d={d} r={r} /> : null}
            </div>))}
        </Panel>
      <Panel title="Make a trust bank rule" id="new-bank"><BankRuleForm d={d} /></Panel>
      <Panel title="Make a card purchase rule" id="new-card"><CardRuleForm d={d} /></Panel>
    </div>
  </>);
}
