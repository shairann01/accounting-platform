import { inTenant, maybeTenantId } from "@/lib/db";
import { expenseForReceiptToken } from "@lumina/engine/expenses/expenses";
import { homesForPickers } from "@/lib/spend";
import { usd, shortDay } from "@/lib/format";
import { ReceiptInput } from "@/components/receipt-input";

export const metadata = { title: "Add a receipt · Lumina", referrer: "no-referrer", robots: "noindex" };
export const dynamic = "force-dynamic";

/** The phone page behind a receipt link: no sign-in, works once. */
export default async function ReceiptLinkPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { token } = await params;
  const sp = await searchParams;
  const ok = await maybeTenantId();
  const d = ok && !sp.done ? await inTenant(async (tx, t) => { const e = await expenseForReceiptToken(tx, t, token); return e ? { e, homes: (await homesForPickers(tx, t)) } : null; }) : null;
  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand"><span className="login-logo" aria-hidden>L</span><div><div className="login-title">Lumina Ledger</div><div className="login-tag">Receipt upload</div></div></div>
        {sp.done ? (<><h1 className="login-h1">Thanks, it&apos;s in</h1><p>The receipt was added. You can close this page.</p></>)
          : !d ? (<><h1 className="login-h1">This link doesn&apos;t work anymore</h1><p>Receipt links work once and last 14 days. Ask for a new one if you still need to send the receipt.</p></>)
          : (<>
            <h1 className="login-h1">Add the receipt</h1>
            <p style={{ marginTop: -6, color: "var(--muted)", fontSize: 14 }}><b style={{ color: "var(--ink)" }}>{d.e.merchant}</b> · {usd(d.e.amount_minor)} · {shortDay(d.e.spent_on)}</p>
            {sp.error ? <div className="login-alert" role="alert">{String(sp.error).slice(0, 200)}</div> : null}
            <form action="/api/r" method="post" encType="multipart/form-data" className="login-form">
              <input type="hidden" name="t" value={token} />
              <label><span>Photo of the receipt</span><ReceiptInput required={!d.e.has_receipt} /></label>
              <label><span>Which home was it for?</span>
                <select name="home" defaultValue={d.e.property_id ?? ""} style={{ width: "100%", minHeight: 44 }}><option value="">Not for a home / not sure</option>{d.homes.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>
              <label><span>What was it for? (optional)</span><input name="note" maxLength={200} placeholder="e.g. new disposal for unit 2" /></label>
              <label><span>Your name</span><input name="name" maxLength={60} required autoComplete="name" /></label>
              <button type="submit" className="login-btn">Send</button>
            </form>
          </>)}
      </div>
    </div>
  );
}
