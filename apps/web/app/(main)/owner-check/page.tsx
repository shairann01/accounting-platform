import Link from "next/link";
import { ownerCheckPage } from "@/lib/spend";
import { billSplitAction, dismissFindingAction, undismissFindingAction, voidChargeAction } from "@/lib/spend-actions";
import { month, shiftMonth } from "@/lib/ledger";
import { usd } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";
const KIND: Record<string, { label: string; cls: string }> = { MISSING: { label: "Money missing", cls: "warn" }, WRONG_AMOUNT: { label: "Wrong amount", cls: "warn" }, SHOULD_NOT_BILL: { label: "Shouldn't be billed", cls: "bad" } };

export default async function OwnerCheckPage({ searchParams }: { searchParams: Promise<{ msg?: string; m?: string }> }) {
  const sp = await searchParams;
  const m = month(sp.m);
  const head = <LedgerHeader eyebrow="Owner billing check" title="Every owner cost billed once, at the right amount."
    sub="Checked every night and whenever you open this page: costs nobody billed, costs billed twice, wrong markups, and charges that shouldn't be on an owner's statement. Nothing changes until you press a button." />;
  const d = await ownerCheckPage(m.from, m.to);
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const back = `/owner-check?m=${m.key}`;
  const groups = (["MISSING", "WRONG_AMOUNT", "SHOULD_NOT_BILL"] as const).map((k) => ({ k, items: d.open.filter((f) => f.kind === k) }));
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="sel-row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
      <nav className="tabs" aria-label="Month">
        <Link className="tab" href={`/owner-check?m=${shiftMonth(m.key, -1)}`}>‹ {month(shiftMonth(m.key, -1)).short}</Link>
        <span className="tab on">{m.label}</span>
        <Link className="tab" href={`/owner-check?m=${shiftMonth(m.key, 1)}`}>{month(shiftMonth(m.key, 1)).short} ›</Link>
      </nav>
    </div>
    <div className="stats" style={{ gridTemplateColumns: "repeat(4, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Owner-billable spending</div><div className="stat-value">{usd(d.totals.billable)}</div><div className="stat-note">Purchases marked "bill the owner"</div></div>
      <div className="stat"><div className="stat-label">Billed to owners</div><div className="stat-value">{usd(d.totals.billedTotal)}</div><div className="stat-note">{usd(d.totals.earned)} markup and labor</div></div>
      <div className="stat"><div className="stat-label">Needs a look</div><div className={`stat-value${d.open.length ? " bad" : " ok"}`}>{d.open.length}</div><div className="stat-note">{d.open.length ? `${usd(d.totals.atRisk)} involved` : "All clear"}</div></div>
      <div className="stat"><div className="stat-label">Marked OK</div><div className="stat-value">{d.okayed.length}</div><div className="stat-note">Checked by a person</div></div>
    </div>
    {!d.open.length ? <Panel title="All clear"><p style={{ margin: 0 }}>Nothing to fix for {m.label}. Every owner-billable cost reached its owner once, at the right amount.</p></Panel> : null}
    {groups.filter((g) => g.items.length).map((g) => (
      <Panel key={g.k} title={KIND[g.k]!.label} right={`${g.items.length}`} className="mb">
        {g.items.map((f) => (
          <div key={f.key} className="kv" style={{ alignItems: "flex-start" }}>
            <div style={{ minWidth: 0 }}><div><b>{f.title}</b></div><div className="soft" style={{ fontSize: 13 }}>{f.why}</div></div>
            <div className="sel-row" style={{ gap: 6, flexShrink: 0 }}>
              {f.action === "BILL" ? <form action={billSplitAction}><input type="hidden" name="expense" value={f.ref.expenseId} /><input type="hidden" name="line" value={f.ref.line} /><input type="hidden" name="back" value={back} /><button className="btn-dark" type="submit">Bill it</button></form> : null}
              {f.action === "VOID_CHARGE" ? <form action={voidChargeAction}><input type="hidden" name="charge" value={f.ref.chargeId} /><input type="hidden" name="reason" value="Owner billing check" /><input type="hidden" name="back" value={back} /><button className="btn-dark" type="submit">Void the charge</button></form> : null}
              <Link className="btn-line" href={f.link}>Open</Link>
              <form action={dismissFindingAction}><input type="hidden" name="key" value={f.key} /><input type="hidden" name="back" value={back} /><button className="btn-line" type="submit">Mark OK</button></form>
            </div>
          </div>))}
      </Panel>))}
    {d.okayed.length ? (
      <details style={{ marginTop: 18 }}><summary className="soft" style={{ cursor: "pointer" }}>{d.okayed.length} marked OK</summary>
        <Panel title="Marked OK">{d.okayed.map((f) => (
          <div key={f.key} className="kv"><div><div>{f.title}</div><div className="soft" style={{ fontSize: 12.5 }}>OK&apos;d by {f.dismissedBy}{f.note ? `: ${f.note}` : ""}</div></div>
            <form action={undismissFindingAction}><input type="hidden" name="key" value={f.key} /><input type="hidden" name="back" value={back} /><button className="btn-line" type="submit">Undo</button></form></div>))}</Panel></details>) : null}
  </>);
}
