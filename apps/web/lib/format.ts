import { formatMinor } from "@lumina/engine/money/money";
export const usd = (minor: bigint | string | number | null | undefined) =>
  minor === null || minor === undefined ? "–" : `$${formatMinor(BigInt(minor), "USD")}`;
export const sevClass = (s: string) => (s === "HIGH" || s === "CRITICAL" ? "bad" : s === "MEDIUM" ? "warn" : "");
