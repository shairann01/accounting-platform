import Link from "next/link";
import type { ReactNode } from "react";

export default function MainLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <header>
        <strong>Lumina Books</strong>
        <Link href="/properties">Properties</Link>
        <Link href="/payouts">Payouts</Link>
        <Link href="/bank">Bank</Link>
        <Link href="/problems">Problems</Link>
        <Link href="/books">Books</Link>
        <Link href="/opening">Starting balances</Link>
        <span className="muted" style={{ marginLeft: "auto" }}>Read-only from Guesty, Airbnb and the bank · no money moves from here</span>
        <form action="/api/logout" method="post"><button className="linkish" type="submit">Sign out</button></form>
      </header>
      <main>{children}</main>
    </>
  );
}
