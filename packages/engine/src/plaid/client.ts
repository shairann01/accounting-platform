/**
 * Minimal Plaid client: read-only endpoints only. There is deliberately no way to call Transfer,
 * Payment Initiation or any other endpoint that moves money; the allowlist below is the whole surface.
 * Credentials come from the environment (PLAID_CLIENT_ID, PLAID_SECRET or PLAID_CLIENT_SECRET, PLAID_ENV) and are never logged.
 */
export type PlaidEnv = "sandbox" | "production";

const READ_ONLY_ENDPOINTS = new Set([
  "/link/token/create",            // starts Plaid Link so a person can connect a bank (Transactions product only)
  "/item/public_token/exchange",   // turns Link's one-time token into a read-only access token
  "/item/get",
  "/accounts/get",
  "/accounts/balance/get",
  "/transactions/sync",
  "/sandbox/public_token/create",  // sandbox only, for tests
]);

export class PlaidError extends Error {
  constructor(public status: number, public code: string | undefined, message: string) { super(message); }
}

export interface PlaidConfig { clientId: string; secret: string; env: PlaidEnv; fetchImpl?: typeof fetch }

export function plaidConfigFromEnv(): PlaidConfig {
  const clientId = process.env.PLAID_CLIENT_ID, secret = process.env.PLAID_SECRET ?? process.env.PLAID_CLIENT_SECRET;
  const env = (process.env.PLAID_ENV ?? "sandbox") as PlaidEnv;
  if (!clientId || !secret) throw new Error("PLAID_CLIENT_ID and PLAID_SECRET are not set in this environment");
  if (env !== "sandbox" && env !== "production") throw new Error(`PLAID_ENV must be sandbox or production, not ${env}`);
  return { clientId, secret, env };
}

export class PlaidClient {
  constructor(private cfg: PlaidConfig) {}
  get env(): PlaidEnv { return this.cfg.env; }

  async call<T = any>(endpoint: string, body: Record<string, unknown>): Promise<T> {
    if (!READ_ONLY_ENDPOINTS.has(endpoint)) throw new Error(`Refusing Plaid endpoint ${endpoint}: only read-only bank data is allowed`);
    if (endpoint.startsWith("/sandbox/") && this.cfg.env !== "sandbox") throw new Error("Sandbox endpoints only work in the sandbox");
    const f = this.cfg.fetchImpl ?? fetch;
    for (let attempt = 1; ; attempt++) {
      const res = await f(`https://${this.cfg.env}.plaid.com${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "PLAID-CLIENT-ID": this.cfg.clientId, "PLAID-SECRET": this.cfg.secret, "Plaid-Version": "2020-09-14" },
        body: JSON.stringify(body),
      });
      const json: any = await res.json().catch(() => ({}));
      if (res.ok) return json as T;
      // Rate limits and Plaid-side hiccups: back off and retry a few times.
      if ((res.status === 429 || res.status >= 500) && attempt < 4) { await new Promise((r) => setTimeout(r, 500 * 2 ** attempt)); continue; }
      throw new PlaidError(res.status, json.error_code, `Plaid ${endpoint} failed: ${json.error_code ?? res.status} ${json.error_message ?? ""}`.trim());
    }
  }

  createLinkToken(userId: string, redirectUri?: string) {
    return this.call<{ link_token: string; expiration: string }>("/link/token/create", {
      client_name: "Lumina Books", language: "en", country_codes: ["US"], products: ["transactions"],
      transactions: { days_requested: 730 }, user: { client_user_id: userId }, ...(redirectUri ? { redirect_uri: redirectUri } : {}),
    });
  }
  exchangePublicToken(publicToken: string) {
    return this.call<{ access_token: string; item_id: string }>("/item/public_token/exchange", { public_token: publicToken });
  }
  balances(accessToken: string) { return this.call<{ accounts: PlaidAccount[] }>("/accounts/balance/get", { access_token: accessToken }); }
  accounts(accessToken: string) { return this.call<{ accounts: PlaidAccount[]; item: { institution_id?: string; institution_name?: string } }>("/accounts/get", { access_token: accessToken }); }
  syncPage(accessToken: string, cursor: string | null) {
    return this.call<SyncPage>("/transactions/sync", { access_token: accessToken, count: 500, ...(cursor ? { cursor } : {}) });
  }
  sandboxPublicToken(institutionId = "ins_109508") {
    return this.call<{ public_token: string }>("/sandbox/public_token/create", { institution_id: institutionId, initial_products: ["transactions"] });
  }
}

export interface PlaidAccount {
  account_id: string; mask: string | null; name: string; subtype: string | null; type: string;
  balances: { current: number | null; available: number | null; iso_currency_code: string | null };
}
export interface PlaidTxn {
  transaction_id: string; account_id: string; amount: number; iso_currency_code: string | null; date: string;
  name?: string | null; merchant_name?: string | null; pending: boolean; pending_transaction_id?: string | null;
}
export interface SyncPage {
  added: PlaidTxn[]; modified: PlaidTxn[]; removed: { transaction_id: string; account_id: string }[];
  next_cursor: string; has_more: boolean; accounts?: PlaidAccount[];
}
