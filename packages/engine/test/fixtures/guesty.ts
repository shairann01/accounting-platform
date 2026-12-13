/** Synthetic Guesty payloads in the shape verified on Lumina's account (2026-12-11). Not real data. */
export const listingA = {
  _id: "L-A", nickname: "Ocean Dr", title: "Sunny Beach House", active: true, isListed: true, timezone: "America/Los_Angeles",
  tags: ["lumina-os-11111111-2222-3333-4444-555555555555"], owners: ["O-1"], createdAt: "2025-01-15T10:00:00Z",
  address: { full: "12 Ocean Dr, Somewhere, CA 90000, USA", city: "Somewhere", state: "California", country: "United States" },
};
export const listingB = { _id: "L-B", nickname: "Desert Loft", title: "Desert Loft", active: true, isListed: true, timezone: "America/Phoenix", tags: [], owners: [], createdAt: "2025-03-01T00:00:00Z" };
export const listingC = { _id: "L-C", nickname: "Twin Pines", title: "Twin Pines", active: false, isListed: false, timezone: "America/Denver", tags: [], owners: ["O-1", "O-2"], createdAt: "2025-04-01T00:00:00Z" };
export const owners = [{ _id: "O-1", name: "Owner One", listings: ["L-A", "L-C"] }, { _id: "O-2", name: "Owner Two", listings: ["L-C"] }];

export function airbnbReservation(over: { rent?: number; fee?: number; payout?: number; id?: string; listingId?: string } = {}) {
  const rent = over.rent ?? 2000, fee = over.fee ?? -356.5;
  return {
    _id: over.id ?? "R-1", confirmationCode: "HMTEST01", listingId: over.listingId ?? "L-A", status: "confirmed",
    checkIn: "2026-11-10T23:00:00.000Z", checkOut: "2026-11-14T18:00:00.000Z", checkInDateLocalized: "2026-11-10", checkOutDateLocalized: "2026-11-14",
    nightsCount: 4, source: "airbnb2", integration: { platform: "airbnb2" },
    guest: { fullName: "Should Not Be Stored", email: "x@example.com" },
    money: {
      currency: "USD", hostPayout: over.payout ?? rent + 300 + fee,
      invoiceItems: [
        { title: "Accommodation fare", amount: rent + 100, type: "ACCOMMODATION_FARE", normalType: "AF" },
        { title: "New listing promotion", amount: -100, type: "PROMOTION", normalType: "PRO", tags: ["part-of-af"] },
        { title: "Cleaning fee", amount: 300, type: "CLEANING_FEE", normalType: "CF" },
        { title: "Host channel fee", amount: fee, normalType: "PCM" },
      ],
      settingsSnapshot: { currency: "USD" },
    },
  };
}
