import { inTenant, maybeTenantId } from "../../lib/db";
import { userForSetupToken } from "@lumina/engine/auth/users";

export const metadata = { title: "Set your password · Lumina Ledger", referrer: "no-referrer" };
export const dynamic = "force-dynamic";

type Search = Promise<{ t?: string; error?: string }>;

export default async function WelcomePage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const token = String(sp.t ?? "").slice(0, 80);
  const u = token && (await maybeTenantId()) ? await inTenant((tx, t) => userForSetupToken(tx, t, token)) : null;
  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand">
          <span className="login-logo" aria-hidden>L</span>
          <div>
            <div className="login-title">Lumina Ledger</div>
            <div className="login-tag">Trust and owner accounting</div>
          </div>
        </div>
        {!u ? (<>
          <h1 className="login-h1">This link doesn&apos;t work anymore</h1>
          <p>Setup links work once and last 7 days. Ask the person who sent it to make you a new one on the Team page.</p>
          <p className="login-foot"><a href="/login">Go to sign in</a></p>
        </>) : (<>
          <h1 className="login-h1">Welcome, {u.display_name.split(" ")[0]}</h1>
          <p style={{ marginTop: -6, marginBottom: 18, color: "var(--muted)", fontSize: 14 }}>
            Choose your own password. Your username is <b style={{ color: "var(--ink)" }}>{u.username}</b>. Nobody else will see your password, not even the person who invited you.
          </p>
          {sp.error ? <div className="login-alert" role="alert">{String(sp.error).slice(0, 200)}</div> : null}
          <form action="/api/welcome" method="post" className="login-form">
            <input type="hidden" name="t" value={token} />
            <input type="hidden" name="username" value={u.username} autoComplete="username" />
            <label>
              <span>New password (at least 10 characters)</span>
              <input name="password" type="password" autoComplete="new-password" minLength={10} required autoFocus />
            </label>
            <label>
              <span>Type it again</span>
              <input name="password2" type="password" autoComplete="new-password" minLength={10} required />
            </label>
            <button type="submit" className="login-btn">Save password and sign in</button>
          </form>
          <p className="login-foot">A short phrase works well, like three words you&apos;ll remember.</p>
        </>)}
      </div>
    </div>
  );
}
