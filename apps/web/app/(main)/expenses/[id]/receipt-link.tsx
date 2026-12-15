"use client";
import { useActionState, useState } from "react";
import { receiptLinkAction, type LinkState } from "@/lib/spend-actions";

/** Makes a phone link for the person who made the purchase: they add the receipt and the home without signing in. */
export function ReceiptLink({ expenseId }: { expenseId: string }) {
  const [state, action, pending] = useActionState<LinkState, FormData>(receiptLinkAction, {});
  const [copied, setCopied] = useState(false);
  if (state.link) return (
    <div>
      <div className="sel-row"><input readOnly value={state.link} onFocus={(e) => e.currentTarget.select()} aria-label="Receipt link" style={{ flex: 1, minWidth: 220, fontSize: 13 }} />
        <button type="button" className="btn-line" onClick={async () => { await navigator.clipboard.writeText(state.link!); setCopied(true); }}>{copied ? "Copied" : "Copy"}</button></div>
      <div className="soft" style={{ fontSize: 12.5, marginTop: 6 }}>Text this to whoever made the purchase. They open it on their phone, snap the receipt and pick the home. It works once, for 14 days.</div>
    </div>
  );
  return (
    <form action={action}><input type="hidden" name="expense" value={expenseId} />
      <button className="btn-line" type="submit" disabled={pending}>{pending ? "Making…" : "Get a phone link for the receipt"}</button>
      {state.err ? <div className="soft" style={{ color: "var(--bad)", fontSize: 12.5 }}>{state.err}</div> : null}
    </form>
  );
}
