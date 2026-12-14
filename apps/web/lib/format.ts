import { formatMinor } from "@lumina/engine/money/money";
export const usd = (minor: bigint | string | number | null | undefined) =>
  minor === null || minor === undefined ? "–"
    : BigInt(minor) < 0n ? `-$${formatMinor(-BigInt(minor), "USD")}` : `$${formatMinor(BigInt(minor), "USD")}`;
export const sevClass = (s: string) => (s === "HIGH" || s === "CRITICAL" ? "bad" : s === "MEDIUM" ? "warn" : "");
/** Whole dollars, rounded half away from zero: $31,420. */
export const usd0 = (minor: bigint | string | number | null | undefined) => {
  if (minor === null || minor === undefined) return "–";
  const v = BigInt(minor); const neg = v < 0n; const a = neg ? -v : v;
  const d = (a + 50n) / 100n;
  return `${neg ? "-" : ""}$${d.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
};
/** Compact: $241K, $1.2M. */
export const usdK = (minor: bigint | string | number) => {
  const d = Number(BigInt(minor)) / 100;
  if (Math.abs(d) >= 1e6) return `$${(d / 1e6).toFixed(1)}M`;
  if (Math.abs(d) >= 1e4) return `$${Math.round(d / 1000)}K`;
  return usd0(minor);
};
export const shortDay = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const range = (a: string, b: string) => {
  const x = new Date(`${a}T12:00:00Z`), y = new Date(`${b}T12:00:00Z`);
  const sameMonth = x.getUTCMonth() === y.getUTCMonth();
  return `${shortDay(a)} to ${sameMonth ? y.getUTCDate() : shortDay(b)}`;
};
