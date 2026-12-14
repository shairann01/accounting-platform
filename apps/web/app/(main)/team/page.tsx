import { redirect } from "next/navigation";
import { inTenant, maybeTenantId } from "@/lib/db";
import { me } from "@/lib/me";
import { ensureConfiguredTeam } from "@/lib/team";
import { listUsers } from "@lumina/engine/auth/users";
import { WaitingForGuesty, initials } from "@/components/ui";
import { ActionNote, LedgerHeader, Panel } from "@/components/ledger-ui";
import { addPersonAction, changeMyPasswordAction, turnOffAction } from "./actions";
import { LinkMaker } from "./link-maker";

export const dynamic = "force-dynamic";

const when = (d: Date | string | null) => d ? new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Phoenix" }) : "";

export default async function TeamPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const sp = await searchParams;
  const m = await me();
  if (!m) redirect("/login?expired=1");
  if (!(await maybeTenantId())) return (<><LedgerHeader eyebrow="Team" title="Who can sign in." /><WaitingForGuesty /></>);
  await ensureConfiguredTeam();
  const people = await inTenant((tx, t) => listUsers(tx, t));
  const isAdmin = m.role === "ADMIN";
  return (<>
    <LedgerHeader eyebrow="Team" title="Who can sign in."
      sub={<>Everyone has their own sign-in, so approvals, fixes and sorted bank lines show who did them. To add someone, make them a setup link and send it; they choose their own password. Turning someone off signs them out everywhere.</>} />
    <ActionNote msg={sp.msg} />
    {m.kind === "shared" ? (
      <div className="notice warn" role="status" style={{ marginBottom: 16 }}>
        You&apos;re on the shared team sign-in. Make yourself a setup link below (next to your name) and use your own sign-in from now on, so your decisions carry your name.
      </div>
    ) : null}

    <Panel title="People" right={`${people.filter((p) => !p.disabled_at).length} active`}>
      <table className="lt">
        <thead><tr><th style={{ textAlign: "left" }}>Person</th><th style={{ textAlign: "left" }}>Username</th><th style={{ textAlign: "left" }}>Role</th><th style={{ textAlign: "left" }}>Status</th>{isAdmin ? <th /> : null}</tr></thead>
        <tbody>
          {people.map((p) => {
            const self = m.kind === "user" && m.id === p.id;
            const status = p.disabled_at ? <span className="pill bad">Turned off</span>
              : p.has_password ? <span className="pill ok">Active{p.last_sign_in_at ? ` · last in ${when(p.last_sign_in_at)}` : ""}</span>
              : p.setup_expires_at && new Date(p.setup_expires_at) > new Date() ? <span className="pill warn">Link sent, waiting for them</span>
              : <span className="pill">Needs a setup link</span>;
            return (
              <tr key={p.id}>
                <td><div style={{ display: "flex", alignItems: "center", gap: 10 }}><span className="avatar" aria-hidden="true">{initials(p.display_name)}</span><b>{p.display_name}</b>{self ? <span className="soft">(you)</span> : null}</div></td>
                <td className="soft">{p.username}</td>
                <td>{p.role === "ADMIN" ? "Admin" : "Team member"}</td>
                <td>{status}</td>
                {isAdmin ? (
                  <td style={{ textAlign: "right" }}>
                    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "flex-start", flexWrap: "wrap" }}>
                      {!p.disabled_at ? <LinkMaker userId={p.id} label={p.has_password ? "Reset password link" : "Make setup link"} /> : null}
                      {!self ? (
                        <form action={turnOffAction}>
                          <input type="hidden" name="user" value={p.id} />
                          <input type="hidden" name="off" value={p.disabled_at ? "0" : "1"} />
                          <button className="btn-line" type="submit">{p.disabled_at ? "Turn back on" : "Turn off"}</button>
                        </form>
                      ) : null}
                    </div>
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="soft" style={{ fontSize: 12.5, marginTop: 10 }}>Admins can add people and make setup links. Team members can do everything else in Ledger. Nothing here moves money.</p>
    </Panel>

    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 18, marginTop: 18 }}>
      {isAdmin ? (
        <Panel title="Add a person">
          <form action={addPersonAction} className="sel-row" style={{ alignItems: "flex-end" }}>
            <label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Name</span><input name="name" placeholder="Full name" required /></label>
            <label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Username</span><input name="username" placeholder="like ramya" required pattern="[A-Za-z0-9_\-]{2,30}" style={{ width: 130 }} /></label>
            <label style={{ display: "grid", gap: 4 }}><span className="soft" style={{ fontSize: 12.5 }}>Role</span>
              <select name="role" defaultValue="MEMBER"><option value="MEMBER">Team member</option><option value="ADMIN">Admin</option></select></label>
            <button className="btn-dark" type="submit">Add</button>
          </form>
        </Panel>
      ) : null}
      {m.kind === "user" ? (
        <Panel title="Change my password">
          <form action={changeMyPasswordAction} className="sel-row" style={{ alignItems: "flex-end" }}>
            <input type="hidden" name="username" value={m.username} autoComplete="username" />
            <input name="current" type="password" placeholder="Current password" autoComplete="current-password" required />
            <input name="next" type="password" placeholder="New password" autoComplete="new-password" minLength={10} required />
            <input name="next2" type="password" placeholder="New password again" autoComplete="new-password" minLength={10} required />
            <button className="btn-dark" type="submit">Change</button>
          </form>
        </Panel>
      ) : null}
    </div>
  </>);
}
