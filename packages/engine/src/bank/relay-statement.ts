/**
 * Relay bank statement (PDF, read as text with `pdftotext -layout`) → transactions.
 *
 * Pure. A statement is only accepted when it proves itself:
 *  - opening balance + every transaction = closing balance,
 *  - deposits and withdrawals add up to the summary totals,
 *  - each row's running balance follows from the one before it.
 * Anything else throws; nothing is guessed.
 */
import { parseDecimalToMinor } from "../money/money.js";

export interface StatementTxn {
  lineNo: number;          // order on the statement, oldest = 1
  postedOn: string;        // ISO date
  description: string;
  status: string;
  amountMinor: bigint;     // deposit +, withdrawal −
  balanceAfterMinor: bigint;
}

export interface RelayStatement {
  accountLast4: string;
  periodStart: string;
  periodEnd: string;
  openingMinor: bigint;
  closingMinor: bigint;
  depositsMinor: bigint;
  withdrawalsMinor: bigint; // negative
  txns: StatementTxn[];
}

const MONTHS: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
const isoDate = (mon: string, day: string, year: string) => {
  const m = MONTHS[mon]; if (!m) throw new Error(`Unknown month ${mon}`);
  return `${year}-${m}-${day.padStart(2, "0")}`;
};
const money = (sign: string, digits: string) => {
  const v = parseDecimalToMinor(digits.replace(/,/g, ""), "USD").amountMinor;
  return sign === "-" ? -v : v;
};

const ROW = /^\s+(\S.*?)\s{2,}([A-Z][a-z]{2}) (\d{1,2}), (\d{4})\s+(\w+)\s+([+-])\$([\d,]+\.\d\d)\s+(-?)\$([\d,]+\.\d\d)\s*$/;

export function parseRelayStatement(text: string): RelayStatement {
  const last4 = /Account Number:\s*X+-(\d{4})/.exec(text)?.[1];
  const period = /\|\s*([A-Z][a-z]{2}) (\d{1,2})(?:, (\d{4}))? - ([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/.exec(text);
  const summary = /Opening Balance\s+Closing Balance\s+Deposits\s+Withdrawals\s*\n\s*(-?)\$([\d,]+\.\d\d)\s+(-?)\$([\d,]+\.\d\d)\s+([+-])\$([\d,]+\.\d\d)\s+([+-])\$([\d,]+\.\d\d)/.exec(text);
  if (!last4 || !period || !summary) throw new Error("Not a Relay statement (account number, period or summary not found)");

  const rows: Omit<StatementTxn, "lineNo">[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = ROW.exec(line);
    if (!m) continue;
    rows.push({
      description: m[1]!.trim(), postedOn: isoDate(m[2]!, m[3]!, m[4]!), status: m[5]!,
      amountMinor: money(m[6]!, m[7]!), balanceAfterMinor: money(m[8]! || "+", m[9]!),
    });
  }
  // Relay lists newest first; number oldest = 1.
  const txns = rows.reverse().map((r, i) => ({ ...r, lineNo: i + 1 }));

  const st: RelayStatement = {
    accountLast4: last4,
    periodStart: isoDate(period[1]!, period[2]!, period[3] ?? period[6]!),
    periodEnd: isoDate(period[4]!, period[5]!, period[6]!),
    openingMinor: money(summary[1] || "+", summary[2]!), closingMinor: money(summary[3] || "+", summary[4]!),
    depositsMinor: money(summary[5]!, summary[6]!), withdrawalsMinor: money(summary[7]!, summary[8]!),
    txns,
  };

  const dep = txns.filter((t) => t.amountMinor > 0n).reduce((s, t) => s + t.amountMinor, 0n);
  const wd = txns.filter((t) => t.amountMinor < 0n).reduce((s, t) => s + t.amountMinor, 0n);
  if (dep !== st.depositsMinor || wd !== st.withdrawalsMinor) {
    throw new Error(`Statement rows don't add up to its summary (deposits ${dep} vs ${st.depositsMinor}, withdrawals ${wd} vs ${st.withdrawalsMinor}); some rows may not have been read`);
  }
  if (st.openingMinor + dep + wd !== st.closingMinor) throw new Error("Opening balance plus activity doesn't equal the closing balance");
  let bal = st.openingMinor;
  for (const t of txns) {
    bal += t.amountMinor;
    if (bal !== t.balanceAfterMinor) throw new Error(`Running balance breaks at line ${t.lineNo} (${t.postedOn} ${t.description})`);
  }
  return st;
}
