import { inTenant } from "@/lib/db";
import { me } from "@/lib/me";

export const runtime = "nodejs";

/** Serves a receipt file to a signed-in person (the sign-in gate also covers this path). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await me())) return new Response("Sign in required", { status: 401 });
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new Response("Not found", { status: 404 });
  const r = await inTenant((tx, t) => tx.query("SELECT file_name, mime, bytes FROM receipt WHERE tenant_id=$1 AND id=$2", [t, id]));
  const row = r.rows[0];
  if (!row) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(row.bytes), { headers: {
    "content-type": row.mime, "content-disposition": `inline; filename="${String(row.file_name).replace(/[^\w. -]/g, "_")}"`,
    "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" } });
}
