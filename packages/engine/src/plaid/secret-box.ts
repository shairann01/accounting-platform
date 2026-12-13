/** AES-256-GCM for secrets at rest (Plaid access tokens). Key: LUMINA_SECRET_KEY, 32 bytes as hex or base64. */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function key(): Buffer {
  const k = process.env.LUMINA_SECRET_KEY;
  if (!k) throw new Error("LUMINA_SECRET_KEY is not set; it is needed to store bank connections safely");
  const b = /^[0-9a-f]{64}$/i.test(k) ? Buffer.from(k, "hex") : Buffer.from(k, "base64");
  if (b.length !== 32) throw new Error("LUMINA_SECRET_KEY must be 32 bytes (64 hex characters or base64)");
  return b;
}

export function seal(plain: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), body]);
}

export function unseal(sealed: Buffer): string {
  if (sealed[0] !== 1) throw new Error("Unknown secret format");
  const iv = sealed.subarray(1, 13), tag = sealed.subarray(13, 29), body = sealed.subarray(29);
  const d = createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString("utf8");
}
