/**
 * AES-256-GCM for secrets at rest (Plaid access tokens, the Guesty token cache).
 * Key: LUMINA_SECRET_KEY, either 32 bytes as hex/base64, or any passphrase of 32+ characters (hashed to 32 bytes).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

function key(): Buffer {
  const k = process.env.LUMINA_SECRET_KEY;
  if (!k) throw new Error("LUMINA_SECRET_KEY is not set; it is needed to store bank connections safely");
  if (/^[0-9a-f]{64}$/i.test(k)) return Buffer.from(k, "hex");
  const b = /^[A-Za-z0-9+/]{43}=$/.test(k) ? Buffer.from(k, "base64") : null;
  if (b?.length === 32) return b;
  if (k.length >= 32) return createHash("sha256").update(k, "utf8").digest();
  throw new Error("LUMINA_SECRET_KEY is too short: use at least 32 random characters");
}

export function seal(plain: string, k: Buffer = key()): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), body]);
}

export function unseal(sealed: Buffer, k?: Buffer): string {
  if (sealed[0] !== 1) throw new Error("Unknown secret format");
  const iv = sealed.subarray(1, 13), tag = sealed.subarray(13, 29), body = sealed.subarray(29);
  const d = createDecipheriv("aes-256-gcm", k ?? key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString("utf8");
}

/** A 32-byte key derived from another secret, for data that secret already unlocks (e.g. the Guesty token cache). */
export function derivedKey(purpose: string, secret: string): Buffer {
  return createHash("sha256").update(`lumina:${purpose}:v1\u0000${secret}`, "utf8").digest();
}
