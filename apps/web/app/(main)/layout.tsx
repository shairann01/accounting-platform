import type { ReactNode } from "react";
import { shellCounts } from "@/lib/queries";
import { Icon } from "@/components/icons";
import { NavItem } from "./nav";

export default async function MainLayout({ children }: { children: ReactNode }) {
  const c = await shellCounts();
  return (
    <div className="shell">
      <nav className="rail" aria-label="Main">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">L</span>
          <div><div className="brand-name">Lumina Books</div><div className="brand-sub">Lumina Holdings</div></div>
        </div>
        <div className="books-tags"><span className="pill trust">Trust</span><span className="pill oper">Operating</span></div>
        <form className="rail-search" role="search" action="/properties"><input type="search" name="q" placeholder="Find a home" aria-label="Find a home" /></form>

        <div className="nav-label">Work</div>
        <NavItem href="/" icon={<Icon.today />} label="Today" />
        <NavItem href="/problems" icon={<Icon.inbox />} label="Inbox" count={c.inbox} hot={c.inbox > 0} />
        <NavItem href="/payouts" icon={<Icon.payouts />} label="Payouts" />
        <NavItem href="/bank" icon={<Icon.bank />} label="Bank" />

        <div className="nav-label">Portfolio</div>
        <NavItem href="/properties" icon={<Icon.homes />} label="Properties" count={c.homes} />
        <NavItem href="/owners" icon={<Icon.owners />} label="Owners" count={c.owners} />
        <NavItem href="/stays" icon={<Icon.clock />} label="Stays" />

        <div className="nav-label">Books</div>
        <NavItem href="/books" icon={<Icon.books />} label="Ledger" />
        <NavItem href="/opening" icon={<Icon.start />} label="Starting balances" />

        <div className="rail-foot">
          <span>Read-only from Guesty, Airbnb and the bank. No money moves from here.</span>
          <form action="/api/logout" method="post"><button className="linkish" type="submit">Sign out</button></form>
        </div>
      </nav>
      <div className="content"><main className="page">{children}</main></div>
    </div>
  );
}
