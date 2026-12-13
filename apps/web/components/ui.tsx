import type { ReactNode } from "react";
import { Icon } from "./icons";

export function PageHeader({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="ph">
      <div><h1>{title}</h1>{sub ? <p>{sub}</p> : null}</div>
      {actions ? <div className="ph-actions">{actions}</div> : null}
    </div>
  );
}

export function Stat({ label, value, note, tone }: { label: string; value: ReactNode; note?: ReactNode; tone?: "bad" | "ok" }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className={`stat-value ${tone ?? ""}`}>{value}</div>
      {note ? <div className="stat-note">{note}</div> : null}
    </div>
  );
}

export function Empty({ title, children, icon }: { title: string; children?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="empty">
      {icon ?? <Icon.empty />}
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
    </div>
  );
}

/** Shown wherever data comes from Guesty but the first sync hasn't finished yet. */
export function WaitingForGuesty() {
  return (
    <Empty title="Your homes haven't loaded yet" icon={<Icon.clock />}>
      The app fills itself from Guesty once a day, at 5 AM Pacific. As soon as the first load finishes, your homes, owners and
      reservations show up here. Nothing for you to do.
    </Empty>
  );
}

export const MODEL_SHORT: Record<string, { label: string; cls: string }> = {
  CUSTODIAL: { label: "Managed · trust", cls: "trust" },
  NON_CUSTODIAL_SPLIT: { label: "Co-hosted", cls: "oper" },
  NON_CUSTODIAL_INVOICE: { label: "Co-hosted · invoiced", cls: "oper" },
  ARBITRAGE: { label: "Lumina's own lease", cls: "own" },
  EXCLUDED: { label: "Not in the books", cls: "ghost" },
};

export function ModelPill({ model, active = true }: { model: string | null; active?: boolean }) {
  if (!model) return active ? <span className="pill warn">Needs setup</span> : <span className="pill ghost">Inactive</span>;
  const m = MODEL_SHORT[model] ?? { label: model, cls: "" };
  return <span className={`pill ${m.cls}`}>{m.label}</span>;
}

export function initials(name: string): string {
  const w = name.replace(/[^A-Za-z0-9 ]/g, " ").trim().split(/\s+/).filter(Boolean);
  return ((w[0]?.[0] ?? "?") + (w[1]?.[0] ?? "")).toUpperCase();
}

export const BADGE_COLORS: Record<string, [string, string]> = {
  trust: ["#E0F2F1", "#0B5D5A"], oper: ["#E8EAFB", "#2E3A9E"], own: ["#F1EAFB", "#6B3FA0"], ghost: ["#EEF0F3", "#5B5F68"], warn: ["#FFF4E0", "#8A5A00"],
};
