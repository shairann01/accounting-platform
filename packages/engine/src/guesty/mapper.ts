/**
 * Pure mapping from Guesty payloads to our canonical objects. No I/O.
 * Shapes verified against Lumina's account on 2026-12-11 (97 reservations: every one's invoice items
 * sum exactly to hostPayout).
 */
import { jsonNumberToMinor } from "../money/money.js";

export const CONNECTOR_VERSION = "guesty-connector@1";

export interface MappedListing {
  listingId: string;
  displayName: string;
  timezone: string;
  status: "active" | "inactive";
  address: Record<string, string> | null;
  aliases: Array<{ alias: string; kind: string }>;
  ownerIds: string[];
  luminaOsIds: string[];
  isListed: boolean;
  /** Cover photo (public listing image on Guesty's image host), or null. */
  photoUrl: string | null;
}

function listingPhoto(l: any): string | null {
  const u = l?.picture?.regular ?? l?.picture?.large ?? l?.picture?.thumbnail;
  return typeof u === "string" && /^https:\/\/assets\.guesty\.com\//.test(u) ? u : null;
}

export function mapListing(l: any): MappedListing {
  const tags: string[] = Array.isArray(l.tags) ? l.tags : [];
  const aliases: Array<{ alias: string; kind: string }> = [];
  if (l.nickname) aliases.push({ alias: String(l.nickname).trim(), kind: "nickname" });
  if (l.title) aliases.push({ alias: String(l.title).trim(), kind: "title" });
  if (l.address?.full) aliases.push({ alias: String(l.address.full).trim(), kind: "address" });
  return {
    listingId: String(l._id),
    displayName: String(l.nickname || l.title || l._id).trim(),
    timezone: l.timezone || "America/Los_Angeles",
    status: l.active ? "active" : "inactive",
    address: l.address ?? null,
    aliases,
    ownerIds: Array.isArray(l.owners) ? l.owners.map(String) : [],
    luminaOsIds: tags.filter((t) => /^lumina-os-/.test(t)).map((t) => t.replace(/^lumina-os-/, "")),
    isListed: !!l.isListed,
    photoUrl: listingPhoto(l),
  };
}

export type Channel = "airbnb" | "vrbo" | "direct" | "wander" | "other";

export function channelOf(r: any): Channel {
  const p = String(r.integration?.platform ?? r.source ?? "").toLowerCase();
  const code = String(r.confirmationCode ?? "");
  if (p.startsWith("airbnb") || code.startsWith("HM")) return "airbnb";
  if (p.startsWith("homeaway") || p === "vrbo" || code.startsWith("HA-")) return "vrbo";
  if (p.startsWith("wander")) return "wander";
  if (p === "manual" || p === "website" || code.startsWith("GY-")) return "direct";
  return "other";
}

export interface ComponentLine { component: string; amountMinor: bigint; sourceField: string; title?: string }

export interface MappedReservation {
  reservationId: string;
  listingId: string;
  confirmationCode: string | null;
  channel: Channel;
  status: string;
  checkIn: string | null;
  checkOut: string | null;
  /** Day the booking was made (Guesty createdAt, UTC date). */
  bookedOn: string | null;
  nights: number | null;
  currency: string;
  /** Guest-paid components flowing through the payout, net of discounts (rent includes part-of-AF items). */
  components: Record<string, bigint>;
  otaHostFee: bigint;
  taxesInPayout: bigint;
  expectedPayout: bigint;
  lines: ComponentLine[];
  issues: Array<{ kind: string; title: string; severity: "LOW" | "MEDIUM" | "HIGH"; detail?: unknown }>;
  settingsSnapshot: unknown;
}

function slug(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "other";
}

/** Classifies one Guesty invoice item into a component. */
export function classifyInvoiceItem(i: any): { component: string; kind: "component" | "ota_fee" | "tax" | "deposit" | "adjustment" } {
  const nt = String(i.normalType ?? "");
  const title = String(i.title ?? "");
  const tags: string[] = Array.isArray(i.tags) ? i.tags : [];
  if (i.isTax || i.type === "TAX") return { component: `occupancy_tax:${slug(nt || title)}`, kind: "tax" };
  if (nt === "PCM") return { component: "ota_host_fee", kind: "ota_fee" };
  if (nt === "AF" || tags.includes("part-of-af")) return { component: "rent", kind: "component" };
  if (nt === "CF") return { component: "cleaning_fee", kind: "component" };
  if (/security\s*deposit/i.test(title)) return { component: "security_deposit", kind: "deposit" };
  if (nt === "ARC" || /resolution/i.test(title)) return { component: "ota_resolution_adjustment", kind: "adjustment" };
  if (/pet/i.test(title)) return { component: "pet_fee", kind: "component" };
  if (/inspection/i.test(title) && /management/i.test(title)) return { component: "inspection_management_fee", kind: "component" };
  if (/inspection/i.test(title)) return { component: "inspection_fee", kind: "component" };
  if (/management/i.test(title)) return { component: "guest_management_fee", kind: "component" };
  if (/insurance/i.test(title)) return { component: "insurance_fee", kind: "component" };
  if (nt === "EPF" || /extra\s*(person|guest)/i.test(title)) return { component: "rent", kind: "component" };
  return { component: `other_fee:${slug(title || nt)}`, kind: "component" };
}

function dateOnly(localized: unknown, iso: unknown): string | null {
  if (typeof localized === "string" && /^\d{4}-\d{2}-\d{2}$/.test(localized)) return localized;
  if (typeof iso === "string") return iso.slice(0, 10);
  return null;
}

export function mapReservation(r: any): MappedReservation {
  const money = r.money ?? {};
  const currency = String(money.currency ?? "USD");
  const issues: MappedReservation["issues"] = [];
  const lines: ComponentLine[] = [];
  const components: Record<string, bigint> = {};
  let otaHostFee = 0n;
  let taxes = 0n;
  let itemsTotal = 0n;

  for (const i of money.invoiceItems ?? []) {
    const { amountMinor, rounded } = jsonNumberToMinor(Number(i.amount ?? 0), currency);
    if (rounded) issues.push({ kind: "guesty_amount_rounded", severity: "LOW", title: `Invoice item "${i.title}" had more than 2 decimals`, detail: { amount: i.amount } });
    itemsTotal += amountMinor;
    const c = classifyInvoiceItem(i);
    lines.push({ component: c.component, amountMinor, sourceField: `invoiceItems[${i.normalType ?? i.type}]`, title: i.title });
    if (c.kind === "ota_fee") otaHostFee += -amountMinor;
    else if (c.kind === "tax") taxes += amountMinor;
    else components[c.component] = (components[c.component] ?? 0n) + amountMinor;
    if (c.kind === "deposit") issues.push({ kind: "security_deposit_in_invoice", severity: "MEDIUM", title: "Security deposit is billed as a reservation fee; it should be held as a deposit, not revenue" });
    if (c.kind === "adjustment") issues.push({ kind: "ota_resolution_adjustment", severity: "LOW", title: `Manual "${i.title}" item on the reservation needs review` });
    if (c.component.startsWith("other_fee:")) issues.push({ kind: "unknown_fee_type", severity: "LOW", title: `Unrecognised fee "${i.title}"; who it belongs to must be set` });
  }

  const expectedPayout = jsonNumberToMinor(Number(money.hostPayout ?? 0), currency).amountMinor;
  if (itemsTotal !== expectedPayout) {
    issues.push({ kind: "guesty_payout_does_not_tie", severity: "HIGH", title: "Invoice items do not add up to the host payout",
      detail: { itemsTotal: itemsTotal.toString(), hostPayout: expectedPayout.toString() } });
  }
  for (const [k, v] of Object.entries(components)) if (v === 0n) delete components[k];

  return {
    reservationId: String(r._id),
    listingId: String(r.listingId ?? money.listingId ?? ""),
    confirmationCode: r.confirmationCode ?? null,
    channel: channelOf(r),
    status: String(r.status ?? "unknown"),
    checkIn: dateOnly(r.checkInDateLocalized, r.checkIn),
    checkOut: dateOnly(r.checkOutDateLocalized, r.checkOut),
    bookedOn: typeof r.createdAt === "string" ? new Date(r.createdAt).toISOString().slice(0, 10) : null,
    nights: typeof r.nightsCount === "number" ? r.nightsCount : null,
    currency,
    components,
    otaHostFee,
    taxesInPayout: taxes,
    expectedPayout,
    lines,
    issues,
    settingsSnapshot: money.settingsSnapshot ?? null,
  };
}
