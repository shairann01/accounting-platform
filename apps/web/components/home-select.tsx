"use client";
import { useRouter } from "next/navigation";

export function HomeSelect({ homes, value, base }: { homes: { id: string; display_name: string }[]; value: string | null; base: string }) {
  const router = useRouter();
  return (
    <select className="select" aria-label="Home" defaultValue={value ?? ""}
      onChange={(e) => router.push(`${base}${base.includes("?") ? "&" : "?"}${e.target.value ? `home=${e.target.value}` : ""}`)}>
      <option value="">All homes</option>
      {homes.map((h) => <option key={h.id} value={h.id}>{h.display_name}</option>)}
    </select>
  );
}
