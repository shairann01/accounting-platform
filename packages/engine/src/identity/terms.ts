/**
 * Commission terms per home, versioned on the home's management agreement.
 * A version is chosen for a reservation by check-in date, or by booked date when the terms say so
 * (Moonstone St: 20% for bookings made before 2026-03-01, 25% from then on).
 */
import type { Tx } from "../db/pool.js";
import { newId, canonicalJson } from "../db/ids.js";
import { parseTerms, termsFromPreset, TERMS_SCHEMA_VERSION, type AgreementTerms, type CommissionPreset } from "../rules/terms.js";
import { userActor } from "./operating-model.js";
import { recordAudit } from "../ledger/setup.js";

/** The agreement terms attach to: the home's current one (or its latest, if it has ended). */
async function agreementFor(tx: Tx, tenantId: string, propertyId: string): Promise<string | null> {
  return (await tx.query(
    `SELECT id FROM management_agreement WHERE tenant_id=$1 AND property_id=$2 ORDER BY (valid_to IS NULL) DESC, valid_from DESC LIMIT 1`,
    [tenantId, propertyId])).rows[0]?.id ?? null;
}

/** Adds a terms version unless the same terms from the same date are already recorded. Returns true when added. */
export async function recordTerms(
  tx: Tx, tenantId: string, a: { propertyId: string; terms: AgreementTerms; validFrom: string; userName: string },
): Promise<boolean> {
  const agreementId = await agreementFor(tx, tenantId, a.propertyId);
  if (!agreementId) throw new Error("Set how this home works before its commission");
  const terms = parseTerms(a.terms);
  const existing = (await tx.query(
    "SELECT version, terms, valid_from::text AS vf FROM management_agreement_terms WHERE tenant_id=$1 AND agreement_id=$2 ORDER BY version",
    [tenantId, agreementId])).rows;
  if (existing.some((e) => e.vf === a.validFrom && canonicalJson(parseTerms(e.terms)) === canonicalJson(terms))) return false;
  const actor = await userActor(tx, tenantId, a.userName);
  await tx.query(
    `INSERT INTO management_agreement_terms (tenant_id, id, agreement_id, version, terms, terms_schema_version, approved_by, approved_at, valid_from)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now(),$8)`,
    [tenantId, newId(), agreementId, (existing.at(-1)?.version ?? 0) + 1, canonicalJson(terms), TERMS_SCHEMA_VERSION, actor, a.validFrom]);
  await recordAudit(tx, tenantId, { actorKind: "USER", actorId: a.userName, action: "property.set_commission",
    objectType: "property", objectId: a.propertyId, detail: { validFrom: a.validFrom, terms } });
  return true;
}

/** Terms that apply to one reservation, or null when the home has none for that date (never guessed). */
export async function termsForReservation(
  tx: Tx, tenantId: string, r: { propertyId: string; checkIn: string; bookedOn: string | null },
): Promise<{ terms: AgreementTerms; version: number; validFrom: string; matchedBy: "CHECK_IN" | "BOOKED_DATE" } | null> {
  const ag = (await tx.query(
    `SELECT id FROM management_agreement WHERE tenant_id=$1 AND property_id=$2 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)`,
    [tenantId, r.propertyId, r.checkIn])).rows[0]?.id ?? await agreementFor(tx, tenantId, r.propertyId);
  if (!ag) return null;
  const versions = (await tx.query(
    "SELECT version, terms, valid_from::text AS vf FROM management_agreement_terms WHERE tenant_id=$1 AND agreement_id=$2 ORDER BY valid_from, version",
    [tenantId, ag])).rows.map((v) => ({ version: v.version as number, validFrom: v.vf as string, terms: parseTerms(v.terms) }));
  if (!versions.length) return null;
  const by = versions.at(-1)!.terms.appliesBy;
  const key = by === "BOOKED_DATE" ? r.bookedOn : r.checkIn;
  if (!key) return null;
  // Latest version starting on or before the key date; for the same start date, the latest version wins.
  const pick = versions.filter((v) => v.validFrom <= key).at(-1);
  return pick ? { ...pick, matchedBy: by } : null;
}

export interface CommissionSetting { type: CommissionPreset; ratePct: number; bookedFrom?: string }

/** Applies a home-name → commission map (the person's fee sheet). Re-running adds nothing. */
export async function applyCommissions(
  tx: Tx, tenantId: string, homes: Record<string, CommissionSetting[]>, userName: string,
): Promise<{ added: string[]; unchanged: string[]; unknown: string[] }> {
  const out = { added: [] as string[], unchanged: [] as string[], unknown: [] as string[] };
  for (const [name, settings] of Object.entries(homes)) {
    const p = (await tx.query(
      `SELECT p.id, (SELECT min(valid_from)::text FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id) AS since
         FROM property p WHERE p.tenant_id=$1 AND p.display_name=$2`, [tenantId, name])).rows;
    if (p.length !== 1 || !p[0].since) { out.unknown.push(name); continue; }
    const byBooked = settings.some((s) => s.bookedFrom);
    let added = false;
    for (const s of settings) {
      const terms = termsFromPreset(s.type, Math.round(s.ratePct * 100), byBooked ? "BOOKED_DATE" : "CHECK_IN");
      const validFrom = s.bookedFrom && s.bookedFrom > p[0].since ? s.bookedFrom : p[0].since;
      if (await recordTerms(tx, tenantId, { propertyId: p[0].id, terms, validFrom, userName })) added = true;
    }
    (added ? out.added : out.unchanged).push(name);
  }
  return out;
}

export interface StatementMethod {
  versions: Array<{ ratePct: number; bookedFrom?: string }>;
  /** Full terms except the rate, which comes per version. */
  terms: Record<string, any>;
}

/**
 * Records each home's statement method (config/lumina-statement-methods.json) as new terms versions on the same start
 * dates as the versions they replace, so they win for every stay. Re-running adds nothing.
 */
export async function applyStatementMethods(
  tx: Tx, tenantId: string, homes: Record<string, StatementMethod>, userName: string,
): Promise<{ added: string[]; unchanged: string[]; unknown: string[] }> {
  const out = { added: [] as string[], unchanged: [] as string[], unknown: [] as string[] };
  for (const [name, m] of Object.entries(homes)) {
    const p = (await tx.query(
      `SELECT p.id, (SELECT min(valid_from)::text FROM management_agreement m WHERE m.tenant_id=p.tenant_id AND m.property_id=p.id) AS since
         FROM property p WHERE p.tenant_id=$1 AND p.display_name=$2`, [tenantId, name])).rows;
    if (p.length !== 1 || !p[0].since) { out.unknown.push(name); continue; }
    let added = false;
    for (const v of m.versions) {
      const terms = parseTerms({ ...m.terms, commission: { ...m.terms.commission, rateBps: Math.round(v.ratePct * 100) } });
      const validFrom = v.bookedFrom && v.bookedFrom > p[0].since ? v.bookedFrom : p[0].since;
      if (await recordTerms(tx, tenantId, { propertyId: p[0].id, terms, validFrom, userName })) added = true;
    }
    (added ? out.added : out.unchanged).push(name);
  }
  return out;
}
