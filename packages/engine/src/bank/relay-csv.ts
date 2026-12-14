/**
 * Relay "custom report" CSV (Settings → Account Statements → Generate a Custom Report → CSV) → the same shape as a
 * statement, so it goes through the same import and checks.
 *
 * Pure. Columns are found by their header names, so small differences between exports don't matter:
 *   date (Date / Transaction Date / Posted Date), who (Payee / Name / Counterparty / Description),
 *   amount (Amount, or Debit + Credit), optional Balance, optional Status, optional Account number.
 * A file is only accepted when it proves itself: with a Balance column every row's balance must follow from the
 * row before it; without one, the opening balance has to be supplied (the trust balance the day before), and the
 * balances are worked out from it. Anything else throws.
 */
import { parseCsv } from "../airbnb/csv.js";
import { parseDecimalToMinor } from "../money/money.js";
import type { RelayStatement, StatementTxn } from "./relay-statement.js";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z#]/g, "");
const find = (h: string[], names: string[]) => h.findIndex((x) => names.includes(norm(x)));

function amount(raw: string): bigint {
  let s = raw.trim();
  if (!s) return 0n;
  const neg = /^\(.*\)$/.test(s) || s.startsWith("-") || /-\$/.test(s);
  s = s.replace(/[()$+\-,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`Can't read the amount "${raw}"`);
  const v = parseDecimalToMinor(s, "USD").amountMinor;
  return neg ? -v : v;
}

function day(raw: string): string {
  const s = raw.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(s);
  if (m) return `${m[3]!.length === 2 ? `20${m[3]}` : m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString().slice(0, 10);
  throw new Error(`Can't read the date "${raw}"`);
}

export interface RelayCsvOptions { accountLast4: string; openingMinor?: bigint | null; from?: string; to?: string }

export function parseRelayCsv(text: string, opts: RelayCsvOptions): RelayStatement {
  const rows = parseCsv(text.replace(/^﻿/, "")).filter((r) => r.some((c) => c.trim()));
  const hi = rows.findIndex((r) => find(r, ["date", "transactiondate", "posteddate", "postingdate"]) >= 0 && (find(r, ["amount"]) >= 0 || find(r, ["debit"]) >= 0));
  if (hi < 0) throw new Error("This doesn't look like a Relay transactions CSV: no Date and Amount columns");
  const h = rows[hi]!;
  const c = {
    date: find(h, ["date", "transactiondate", "posteddate", "postingdate"]),
    who: find(h, ["payee", "name", "counterparty", "merchant", "description"]),
    desc: find(h, ["description", "memo", "reference"]),
    amount: find(h, ["amount"]), debit: find(h, ["debit", "withdrawal", "withdrawals"]), credit: find(h, ["credit", "deposit", "deposits"]),
    balance: find(h, ["balance", "runningbalance", "availablebalance"]), status: find(h, ["status"]),
    account: find(h, ["account", "account#", "accountnumber", "accountname"]),
  };
  if (c.who < 0) throw new Error("No Payee, Name or Description column in this CSV");
  const body = rows.slice(hi + 1);
  const accounts = new Set(body.map((r) => (c.account >= 0 ? /(\d{4})\D*$/.exec(r[c.account] ?? "")?.[1] : undefined)).filter(Boolean));
  if (accounts.size > 1) throw new Error(`This CSV has more than one account in it (${[...accounts].join(", ")}). Export the trust account on its own.`);
  if (accounts.size === 1 && !accounts.has(opts.accountLast4)) throw new Error(`This CSV is for the account ending ${[...accounts][0]}, not the trust account (${opts.accountLast4})`);

  let txns = body.map((r, i) => {
    const amt = c.amount >= 0 ? amount(r[c.amount] ?? "") : amount(r[c.credit] ?? "") - (amount(r[c.debit] ?? "") < 0n ? -amount(r[c.debit] ?? "") : amount(r[c.debit] ?? ""));
    const status = c.status >= 0 ? (r[c.status] ?? "").trim() : "Settled";
    const who = (r[c.who] ?? "").trim();
    const desc = c.desc >= 0 && c.desc !== c.who ? (r[c.desc] ?? "").trim() : "";
    return { i, postedOn: day(r[c.date] ?? ""), description: who || desc, status, amountMinor: amt,
      balance: c.balance >= 0 && (r[c.balance] ?? "").trim() ? amount(r[c.balance]!) : null };
  }).filter((t) => t.amountMinor !== 0n && !/pending|declined|failed|cancel/i.test(t.status));

  // Oldest first. Relay lists newest first; keep the file's order within a day, reversed if the file is newest-first.
  const newestFirst = txns.length > 1 && txns[0]!.postedOn > txns[txns.length - 1]!.postedOn;
  if (newestFirst) txns = txns.reverse();
  txns.sort((a, b) => (a.postedOn < b.postedOn ? -1 : a.postedOn > b.postedOn ? 1 : 0));
  if (!txns.length) throw new Error("No settled transactions in this CSV");

  const periodStart = opts.from ?? txns[0]!.postedOn;
  const periodEnd = opts.to ?? txns[txns.length - 1]!.postedOn;
  let opening: bigint;
  if (txns[0]!.balance != null) opening = txns[0]!.balance! - txns[0]!.amountMinor;
  else if (opts.openingMinor != null) opening = opts.openingMinor;
  else throw new Error("This CSV has no Balance column, and the trust balance before it isn't known yet. Enter the starting balance first.");

  let run = opening;
  const out: StatementTxn[] = txns.map((t, n) => {
    run += t.amountMinor;
    if (t.balance != null && t.balance !== run) throw new Error(`Row ${n + 1} (${t.postedOn}, ${t.description}) shows a balance that doesn't follow from the row before it`);
    return { lineNo: n + 1, postedOn: t.postedOn, description: t.description, status: t.status, amountMinor: t.amountMinor, balanceAfterMinor: run };
  });
  const deposits = out.filter((t) => t.amountMinor > 0n).reduce((s, t) => s + t.amountMinor, 0n);
  const withdrawals = out.filter((t) => t.amountMinor < 0n).reduce((s, t) => s + t.amountMinor, 0n);
  return { accountLast4: opts.accountLast4, periodStart, periodEnd, openingMinor: opening, closingMinor: run, depositsMinor: deposits, withdrawalsMinor: withdrawals, txns: out };
}
