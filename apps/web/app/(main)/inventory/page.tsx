import Link from "next/link";
import { inventoryPage } from "@/lib/stock";
import { addItemAction, stockAction, updateItemAction } from "@/lib/stock-actions";
import { usd, shortDay } from "@/lib/format";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

export const dynamic = "force-dynamic";
const KIND: Record<string, string> = { RECEIVE: "Added", USE: "Used", MOVE: "Moved", COUNT: "Count fix" };

export default async function InventoryPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Inventory" title="Supplies on hand, at every home."
    sub="What's in stock where, what was used, and what's running low. Supplies are expensed when you buy them (add the purchase on Expenses); using stock at a home can bill the owner at cost plus your markup." />;
  const d = await inventoryPage();
  if (!d) return (<>{head}<WaitingForGuesty /></>);
  const live = d.items.filter((i: any) => !i.retired_at);
  const low = live.filter((i: any) => i.low);
  const value = live.reduce((a: bigint, i: any) => a + i.value, 0n);
  const placeOpts = (<>
    <optgroup label="Storage">{d.places.filter((p: any) => !p.property_id).map((p: any) => <option key={p.id} value={`place:${p.id}`}>{p.name}</option>)}</optgroup>
    <optgroup label="Homes">{d.homes.map((h) => <option key={h.id} value={`home:${h.id}`}>{h.name}</option>)}</optgroup>
  </>);
  const itemSel = <select name="item" required defaultValue="" aria-label="Item"><option value="" disabled>Item…</option>{live.map((i: any) => <option key={i.id} value={i.id}>{i.name}</option>)}</select>;
  return (<>
    {head}
    <ActionNote msg={sp.msg} />
    <div className="stats" style={{ gridTemplateColumns: "repeat(4, minmax(0,1fr))", marginBottom: 18 }}>
      <div className="stat"><div className="stat-label">Items</div><div className="stat-value">{live.length}</div><div className="stat-note">On the list</div></div>
      <div className="stat"><div className="stat-label">Running low</div><div className={`stat-value${low.length ? " bad" : ""}`}>{low.length}</div><div className="stat-note">{low.length ? low.map((i: any) => i.name).slice(0, 3).join(", ") : "All stocked"}</div></div>
      <div className="stat"><div className="stat-label">Stock value</div><div className="stat-value">{usd(value)}</div><div className="stat-note">At unit cost</div></div>
      <div className="stat"><div className="stat-label">Places</div><div className="stat-value">{d.places.length}</div><div className="stat-note">Homes and storage</div></div>
    </div>
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.6fr) minmax(330px,1fr)", gap: 18, alignItems: "start" }}>
      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Stock">
          {d.items.length ? <table className="lt"><thead><tr><th>Item</th><th>Where</th><th className="num">On hand</th><th className="num">Used, 30 days</th><th className="num">Unit cost</th><th className="num">Reorder at</th></tr></thead>
            <tbody>{d.items.map((i: any) => (
              <tr key={i.id} style={i.retired_at ? { opacity: .5 } : undefined}>
                <td><b>{i.name}</b>{i.low ? <> <span className="pill warn">Low</span></> : null}<div className="soft" style={{ fontSize: 12 }}>per {i.unit}</div></td>
                <td style={{ fontSize: 13 }}>{i.places.length ? i.places.map((p: any) => <div key={p.location_id}>{p.place}: {p.qty}</div>) : <span className="soft">None in stock</span>}</td>
                <td className="num"><b>{i.total}</b></td><td className="num">{i.used30 || <span className="soft">–</span>}</td>
                <td className="num">{BigInt(i.unit_cost_minor) ? usd(i.unit_cost_minor) : <span className="soft">Not set</span>}</td>
                <td className="num"><details><summary className="linkish">{i.reorder_at || "–"}</summary>
                  <form action={updateItemAction} style={{ display: "grid", gap: 6, marginTop: 6, textAlign: "left" }}><input type="hidden" name="item" value={i.id} />
                    <input name="cost" defaultValue={(Number(i.unit_cost_minor) / 100).toFixed(2)} aria-label="Unit cost" style={{ width: 100 }} />
                    <input name="reorder" defaultValue={String(i.reorder_at)} aria-label="Reorder at" style={{ width: 100 }} />
                    <label className="soft" style={{ fontSize: 12 }}><input type="checkbox" name="retired" defaultChecked={!!i.retired_at} /> No longer stocked</label>
                    <button className="btn-line" type="submit">Save</button></form></details></td>
              </tr>))}</tbody></table>
            : <p className="soft" style={{ margin: 0 }}>Nothing on the list yet. Add the supplies you keep (toilet paper, coffee pods, light bulbs, pool chemicals) on the right.</p>}
        </Panel>
        <Panel title="Recent changes">
          {d.moves.length ? <table className="lt"><tbody>{d.moves.map((m: any) => (
            <tr key={m.id}><td className="soft">{shortDay(m.moved_on)}</td><td>{KIND[m.kind]}</td><td>{m.item}</td><td className="num">{m.qty > 0 ? `+${m.qty}` : m.qty}</td><td>{m.place}</td>
              <td className="soft" style={{ fontSize: 12.5 }}>{m.charge_id ? <Link href="/charges">billed to owner</Link> : m.kind === "USE" ? "Lumina covers" : ""}{m.note ? ` · ${m.note}` : ""} · {m.created_by}</td></tr>))}</tbody></table>
            : <p className="soft" style={{ margin: 0 }}>No changes yet.</p>}
        </Panel>
      </div>
      <div style={{ display: "grid", gap: 18 }}>
        <Panel title="Used at a home">
          <form action={stockAction} style={{ display: "grid", gap: 8 }}><input type="hidden" name="kind" value="use" />
            {itemSel}
            <div className="sel-row"><select name="home" required defaultValue="" aria-label="Home"><option value="" disabled>Which home…</option>{d.homes.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}</select>
              <input name="qty" placeholder="How many" inputMode="numeric" required aria-label="Quantity" style={{ width: 100 }} /></div>
            <label className="soft" style={{ fontSize: 13 }}><input type="checkbox" name="bill" /> Bill the owner (cost plus markup)</label>
            <input name="note" placeholder="Note (optional)" aria-label="Note" />
            <div><button className="btn-dark" type="submit">Save</button></div>
          </form>
        </Panel>
        <Panel title="Add stock">
          <form action={stockAction} style={{ display: "grid", gap: 8 }}><input type="hidden" name="kind" value="receive" />
            {itemSel}
            <div className="sel-row"><select name="to" defaultValue="" aria-label="Where"><option value="">New storage spot (type below)…</option>{placeOpts}</select>
              <input name="newplace" placeholder="e.g. Garage" aria-label="New storage spot" style={{ width: 130 }} /></div>
            <div className="sel-row"><input name="qty" placeholder="How many" inputMode="numeric" required aria-label="Quantity" style={{ width: 100 }} /><input name="cost" placeholder="$ each (optional)" inputMode="decimal" aria-label="Unit cost" style={{ width: 140 }} /></div>
            <div><button className="btn-line" type="submit">Add stock</button></div>
          </form>
        </Panel>
        <Panel title="Move or count">
          <form action={stockAction} style={{ display: "grid", gap: 8 }}><input type="hidden" name="kind" value="move" />
            {itemSel}
            <div className="sel-row"><select name="from" required defaultValue="" aria-label="From"><option value="" disabled>From…</option>{placeOpts}</select>
              <select name="to" required defaultValue="" aria-label="To"><option value="" disabled>To…</option>{placeOpts}</select></div>
            <div className="sel-row"><input name="qty" placeholder="How many" inputMode="numeric" required aria-label="Quantity" style={{ width: 100 }} /><button className="btn-line" type="submit">Move</button></div>
          </form>
          <form action={stockAction} style={{ display: "grid", gap: 8, marginTop: 14 }}><input type="hidden" name="kind" value="count" />
            <div className="soft" style={{ fontSize: 12.5 }}>Counted it? Enter what&apos;s really there:</div>
            {itemSel}
            <div className="sel-row"><select name="at" required defaultValue="" aria-label="Where"><option value="" disabled>Where…</option>{placeOpts}</select>
              <input name="qty" placeholder="Count" inputMode="numeric" required aria-label="Count" style={{ width: 90 }} /><button className="btn-line" type="submit">Save count</button></div>
          </form>
        </Panel>
        <Panel title="New item">
          <form action={addItemAction} style={{ display: "grid", gap: 8 }}>
            <input name="name" placeholder="e.g. Coffee pods (box of 24)" required aria-label="Item name" />
            <div className="sel-row"><input name="unit" placeholder="Unit (box, each)" aria-label="Unit" style={{ width: 120 }} /><input name="cost" placeholder="$ each" inputMode="decimal" aria-label="Unit cost" style={{ width: 100 }} />
              <input name="reorder" placeholder="Reorder at" inputMode="numeric" aria-label="Reorder at" style={{ width: 100 }} /></div>
            <div><button className="btn-line" type="submit">Add item</button></div>
          </form>
        </Panel>
      </div>
    </div>
  </>);
}
