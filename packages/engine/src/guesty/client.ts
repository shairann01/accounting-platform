/**
 * Guesty Open API client. READ-ONLY: this module exposes GET requests only. Guesty credentials can
 * also write (post payments, refunds), so no write method exists here by design (INTEGRATIONS.md §3.1).
 *
 * Token budget: Guesty allows 5 token requests per client ID per 24 hours, shared with every other tool
 * using the same credentials. The token is cached (on disk at 0600, or encrypted in the database when hosted) and reused until shortly before expiry,
 * and this client refuses to request more than MAX_TOKENS_PER_DAY itself, leaving headroom for others.
 */
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const BASE = "https://open-api.guesty.com";
const MAX_TOKENS_PER_DAY = 3; // of Guesty's 5 per client ID per day; local runs keep their own count
const DAY_MS = 24 * 60 * 60 * 1000;

export interface TokenCache { accessToken: string; expiresAt: number; requestedAt: number[] }

/** Where the token and its request history live. Disk locally; the database when hosted (serverless disks don't persist). */
export interface TokenStore { read(): Promise<TokenCache | null>; write(c: TokenCache): Promise<void> }

export function fileTokenStore(file: string): TokenStore {
  return {
    async read() { try { return JSON.parse(await readFile(file, "utf8")); } catch { return null; } },
    async write(c) {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, JSON.stringify(c), { mode: 0o600 });
      await chmod(file, 0o600);
    },
  };
}

export class GuestyBudgetError extends Error {}

export class GuestyClient {
  private token: { accessToken: string; expiresAt: number } | null = null;
  private readonly store: TokenStore;
  public requests = 0;

  constructor(
    private readonly clientId = process.env.GUESTY_CLIENT_ID ?? "",
    private readonly clientSecret = process.env.GUESTY_CLIENT_SECRET ?? "",
    cache: string | TokenStore = process.env.GUESTY_TOKEN_CACHE ?? path.join(os.homedir(), ".cache", "lumina", "guesty-token.json"),
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!clientId || !clientSecret) throw new Error("GUESTY_CLIENT_ID / GUESTY_CLIENT_SECRET are not set");
    this.store = typeof cache === "string" ? fileTokenStore(cache) : cache;
  }

  private readCache(): Promise<TokenCache | null> { return this.store.read(); }
  private writeCache(c: TokenCache): Promise<void> { return this.store.write(c); }

  private async getToken(): Promise<string> {
    const now = Date.now();
    if (this.token && this.token.expiresAt - 5 * 60_000 > now) return this.token.accessToken;
    const cache = await this.readCache();
    if (cache?.accessToken && cache.expiresAt - 5 * 60_000 > now) {
      this.token = { accessToken: cache.accessToken, expiresAt: cache.expiresAt };
      return cache.accessToken;
    }
    const recent = (cache?.requestedAt ?? []).filter((t) => now - t < DAY_MS);
    if (recent.length >= MAX_TOKENS_PER_DAY) {
      throw new GuestyBudgetError(`Refusing to request a Guesty token: ${recent.length} already requested by this tool in 24h`);
    }
    // Record the attempt before making it: failed attempts count against Guesty's quota too.
    await this.writeCache({ accessToken: cache?.accessToken ?? "", expiresAt: cache?.expiresAt ?? 0, requestedAt: [...recent, now] });
    const res = await this.fetchImpl(`${BASE}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "open-api", client_id: this.clientId, client_secret: this.clientSecret }),
    });
    if (!res.ok) throw new Error(`Guesty token request failed: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    const expiresAt = now + body.expires_in * 1000;
    this.token = { accessToken: body.access_token, expiresAt };
    await this.writeCache({ accessToken: body.access_token, expiresAt, requestedAt: [...recent, now] });
    return body.access_token;
  }

  /** GET with rate-limit awareness: honours 429 Retry-After and reads limits from headers, never hard-coded. */
  async get<T = unknown>(pathAndQuery: string): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const token = await this.getToken();
      this.requests++;
      const res = await this.fetchImpl(`${BASE}${pathAndQuery}`, { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
      if (res.status === 429 && attempt < 6) {
        const wait = Number(res.headers.get("retry-after") ?? "2") * 1000;
        await new Promise((r) => setTimeout(r, Math.min(wait, 60_000)));
        continue;
      }
      if (res.status >= 500 && attempt < 4) { await new Promise((r) => setTimeout(r, 1000 * attempt)); continue; }
      if (!res.ok) throw new Error(`Guesty GET ${pathAndQuery.split("?")[0]} failed: HTTP ${res.status}`);
      const remaining = Number(res.headers.get("x-ratelimit-remaining-second") ?? "10");
      if (remaining <= 1) await new Promise((r) => setTimeout(r, 1000));
      return (await res.json()) as T;
    }
  }

  /** Pages through a list endpoint ({results, count}) with limit/skip. */
  async *paginate<T = any>(resource: string, params: Record<string, string> = {}, pageSize = 100): AsyncGenerator<T> {
    for (let skip = 0; ; skip += pageSize) {
      const q = new URLSearchParams({ ...params, limit: String(pageSize), skip: String(skip) });
      const page = await this.get<{ results: T[]; count?: number }>(`${resource}?${q}`);
      for (const r of page.results ?? []) yield r;
      if (!page.results || page.results.length < pageSize) return;
      if (page.count !== undefined && skip + pageSize >= page.count) return;
    }
  }
}

/** Fields requested from Guesty. Guest personal data (name, email, phone, address) is deliberately not requested. */
export const LISTING_FIELDS = [
  "_id", "nickname", "title", "address.full", "address.street", "address.city", "address.state", "address.zipcode",
  "address.country", "timezone", "active", "isListed", "tags", "type", "owners", "createdAt", "accountId", "picture",
].join(" ");

export const RESERVATION_FIELDS = [
  "_id", "confirmationCode", "listingId", "status", "checkIn", "checkOut", "checkInDateLocalized", "checkOutDateLocalized",
  "nightsCount", "source", "integration.platform", "money", "createdAt", "lastUpdatedAt", "accountId",
].join(" ");

const PII_KEY = /(guest|email|phone|card|last4|user|createdBy|updatedBy|modifiedBy|first.?name|last.?name|full.?name|billing|payer|cvc|iban|routing|accountNumber)/i;

/** Removes personal fields recursively before landing (defence in depth on top of field selection). */
export function stripPersonalData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPersonalData);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!PII_KEY.test(k)) out[k] = stripPersonalData(v);
    return out;
  }
  return value;
}
