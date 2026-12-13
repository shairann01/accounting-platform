import { describe, it, expect, afterAll } from "vitest";
import type pg from "pg";
import { freshDb } from "./helpers.js";
import { GuestyClient, GuestyBudgetError } from "../src/guesty/client.js";
import { dbTokenStore } from "../src/guesty/token-store-db.js";
import { seal, unseal } from "../src/plaid/secret-box.js";

const fakeFetch = (calls: string[]): typeof fetch => (async (url: any, init: any) => {
  calls.push(`${init?.method ?? "GET"} ${String(url).replace("https://open-api.guesty.com", "")}`);
  if (String(url).endsWith("/oauth2/token")) return new Response(JSON.stringify({ access_token: "guesty-tok", expires_in: 86400 }), { status: 200 });
  return new Response(JSON.stringify({ results: [] }), { status: 200 });
}) as any;

describe("hosted Guesty token cache", () => {
  let db: pg.Pool;
  afterAll(async () => db?.end());

  it("shares one token across runs through the database, encrypted, and keeps the daily budget", async () => {
    process.env.LUMINA_SECRET_KEY = "short"; // the Guesty cache must not depend on this key
    process.env.GUESTY_CLIENT_SECRET = "guesty-secret-for-test";
    db = await freshDb();
    const calls: string[] = [];
    await new GuestyClient("id", "secret", dbTokenStore(db), fakeFetch(calls)).get("/v1/listings");
    await new GuestyClient("id", "secret", dbTokenStore(db), fakeFetch(calls)).get("/v1/listings");
    expect(calls.filter((c) => c.includes("oauth2"))).toHaveLength(1);
    const row = (await db.query("SELECT token_enc FROM provider_token_cache WHERE provider='guesty'")).rows[0];
    expect(Buffer.from(row.token_enc).toString("utf8")).not.toContain("guesty-tok");

    await db.query("UPDATE provider_token_cache SET expires_at = now() - interval '1 hour', requested_at = ARRAY[now(), now(), now()]");
    await expect(new GuestyClient("id", "secret", dbTokenStore(db), fakeFetch([])).get("/v1/listings")).rejects.toBeInstanceOf(GuestyBudgetError);
  });

  it("treats a token it can't decrypt (old format or new Guesty secret) as a cache miss", async () => {
    await db.query("UPDATE provider_token_cache SET token_enc = '\\x0100', expires_at = now() + interval '1 day', requested_at = '{}'");
    const calls: string[] = [];
    await new GuestyClient("id", "secret", dbTokenStore(db), fakeFetch(calls)).get("/v1/listings");
    expect(calls.filter((c) => c.includes("oauth2"))).toHaveLength(1);
  });

  it("accepts a plain passphrase as the encryption key, but not a short one", () => {
    process.env.LUMINA_SECRET_KEY = "another passphrase of more than thirty-two chars";
    expect(unseal(seal("x"))).toBe("x");
    process.env.LUMINA_SECRET_KEY = "too short";
    expect(() => seal("x")).toThrow(/too short/);
    process.env.LUMINA_SECRET_KEY = "11".repeat(32);
  });
});
