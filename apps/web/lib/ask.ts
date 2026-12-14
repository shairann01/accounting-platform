import "server-only";
import { month, shiftMonth, todayKey } from "./ledger";

/**
 * Ask Ledger: a small, deterministic question reader. No AI and no guessing: it only answers questions it can map to a
 * home or owner, a period and a measure, and it shows the bookings behind every number. Anything else gets a polite "try".
 */
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MSHORT = MONTHS.map((m) => m.slice(0, 3));

export type Measure = "owner" | "lumina" | "gross" | "nights" | "taxes" | "stays" | "commission";

export interface Question { measure: Measure; from: string; to: string; periodLabel: string; homeId?: string; homeName?: string; ownerId?: string; ownerName?: string }

function period(q: string): { from: string; to: string; label: string } {
  const cur = todayKey().slice(0, 7);
  const yearM = q.match(/\b(20\d\d)\b/);
  const year = yearM ? Number(yearM[1]) : Number(cur.slice(0, 4));
  const quarter = q.match(/\bq([1-4])\b/);
  if (quarter) {
    const qn = Number(quarter[1]); const a = `${year}-${String(qn * 3 - 2).padStart(2, "0")}`;
    return { from: month(a).from, to: month(shiftMonth(a, 2)).to, label: `Q${qn} ${year}` };
  }
  if (/last month/.test(q)) { const m = month(shiftMonth(cur, -1)); return { from: m.from, to: m.to, label: m.label }; }
  if (/this year|year to date|ytd/.test(q) || (yearM && !MONTHS.some((m, i) => q.includes(m) || new RegExp(`\\b${MSHORT[i]}\\b`).test(q)))) {
    return { from: `${year}-01-01`, to: `${year + 1}-01-01`, label: String(year) };
  }
  for (let i = 0; i < 12; i++) {
    if (q.includes(MONTHS[i]!) || new RegExp(`\\b${MSHORT[i]}\\b`).test(q)) {
      const k = `${year}-${String(i + 1).padStart(2, "0")}`; const m = month(k); return { from: m.from, to: m.to, label: m.label };
    }
  }
  const m = month(cur); return { from: m.from, to: m.to, label: m.label };
}

function measure(q: string): Measure {
  if (/night|occupan/.test(q)) return "nights";
  if (/tax/.test(q)) return "taxes";
  if (/commission/.test(q)) return "commission";
  if (/lumina|we (make|earn)|our (cut|share)|manager/.test(q)) return "lumina";
  if (/how many (stays|bookings|reservations)|number of (stays|bookings)/.test(q)) return "stays";
  if (/gross|revenue|booked|bookings|total/.test(q)) return "gross";
  return "owner";
}

const tokens = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !["home", "house", "beach", "lake", "street", "calle", "avenue"].includes(w));

export function readQuestion(raw: string, homes: Array<{ id: string; display_name: string }>, owners: Array<{ id: string; display_name: string }>): Question | null {
  const q = raw.toLowerCase();
  const p = period(q);
  const find = (xs: Array<{ id: string; display_name: string }>) => {
    let best: { id: string; display_name: string; score: number } | null = null;
    for (const x of xs) {
      const name = x.display_name.toLowerCase().replace(/\s+/g, " ").trim();
      const score = q.includes(name) ? 100 : tokens(x.display_name).filter((t) => q.includes(t)).length;
      if (score > 0 && (!best || score > best.score)) best = { ...x, score };
    }
    return best;
  };
  const home = find(homes), owner = find(owners);
  const m = measure(q);
  if (!home && !owner && !/lumina|everything|all homes|portfolio|total|we /.test(q)) return null;
  const useOwner = owner && (!home || owner.score > home.score);
  return {
    measure: m, from: p.from, to: p.to, periodLabel: p.label,
    ...(useOwner ? { ownerId: owner!.id, ownerName: owner!.display_name.replace(/\s+/g, " ") } : home ? { homeId: home.id, homeName: home.display_name } : {}),
  };
}
