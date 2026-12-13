/**
 * Applies config/lumina-commissions.json and writes worked owner-statement examples (one real stay per
 * commission type) to the path given. Usage: npm run commissions -w @lumina/engine -- [examples.md]
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, withTenant } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { applyCommissions, termsForReservation } from "../identity/terms.js";
import { computeCustodialSplit } from "../rules/reservation.js";
import { allocate, formatMinor } from "../money/money.js";

const out = process.argv[2];
const cfg = JSON.parse(await readFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../config/lumina-commissions.json"), "utf8"));
const db = createPool();
await migrate(db);
const tenant = (await db.query("SELECT id FROM tenant WHERE name='Lumina'")).rows[0]?.id;
const result = await withTenant(db, tenant, (tx) => applyCommissions(tx, tenant, cfg.homes, "Shariann Carlo (fee sheet)"));
console.log(JSON.stringify(result));

const usd = (m: bigint) => (m < 0n ? "-$" + formatMinor(-m) : "$" + formatMinor(m));
const LABEL: Record<string, string> = { rent: "Accommodation", cleaning_fee: "Cleaning fee", guest_management_fee: "Guest management fee", pet_fee: "Pet fee", inspection_fee: "Inspection fee", ota_resolution_adjustment: "Airbnb resolution adjustment" };
const EXAMPLES: Array<[string, string, string | null]> = [
  ["Summit Chalet", "20% after platform fees", null],
  ["Lake Norman", "20% on accommodation only", null],
  ["Twilight Vines - New", "18% after platform fees", null],
  ["Moonstone St", "20%, booked before March 1, 2026", "before"],
  ["Moonstone St", "25%, booked on or after March 1, 2026", "after"],
];

if (out) {
  const lines: string[] = [];
  lines.push("# How Lumina's commission is worked out: real stays", "");
  lines.push(`Generated ${new Date().toISOString().slice(0, 10)} from Guesty data and config/lumina-commissions.json. Examples only; nothing is posted (the books start 2027-01-01).`, "");
  lines.push("**Working defaults (say if any is wrong):**");
  for (const [k, v] of Object.entries(cfg._defaults)) lines.push(`- ${k.replace(/_/g, " ")}: ${v}`);
  await withTenant(db, tenant, async (tx) => {
    for (const [home, label, when] of EXAMPLES) {
      lines.push("", `## ${home}: ${label}`, "");
      const r = (await tx.query(
        `SELECT r.id, r.confirmation_code, r.channel, r.check_in::text AS ci, r.check_out::text AS co, r.booked_on::text AS bo, r.property_id,
                v.components, v.expected_payout_minor
           FROM reservation r JOIN property p ON p.tenant_id=r.tenant_id AND p.id=r.property_id
           JOIN reservation_version v ON v.tenant_id=r.tenant_id AND v.reservation_id=r.id AND v.version=r.current_version
          WHERE r.tenant_id=$1 AND p.display_name=$2 AND r.status='confirmed' AND r.check_out < current_date
            AND v.expected_payout_minor > 0
            AND ($3::text IS NULL OR ($3='before' AND r.booked_on < '2026-03-01') OR ($3='after' AND r.booked_on >= '2026-03-01'))
          ORDER BY ((v.components->>'otaHostFee')::bigint > 0) DESC, r.check_out DESC LIMIT 1`, [tenant, home, when])).rows[0];
      if (!r) { lines.push("No finished stay with a channel fee to show."); continue; }
      const t = await termsForReservation(tx, tenant, { propertyId: r.property_id, checkIn: r.ci, bookedOn: r.bo });
      if (!t) { lines.push("No commission set for this stay."); continue; }
      const c = r.components;
      const facts = {
        reservationId: r.id, propertyId: r.property_id, currency: "USD", checkIn: r.ci, checkOut: r.co,
        components: Object.fromEntries(Object.entries(c.components as Record<string, string>).map(([k, v]) => [k, BigInt(v)])),
        otaHostFee: BigInt(c.otaHostFee), taxesInPayout: BigInt(c.taxesInPayout ?? 0), expectedPayout: BigInt(r.expected_payout_minor),
      };
      const s = computeCustodialSplit(facts, t.terms);
      const ex = s.explanation as any;
      lines.push(`Booking ${r.confirmation_code ?? r.id} (${r.channel}), ${r.ci} to ${r.co}, booked ${r.bo ?? "unknown"}. Rate chosen by ${t.matchedBy === "BOOKED_DATE" ? "booked date" : "check-in date"}.`, "");
      lines.push("| Line | Amount | Belongs to | Share of channel fee |", "|---|---:|---|---:|");
      for (const row of s.components) lines.push(`| ${LABEL[row.component] ?? row.component} | ${usd(row.gross)} | ${row.beneficiary === "OWNER" ? "Owner" : "Lumina"} | ${usd(row.otaFee)} |`);
      lines.push(`| Channel fee (total) | ${usd(-facts.otaHostFee)} | | |`, `| **Payout from channel** | **${usd(facts.expectedPayout)}** | | |`, "");
      const basis = ex.commission.basisComponents.map((x: string) => LABEL[x] ?? x).join(" + ");
      const less = BigInt(ex.commission.lessOtaFee);
      lines.push(`Commission base: ${basis} ${usd(BigInt(ex.commission.basisGross))}${less ? `, less its share of the channel fee ${usd(less)}, = ${usd(BigInt(ex.commission.base))}` : " (before the channel fee)"}. Commission at ${t.terms.commission.rateBps / 100}% = **${usd(s.commission)}**.`, "");
      lines.push(`Owner statement for this stay: owner's lines ${usd(BigInt(ex.ownerNet.ownerGross))}, less the channel fee on them ${usd(BigInt(ex.ownerNet.lessOtaFee))}, less commission ${usd(s.commission)} = **${usd(s.ownerNet)} to the owner**. Lumina keeps ${usd(s.managerNet)} (commission plus its own fees, less the channel fee on those fees).`);
      const owners = (await tx.query(
        `SELECT pa.display_name, o.share_bps FROM ownership o JOIN party pa ON pa.tenant_id=o.tenant_id AND pa.id=o.owner_party_id
          WHERE o.tenant_id=$1 AND o.property_id=$2 AND o.valid_from <= $3 AND (o.valid_to IS NULL OR o.valid_to > $3) ORDER BY pa.display_name`,
        [tenant, r.property_id, r.ci])).rows;
      if (owners.length > 1) {
        const parts = allocate(s.ownerNet, owners.map((o: any) => ({ key: String(o.display_name), weight: BigInt(o.share_bps) })));
        lines.push("", "Split between owners: " + parts.map((p, i) => `${String(owners[i].display_name).replace(/\s+/g, " ")} ${owners[i].share_bps / 100}% = ${usd(p.amountMinor)}`).join(", ") + ".");
      }
    }
  });
  await writeFile(out, lines.join("\n") + "\n");
  console.log(`Examples written to ${out}`);
}
await db.end();
