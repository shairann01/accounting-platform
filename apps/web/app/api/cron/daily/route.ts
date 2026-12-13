import { timingSafeEqual } from "node:crypto";
import { runDailyJob } from "@lumina/engine/jobs/daily";
import { pool } from "../../../../lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Called once a day by Vercel Cron, which sends "Authorization: Bearer <CRON_SECRET>". */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || got.length !== want.length || !timingSafeEqual(got, want)) return new Response("Not allowed", { status: 401 });
  const results = await runDailyJob(pool());
  const body = JSON.stringify({ ok: results.every((r) => r.ok), results }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  // Shown in Vercel's logs so a failed step can be seen without the app (counts and error messages only, never keys).
  for (const r of results) (r.ok ? console.log : console.error)(`daily job: ${r.step} ${r.ok ? "ok" : "FAILED"}: ${JSON.stringify(r.detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}
