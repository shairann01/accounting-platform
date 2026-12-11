import { GuestyClient, LISTING_FIELDS, RESERVATION_FIELDS, stripPersonalData } from "./client.js";
import type { GuestySource } from "./sync.js";

/**
 * Live Guesty source (GET only). Reservations: everything checking out on or after `since`, all statuses,
 * so cancellations and modifications are captured, not only upcoming stays.
 */
export function liveGuestySource(client = new GuestyClient(), since = "2025-01-01"): GuestySource {
  return {
    async *listings() {
      for await (const l of client.paginate("/v1/listings", { fields: LISTING_FIELDS })) yield stripPersonalData(l);
    },
    async *reservations() {
      const filters = JSON.stringify([{ field: "checkOut", operator: "$gte", value: since }]);
      for await (const r of client.paginate("/v1/reservations", { fields: RESERVATION_FIELDS, filters, sort: "_id" })) yield stripPersonalData(r);
    },
    async owners() {
      const raw: any = await client.get("/v1/owners");
      const list: any[] = Array.isArray(raw) ? raw : raw.results ?? [];
      // Keep only the id, display name and linked listings; contact details are never stored.
      return list.map((o) => ({
        _id: String(o._id),
        name: String(o.fullName ?? [o.firstName, o.lastName].filter(Boolean).join(" ")).trim(),
        listings: Array.isArray(o.listings) ? o.listings.map(String) : [],
      }));
    },
  };
}
