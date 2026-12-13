import "./globals.css";
import Link from "next/link";
import type { ReactNode } from "react";

export const metadata = { title: "Lumina Books" };
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <strong>Lumina Books</strong>
          <Link href="/properties">Properties</Link>
          <Link href="/payouts">Payouts</Link>
          <Link href="/bank">Bank</Link>
          <Link href="/problems">Problems</Link>
          <Link href="/books">Books</Link>
          <Link href="/opening">Starting balances</Link>
          <span className="muted" style={{ marginLeft: "auto" }}>Read-only from Guesty, Airbnb and the bank · no money moves from here</span>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
