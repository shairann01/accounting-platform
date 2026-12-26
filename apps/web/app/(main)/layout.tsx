import type { ReactNode } from "react";
import Link from "next/link";
import { shellCounts } from "@/lib/queries";
import { Icon } from "@/components/icons";
import { NavItem } from "./nav";
import { redirect } from "next/navigation";
import { me } from "@/lib/me";
import { spendCounts } from "@/lib/spend";
import { payablesCounts } from "@/lib/payables";
import { initials } from "@/components/ui";

export default async function MainLayout({ children }: { children: ReactNode }) {
  const m = await me();
  if (!m) redirect("/login?expired=1");
  const c = await shellCounts();
  const sc = await spendCounts();
  const pc = await payablesCounts();
  const shown = m.kind === "user" ? m.name : "Shared sign-in";
  return (
    <div className="shell">
      <nav className="rail" aria-label="Main">
        <Link href="/" className="wordmark" aria-label="Lumina Ledger home">
          <span className="wm-name">Lumina</span><span className="wm-bar" aria-hidden="true" /><span className="wm-sub">LEDGER</span>
        </Link>

        <form action="/search" className="rail-search" role="search"><input name="q" placeholder="Search…" aria-label="Search everything" /></form>
        <div className="nav-label">Run the month</div>
        <NavItem href="/" icon={<Icon.today />} label="Today" />
        <NavItem href="/reconcile" icon={<Icon.reconcile />} label="Reconcile" count={c.inbox} hot={c.inbox > 0} also={["/problems", "/reconcile/lines"]} />
        <NavItem href="/rules" icon={<Icon.scale />} label="Rules" />
        <NavItem href="/payouts" icon={<Icon.payouts />} label="Payouts" />
        <NavItem href="/pay" icon={<Icon.payouts />} label="Send payments" />
        <NavItem href="/statements" icon={<Icon.statements />} label="Statements" />
        <NavItem href="/deposits" icon={<Icon.deposits />} label="Deposits" />
        <NavItem href="/refunds" icon={<Icon.reconcile />} label="Refunds" />
        <NavItem href="/owners" icon={<Icon.owner />} label="Owners" />
        <div className="nav-gap" />

        <div className="nav-label">Spending</div>
        <NavItem href="/expenses" icon={<Icon.receipt />} label="Expenses" count={sc.toDo} also={["/charges"]} />
        <NavItem href="/bills" icon={<Icon.statements />} label="Bills" count={pc.bills} hot={pc.bills > 0} />
        <NavItem href="/reimbursements" icon={<Icon.payouts />} label="Reimbursements" />
        <NavItem href="/cleaning" icon={<Icon.homes />} label="Cleaner pay" />
        <NavItem href="/work-orders" icon={<Icon.wrench />} label="Work orders" />
        <NavItem href="/inventory" icon={<Icon.deposits />} label="Inventory" />
        <NavItem href="/cohost-invoices" icon={<Icon.reports />} label="Co-host invoices" />
        <NavItem href="/owner-check" icon={<Icon.scale />} label="Owner billing check" />
        <NavItem href="/vendors" icon={<Icon.owner />} label="Vendors" />
        <div className="nav-gap" />

        <div className="nav-label">Books</div>
        <NavItem href="/books" icon={<Icon.books />} label="Ledger" />
        <NavItem href="/bank" icon={<Icon.bank />} label="Bank & cards" />
        <NavItem href="/taxes" icon={<Icon.taxes />} label="Taxes & 1099" />
        <NavItem href="/reports" icon={<Icon.reports />} label="Reports" />
        <NavItem href="/ask" icon={<Icon.ask />} label="Ask Ledger" />
        <div className="nav-gap" />

        <div className="nav-label">Homes</div>
        <div className="nav-more">
          <NavItem href="/properties" icon={<Icon.homes />} label="All homes" count={c.homes} />
          <NavItem href="/stays" icon={<Icon.clock />} label="Stays" />
          <NavItem href="/opening" icon={<Icon.start />} label="Starting balances" />
          <NavItem href="/team" icon={<Icon.owner />} label="Team" />
        </div>

        <div className="rail-foot">
          <div className="rail-user">
            <span className="avatar" aria-hidden="true">{m.kind === "user" ? initials(m.name) : "L"}</span>
            <div><b>{shown}</b><span>{m.kind === "user" ? (m.role === "ADMIN" ? "Admin · Lumina Holdings" : "Lumina Holdings") : <a href="/team">Get your own sign-in</a>}</span></div>
          </div>
          <form action="/api/logout" method="post"><button className="linkish" type="submit">Sign out</button></form>
        </div>
      </nav>
      <div className="content"><main className="page">{children}</main></div>
    </div>
  );
}
