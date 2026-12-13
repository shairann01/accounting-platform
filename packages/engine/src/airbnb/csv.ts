/**
 * Airbnb "Transaction history" CSV export → payouts with their items.
 *
 * Pure functions, no database. The export lists each Payout row followed by the items it paid
 * (reservations, pass-through taxes, resolution payouts and adjustments). A payout ties when
 *   sum(item amounts) − fast pay fee = paid out.
 * Payouts that do not tie are reported, never plugged.
 *
 * Personal data: the Guest and Contact columns (and guest counts) are dropped while reading and
 * never leave this module. The payout row's "Details" names the account holder; only the last four
 * digits and the kind of account are kept.
 */
import { parseDecimalToMinor } from "../money/money.js";
import { sha256 } from "../db/ids.js";

export const DROPPED_COLUMNS = ["Guest", "Contact", "Adults", "Children", "Infants"] as const;

export interface AirbnbItem {
  lineNo: number;
  kind: string;
  date: string;               // ISO
  confirmationCode: string | null;
  listingTitle: string | null;
  stayStart: string | null;
  stayEnd: string | null;
  nights: number | null;
  amountMinor: bigint;
  grossMinor: bigint | null;
  serviceFeeMinor: bigint | null;
  cleaningFeeMinor: bigint | null;
  managementFeeMinor: bigint | null;
  petFeeMinor: bigint | null;
  channelRemittedTaxMinor: bigint | null;
  note: string | null;
}

export interface AirbnbPayout {
  payoutKey: string;
  referenceCode: string | null;
  payoutDate: string;
  arrivingDate: string | null;
  currency: string;
  paidOutMinor: bigint;
  fastPayFeeMinor: bigint;
  itemsTotalMinor: bigint;
  ties: boolean;
  destination: { instrument: "CHECKING" | "DEBIT_CARD" | "OTHER"; last4: string | null };
  items: AirbnbItem[];
}

export interface ParsedExport {
  payouts: AirbnbPayout[];
  /** Items that appear before any payout row (not paid yet, or a cut-off export). */
  unpaidItems: AirbnbItem[];
  rowCount: number;
  firstDate: string | null;
  lastDate: string | null;
}

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF, optional BOM. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** MM/DD/YYYY → YYYY-MM-DD; empty → null. */
export function usDate(s: string | undefined): string | null {
  const t = (s ?? "").trim();
  if (!t) return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t);
  if (!m) throw new Error(`Not an MM/DD/YYYY date: ${JSON.stringify(t)}`);
  return `${m[3]}-${m[1]}-${m[2]}`;
}

/** "1,084.07" → "1084.07". Only well-formed thousands groups are accepted; anything else is left for the parser to reject. */
export function plainNumber(s: string): string {
  return /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s) ? s.replace(/,/g, "") : s;
}

const REQUIRED = ["Date", "Type", "Confirmation code", "Listing", "Details", "Reference code", "Currency", "Amount", "Paid out", "Fast pay fee"];

/** Reads the account kind and last four digits from a payout row's "Details", dropping the holder's name. */
export function destinationOf(details: string): AirbnbPayout["destination"] {
  const last4 = /(?:Checking|Savings|debit|account)\D{0,3}(\d{4})/i.exec(details)?.[1] ?? /\b(\d{4})\b/.exec(details)?.[1] ?? null;
  const instrument = /debit/i.test(details) ? "DEBIT_CARD" : /checking|savings/i.test(details) ? "CHECKING" : "OTHER";
  return { instrument, last4 };
}

export function parseAirbnbExport(text: string): ParsedExport {
  const [header, ...body] = parseCsv(text);
  if (!header) throw new Error("Empty file");
  const col = new Map(header.map((h, i) => [h.trim(), i]));
  const missing = REQUIRED.filter((h) => !col.has(h));
  if (missing.length) throw new Error(`Not an Airbnb transaction export (missing columns: ${missing.join(", ")})`);
  const get = (r: string[], h: string) => {
    if ((DROPPED_COLUMNS as readonly string[]).includes(h)) throw new Error(`refusing to read personal column ${h}`);
    const i = col.get(h);
    return i === undefined ? "" : (r[i] ?? "").trim();
  };

  const payouts: AirbnbPayout[] = [];
  const unpaidItems: AirbnbItem[] = [];
  let current: AirbnbPayout | null = null;
  let firstDate: string | null = null;
  let lastDate: string | null = null;
  let lineNo = 0;

  for (const r of body) {
    const currency = get(r, "Currency") || "USD";
    const amt = (h: string) => { const v = get(r, h); return v ? parseDecimalToMinor(plainNumber(v), currency).amountMinor : null; };
    const date = usDate(get(r, "Date"))!;
    if (!firstDate || date < firstDate) firstDate = date;
    if (!lastDate || date > lastDate) lastDate = date;
    const type = get(r, "Type");

    if (type === "Payout") {
      current = {
        payoutKey: "", referenceCode: get(r, "Reference code") || null,
        payoutDate: date, arrivingDate: usDate(get(r, "Arriving by date")), currency,
        paidOutMinor: amt("Paid out") ?? 0n, fastPayFeeMinor: amt("Fast pay fee") ?? 0n, itemsTotalMinor: 0n, ties: false,
        destination: destinationOf(get(r, "Details")), items: [],
      };
      payouts.push(current);
      lineNo = 0;
      continue;
    }

    const isReservationLike = ["Reservation", "Beyond Reservation", "Pass Through Tot"].includes(type);
    const item: AirbnbItem = {
      lineNo: ++lineNo, kind: type, date,
      confirmationCode: get(r, "Confirmation code") || null,
      listingTitle: get(r, "Listing") || null,
      stayStart: usDate(get(r, "Start date")), stayEnd: usDate(get(r, "End date")),
      nights: get(r, "Nights") ? Number(get(r, "Nights")) : null,
      amountMinor: amt("Amount") ?? 0n,
      grossMinor: amt("Gross earnings"), serviceFeeMinor: amt("Service fee"), cleaningFeeMinor: amt("Cleaning fee"),
      managementFeeMinor: amt("Management fee"), petFeeMinor: amt("Pet fee"), channelRemittedTaxMinor: amt("Airbnb remitted tax"),
      // Reservation rows' Details only repeat dates and the code; other rows carry resolution ids and reasons.
      note: isReservationLike ? null : get(r, "Details") || null,
    };
    if (current) current.items.push(item); else unpaidItems.push(item);
  }

  const seen = new Set<string>();
  for (const p of payouts) {
    p.itemsTotalMinor = p.items.reduce((s, i) => s + i.amountMinor, 0n);
    p.ties = p.itemsTotalMinor - p.fastPayFeeMinor === p.paidOutMinor;
    // Debit-card payouts carry no reference code; identify them by content so a re-import finds the same payout.
    p.payoutKey = p.referenceCode ?? "h:" + sha256({
      d: p.payoutDate, a: p.paidOutMinor, f: p.fastPayFeeMinor, to: p.destination,
      items: p.items.map((i) => [i.kind, i.confirmationCode, i.amountMinor, i.date]),
    }).toString("hex").slice(0, 32);
    // Two identical payouts in one file (same day, amount, items) stay distinct.
    for (let n = 2; seen.has(p.payoutKey); n++) p.payoutKey = p.payoutKey.replace(/#\d+$/, "") + "#" + n;
    seen.add(p.payoutKey);
  }
  return { payouts, unpaidItems, rowCount: body.length, firstDate, lastDate };
}
