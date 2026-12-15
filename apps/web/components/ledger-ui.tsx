import type { CSSProperties, ReactNode } from "react";

/** CSS background for a home photo, layered over a warm gradient so a missing or blocked photo still looks finished. */
export function photoBg(url: string | null | undefined, fallback = "linear-gradient(135deg,#C8B48C,#7D6440)"): CSSProperties {
  return { backgroundImage: url ? `url("${url.replace(/"/g, "")}"), ${fallback}` : fallback, backgroundSize: "cover", backgroundPosition: "center" };
}

export function Thumb({ url, lg }: { url: string | null | undefined; lg?: boolean }) {
  return <span className={`thumb${lg ? " lg" : ""}`} style={photoBg(url)} aria-hidden="true" />;
}

export function Hero({ photo, children, className = "" }: { photo?: string | null; children: ReactNode; className?: string }) {
  return <section className={`hero ${className}`} style={photoBg(photo, "linear-gradient(120deg,#3A2F22 0%,#6B5537 45%,#A8875A 100%)")}>{children}</section>;
}

export function Ring({ pct, label, dark }: { pct: number; label: string; dark?: boolean }) {
  const p = Math.max(0, Math.min(100, pct));
  const r = 42, c = 2 * Math.PI * r;
  return (
    <div className={`ring${dark ? " dark" : ""}`} role="img" aria-label={`${p}% ${label}`}>
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <circle cx="50" cy="50" r={r} fill="none" stroke={dark ? "#EFE8DB" : "rgba(255,255,255,.25)"} strokeWidth="9" />
        <circle cx="50" cy="50" r={r} fill="none" stroke={dark ? "#1C1A17" : "#D9C08C"} strokeWidth="9" strokeDasharray={`${(c * p) / 100} ${c}`} strokeLinecap="butt" />
      </svg>
      <div className="rv"><b>{p}%</b><span>{label}</span></div>
    </div>
  );
}

export function Panel({ title, right, children, className = "", id }: { title: ReactNode; right?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <section className={`panel ${className}`} id={id}>
      <div className="panel-h"><span className="eyebrow">{title}</span>{right ? <span className="r">{right}</span> : null}</div>
      {children}
    </section>
  );
}

export function LedgerHeader({ eyebrow, title, sub, right }: { eyebrow: ReactNode; title: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="lh">
      <div><div className="eyebrow gold">{eyebrow}</div><h1>{title}</h1>{sub ? <p>{sub}</p> : null}</div>
      {right ? <div className="lh-right">{right}</div> : null}
    </div>
  );
}

export function MonthPicker({ path, current, months, extra = {} }: { path: string; current: string; months: Array<{ key: string; label: string }>; extra?: Record<string, string> }) {
  return (
    <form className="sel-row" action={path}>
      {Object.entries(extra).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      <select name="m" defaultValue={current} aria-label="Month">
        {months.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
      </select>
      <button className="btn-light" type="submit">Show</button>
    </form>
  );
}

/** The one-line result of a form action, passed back as ?msg=ok:… or ?msg=err:… */
export function ActionNote({ msg }: { msg?: string | null }) {
  if (!msg) return null;
  const ok = msg.startsWith("ok:");
  return <div className={`notice ${ok ? "ok" : "warn"}`} role="status">{msg.slice(msg.indexOf(":") + 1)}</div>;
}
