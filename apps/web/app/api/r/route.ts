import { NextResponse } from "next/server";
import { inTenant } from "@/lib/db";
import { submitReceiptLink } from "@lumina/engine/expenses/expenses";

export const runtime = "nodejs";

/** Receives what someone sends from a receipt link on their phone. The link itself is the permission (one use, 14 days). */
export async function POST(req: Request) {
  const fd = await req.formData();
  const token = String(fd.get("t") ?? "").slice(0, 80);
  const base = new URL(req.url);
  const back = (q: string) => NextResponse.redirect(new URL(`/r/${encodeURIComponent(token)}?${q}`, base), 303);
  try {
    const f = fd.get("file");
    const home = String(fd.get("home") ?? "");
    await inTenant(async (tx, t) => submitReceiptLink(tx, t, token, {
      file: f instanceof File && f.size ? { name: f.name, mime: f.type, bytes: Buffer.from(await f.arrayBuffer()) } : null,
      propertyId: /^[0-9a-f-]{36}$/i.test(home) ? home : null, note: String(fd.get("note") ?? "") || null, name: String(fd.get("name") ?? ""),
    }));
    return back("done=1");
  } catch (e: any) {
    return back(`error=${encodeURIComponent(String(e?.message ?? "That didn't work.").slice(0, 160))}`);
  }
}
