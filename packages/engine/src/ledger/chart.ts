/**
 * Starter chart of accounts, from docs/ACCOUNTING_EVENT_MATRIX.md §1.
 * System-role accounts are created by the platform and map to exactly one account per book.
 */
export type BookKind = "TRUST" | "OPERATING";
export type AccountType = "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE";
export type Dim = "party" | "property" | "reservation" | "ownership";

export interface AccountDef {
  code: string;
  name: string;
  type: AccountType;
  systemRole?: string;
  requiresDims?: Dim[];
}

export const TRUST_ACCOUNTS: AccountDef[] = [
  { code: "T1010", name: "Trust Cash – Operating Trust Account", type: "ASSET", systemRole: "trust_cash" },
  { code: "T1020", name: "Trust Cash – Security Deposit Account", type: "ASSET", systemRole: "trust_cash_deposits" },
  { code: "T1090", name: "Trust Transfers in Transit", type: "ASSET", systemRole: "transfer_in_transit" },
  { code: "T1110", name: "Processor Clearing – Stripe (trust)", type: "ASSET", systemRole: "processor_clearing" },
  { code: "T2010", name: "Guest Security Deposits Held", type: "LIABILITY", systemRole: "guest_deposits" },
  { code: "T2050", name: "Reservation Funds Held (unearned)", type: "LIABILITY", systemRole: "reservation_funds", requiresDims: ["reservation"] },
  { code: "T2100", name: "Owner Funds Payable", type: "LIABILITY", systemRole: "owner_funds", requiresDims: ["party", "property"] },
  { code: "T2110", name: "Owner Reserves Held", type: "LIABILITY", systemRole: "owner_reserves", requiresDims: ["party"] },
  { code: "T2150", name: "Owner Payouts Approved, Not Sent", type: "LIABILITY", systemRole: "owner_payouts_pending", requiresDims: ["party"] },
  { code: "T2200", name: "Occupancy / Lodging Taxes Payable", type: "LIABILITY", systemRole: "taxes_payable" },
  { code: "T2300", name: "Due to Operating", type: "LIABILITY", systemRole: "due_to_operating" },
  { code: "T2400", name: "Vendor Payables (owner expenses)", type: "LIABILITY", systemRole: "trust_ap" },
  { code: "T2500", name: "Guest Refunds Payable", type: "LIABILITY", systemRole: "refunds_payable" },
  { code: "T2900", name: "Trust Suspense – Unidentified Receipts", type: "LIABILITY", systemRole: "suspense" },
];

export const OPERATING_ACCOUNTS: AccountDef[] = [
  { code: "O1000", name: "Operating Cash", type: "ASSET", systemRole: "operating_cash" },
  { code: "O1090", name: "Operating Transfers in Transit", type: "ASSET" },
  { code: "O1110", name: "Processor Clearing – Stripe (operating)", type: "ASSET" },
  { code: "O1200", name: "Accounts Receivable – Owners (fees invoiced)", type: "ASSET", requiresDims: ["party"] },
  { code: "O1250", name: "Accrued Revenue Receivable (earned, not funded)", type: "ASSET" },
  { code: "O1300", name: "Due from Trust", type: "ASSET", systemRole: "due_from_trust" },
  { code: "O1350", name: "Disputed Guest Payments Receivable", type: "ASSET" },
  { code: "O1400", name: "Unallocated Card Spend (clearing)", type: "ASSET" },
  { code: "O1500", name: "Advances to Owners", type: "ASSET", requiresDims: ["party"] },
  { code: "O1600", name: "Lease Security Deposits Paid (arbitrage)", type: "ASSET" },
  { code: "O2000", name: "Accounts Payable", type: "LIABILITY" },
  { code: "O2010", name: "Card Payable – Ramp / other cards", type: "LIABILITY" },
  { code: "O2020", name: "Reimbursements Owed to Team", type: "LIABILITY" },
  { code: "O2050", name: "Deferred Rental Revenue (arbitrage)", type: "LIABILITY", requiresDims: ["reservation"] },
  { code: "O2060", name: "Guest Security Deposits Held (arbitrage)", type: "LIABILITY" },
  { code: "O2200", name: "Occupancy Taxes Payable (arbitrage)", type: "LIABILITY" },
  { code: "O3000", name: "Owner's Equity / Retained Earnings", type: "EQUITY" },
  { code: "O4000", name: "Management Commission Revenue", type: "REVENUE", requiresDims: ["property"] },
  { code: "O4010", name: "Cleaning & Guest Fee Revenue (managed units)", type: "REVENUE", requiresDims: ["property"] },
  { code: "O4020", name: "Co-Host Fee Revenue", type: "REVENUE", requiresDims: ["property"] },
  { code: "O4100", name: "Rental Revenue (arbitrage)", type: "REVENUE", requiresDims: ["property"] },
  { code: "O4110", name: "Cleaning Fee Revenue (arbitrage)", type: "REVENUE", requiresDims: ["property"] },
  { code: "O4200", name: "Expense Markup Revenue", type: "REVENUE" },
  { code: "O4210", name: "Maintenance Labor Revenue", type: "REVENUE" },
  { code: "O4300", name: "Owner Onboarding Fee Revenue", type: "REVENUE" },
  { code: "O6010", name: "OTA Host Fees", type: "EXPENSE" },
  { code: "O6020", name: "Payment Processing Fees", type: "EXPENSE" },
  { code: "O6030", name: "Bank Fees", type: "EXPENSE" },
  { code: "O6100", name: "Lease Rent Expense (arbitrage)", type: "EXPENSE" },
  { code: "O6110", name: "Landlord Revenue Share (arbitrage)", type: "EXPENSE" },
  { code: "O6200", name: "Property Operating Expenses", type: "EXPENSE" },
  { code: "O6300", name: "Guest Refunds & Concessions (company-borne)", type: "EXPENSE" },
  { code: "O6400", name: "Owner Corrections (company errors)", type: "EXPENSE" },
  { code: "O6900", name: "Chargeback & Bad Debt Losses", type: "EXPENSE" },
];
