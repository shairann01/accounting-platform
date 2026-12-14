import "server-only";
import team from "../../../config/lumina-team.json" with { type: "json" };
import { ensureTeam, type Role } from "@lumina/engine/auth/users";
import { inTenant, maybeTenantId } from "./db";

const g = globalThis as unknown as { __luminaTeamEnsured?: boolean };

/** Adds the people in config/lumina-team.json once (never changes anyone already there). */
export async function ensureConfiguredTeam(): Promise<void> {
  if (g.__luminaTeamEnsured || !(await maybeTenantId())) return;
  await inTenant((tx, t) => ensureTeam(tx, t, team.people as { username: string; name: string; role: Role }[]));
  g.__luminaTeamEnsured = true;
}
