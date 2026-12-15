/**
 * Minimal Ramp Developer API client: read-only. It asks only for read scopes and can only call the GET paths in
 * the allowlist below, so there is no way to pay, approve, edit or upload anything in Ramp from here.
 * Credentials come from RAMP_CLIENT_ID / RAMP_CLIENT_SECRET (set by a person in the host's settings) and are never logged.
 */
export const RAMP_SCOPES = "transactions:read receipts:read";
const READ_PATHS = [/^\/developer\/v1\/transactions$/, /^\/developer\/v1\/receipts\/[0-9a-f-]{36}$/];

export interface RampConfig { clientId: string; clientSecret: string; base?: string; fetchImpl?: typeof fetch }

export function rampConfigFromEnv(): RampConfig | null {
  const clientId = process.env.RAMP_CLIENT_ID?.trim(), clientSecret = process.env.RAMP_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret, base: process.env.RAMP_API_BASE || "https://api.ramp.com" };
}

export class RampError extends Error { constructor(public status: number, message: string) { super(message); } }

export interface RampTransaction {
  id: string; amount: unknown; currency_code?: string; merchant_name?: string | null; merchant_descriptor?: string | null;
  memo?: string | null; user_transaction_time?: string | null; settlement_date?: string | null; state?: string | null;
  receipts?: unknown[]; card_holder?: { first_name?: string; last_name?: string } | null; sk_category_name?: string | null;
}

export class RampClient {
  private token: string | null = null;
  requests = 0;
  constructor(private cfg: RampConfig) {}
  private get base() { return (this.cfg.base ?? "https://api.ramp.com").replace(/\/$/, ""); }
  private get f() { return this.cfg.fetchImpl ?? fetch; }

  private async getToken(): Promise<string> {
    if (this.token) return this.token;
    const res = await this.f(`${this.base}/developer/v1/token`, {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: RAMP_SCOPES }).toString(),
    });
    this.requests++;
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) {
      const why = j.error_description ?? j.error ?? res.status;
      throw new RampError(res.status, `Ramp refused the keys (${why}). Check RAMP_CLIENT_ID / RAMP_CLIENT_SECRET, and that the app has Client credentials on with transactions:read and receipts:read.`);
    }
    return (this.token = j.access_token as string);
  }

  /** GET a read-only path (or a "next page" URL Ramp gave us, which must stay on the same host). */
  async get<T = any>(pathOrUrl: string, query?: Record<string, string>): Promise<T> {
    const url = new URL(pathOrUrl, this.base);
    if (url.origin !== new URL(this.base).origin) throw new Error("Refusing a Ramp URL on another host");
    if (!READ_PATHS.some((p) => p.test(url.pathname))) throw new Error(`Refusing Ramp path ${url.pathname}: read-only paths only`);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    for (let attempt = 1; ; attempt++) {
      const res = await this.f(url.toString(), { headers: { Authorization: `Bearer ${await this.getToken()}`, Accept: "application/json" } });
      this.requests++;
      if (res.ok) return (await res.json()) as T;
      if ((res.status === 429 || res.status >= 500) && attempt < 4) { await new Promise((r) => setTimeout(r, 500 * 2 ** attempt)); continue; }
      const body = await res.text().catch(() => "");
      throw new RampError(res.status, `Ramp ${url.pathname} failed: ${res.status} ${body.slice(0, 160)}`.trim());
    }
  }

  /** Every card transaction from a date on, following Ramp's page links. */
  async transactionsSince(fromIso: string, maxPages = 50): Promise<RampTransaction[]> {
    const out: RampTransaction[] = [];
    let page: any = await this.get("/developer/v1/transactions", { from_date: fromIso, page_size: "100" });
    for (let n = 1; ; n++) {
      out.push(...(page.data ?? []));
      const next = page.page?.next;
      if (!next || n >= maxPages) break;
      page = await this.get(next);
    }
    return out;
  }

  /** A receipt's file (Ramp gives a short-lived download link). */
  async receiptFile(receiptId: string): Promise<{ name: string; mime: string; bytes: Buffer } | null> {
    const r: any = await this.get(`/developer/v1/receipts/${receiptId}`);
    const link = r.receipt_url as string | undefined;
    if (!link || !/^https:\/\//.test(link)) return null;
    const res = await this.f(link);
    this.requests++;
    if (!res.ok) return null;
    const mime = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
    const bytes = Buffer.from(await res.arrayBuffer());
    const ext = mime === "application/pdf" ? "pdf" : mime.split("/")[1] ?? "jpg";
    return { name: `ramp-receipt.${ext}`, mime, bytes };
  }
}
