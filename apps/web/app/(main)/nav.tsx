"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

export function NavItem({ href, icon, label, count, hot }: { href: string; icon: ReactNode; label: string; count?: number | null; hot?: boolean }) {
  const path = usePathname();
  const on = href === "/" ? path === "/" : path === href || path.startsWith(href + "/");
  return (
    <Link href={href} className={`nav-item${on ? " on" : ""}`} aria-current={on ? "page" : undefined}>
      {icon}<span>{label}</span>
      {count ? <span className={`count${hot ? " hot" : ""}`}>{count}</span> : null}
    </Link>
  );
}
