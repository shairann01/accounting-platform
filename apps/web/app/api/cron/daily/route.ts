import { timingSafeEqual } from "node:crypto";
import { runDailyJob } from "@lumina/engine/jobs/daily";
import { tenantPool } from "../../../../lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Called once a day by Vercel Cron, which sends "Authorization: Bearer <CRON_SECRET>". */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || got.length !== want.length || !timingSafeEqual(got, want)) return new Response("Not allowed", { status: 401 });
  const { db } = await tenantPool();
  const results = await runDailyJob(db);
  const body = JSON.stringify({ ok: results.every((r) => r.ok), results }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}
