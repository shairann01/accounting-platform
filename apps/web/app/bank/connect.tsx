"use client";
import { useState } from "react";
import { createLinkTokenAction, finishLinkAction } from "./actions";

declare global { interface Window { Plaid?: any } }

function loadPlaidScript(): Promise<void> {
  if (window.Plaid) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Couldn't load Plaid"));
    document.body.appendChild(s);
  });
}

export function ConnectBank({ disabled }: { disabled: boolean }) {
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [error, setError] = useState("");
  async function start() {
    setState("busy");
    try {
      await loadPlaidScript();
      const token = await createLinkTokenAction();
      const handler = window.Plaid.create({
        token,
        onSuccess: async (publicToken: string) => { await finishLinkAction(publicToken); setState("done"); },
        onExit: (err: any) => { if (err) { setError(err.display_message || err.error_message || "Plaid closed"); setState("error"); } else setState("idle"); },
      });
      handler.open();
    } catch (e: any) { setError(e.message); setState("error"); }
  }
  return (
    <div>
      <button className="btn" disabled={disabled || state === "busy"} onClick={start}>{state === "busy" ? "Opening Plaid…" : "Connect a bank account"}</button>
      {state === "done" && <span className="pill ok" style={{ marginLeft: 8 }}>Connected</span>}
      {state === "error" && <span className="pill bad" style={{ marginLeft: 8 }}>{error}</span>}
    </div>
  );
}
