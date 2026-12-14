"use client";
import { useActionState, useState } from "react";
import { makeLinkAction, type LinkState } from "./actions";

export function LinkMaker({ userId, label }: { userId: string; label: string }) {
  const [state, action, pending] = useActionState<LinkState, FormData>(makeLinkAction, {});
  const [copied, setCopied] = useState(false);
  if (state.link) {
    const first = state.name?.split(" ")[0] ?? "them";
    return (
      <div className="setup-link">
        <div className="sel-row">
          <input readOnly value={state.link} onFocus={(e) => e.currentTarget.select()} aria-label="Setup link" style={{ flex: 1, minWidth: 260, fontSize: 13 }} />
          <button type="button" className="btn-line" onClick={async () => { await navigator.clipboard.writeText(state.link!); setCopied(true); }}>{copied ? "Copied" : "Copy"}</button>
        </div>
        <div className="soft" style={{ fontSize: 12.5, marginTop: 6 }}>Send this to {first} by text or email. It works once, for 7 days. {first} chooses their own password; you never see it.</div>
      </div>
    );
  }
  return (
    <form action={action}>
      <input type="hidden" name="user" value={userId} />
      <button className="btn-line" type="submit" disabled={pending}>{pending ? "Making…" : label}</button>
      {state.err ? <div className="soft" style={{ color: "var(--bad)", fontSize: 12.5, marginTop: 4 }}>{state.err}</div> : null}
    </form>
  );
}
