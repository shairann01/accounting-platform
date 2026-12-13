/**
 * Guesty token cache kept in the database, encrypted, so a hosted app (no lasting disk) still respects Guesty's
 * 5-tokens-a-day limit. The token is encrypted with a key derived from GUESTY_CLIENT_SECRET: anyone holding that
 * secret can mint Guesty tokens anyway, so this needs no other key (LUMINA_SECRET_KEY stays for bank connections).
 */
import type pg from "pg";
import type { TokenCache, TokenStore } from "./client.js";
import { derivedKey, seal, unseal } from "../plaid/secret-box.js";

function cacheKey(): Buffer {
  const s = process.env.GUESTY_CLIENT_SECRET;
  if (!s) throw new Error("GUESTY_CLIENT_SECRET is not set");
  return derivedKey("guesty-token-cache", s);
}

function tryUnseal(b: Buffer): string {
  try { return unseal(b, cacheKey()); } catch { return ""; } // old format or rotated secret: just a cache miss
}

export function dbTokenStore(db: pg.Pool, provider = "guesty"): TokenStore {
  return {
    async read() {
      const r = (await db.query("SELECT token_enc, expires_at, requested_at FROM provider_token_cache WHERE provider=$1", [provider])).rows[0];
      if (!r) return null;
      return {
        accessToken: r.token_enc ? tryUnseal(Buffer.from(r.token_enc)) : "",
        expiresAt: r.expires_at ? new Date(r.expires_at).getTime() : 0,
        requestedAt: (r.requested_at as Date[]).map((d) => new Date(d).getTime()),
      };
    },
    async write(c: TokenCache) {
      await db.query(
        `INSERT INTO provider_token_cache (provider, token_enc, expires_at, requested_at, updated_at) VALUES ($1,$2,$3,$4,now())
         ON CONFLICT (provider) DO UPDATE SET token_enc=EXCLUDED.token_enc, expires_at=EXCLUDED.expires_at, requested_at=EXCLUDED.requested_at, updated_at=now()`,
        [provider, c.accessToken ? seal(c.accessToken, cacheKey()) : null, c.expiresAt ? new Date(c.expiresAt) : null, c.requestedAt.map((t) => new Date(t))]);
    },
  };
}
