"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

export function NavItem({ href, icon, label, count, hot, also = [] }: { href: string; icon: ReactNode; label: string; count?: number | null; hot?: boolean; also?: string[] }) {
  const path = usePathname();
  const hit = (h: string) => (h === "/" ? path === "/" : path === h || path.startsWith(h + "/"));
  const on = hit(href) || also.some(hit);
  return (
    <Link href={href} className={`nav-item${on ? " on" : ""}`} aria-current={on ? "page" : undefined}>
      {icon}<span>{label}</span>
      {count ? <span className={`count${hot ? " hot" : ""}`}>{count}</span> : null}
    </Link>
  );
}
