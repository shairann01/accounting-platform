import { safeNextPath } from "../../lib/session";

export const metadata = { title: "Sign in · Lumina Books" };

type Search = Promise<{ error?: string; next?: string; signedout?: string; expired?: string }>;

export default async function LoginPage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const next = safeNextPath(sp.next);
  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand">
          <span className="login-logo" aria-hidden>L</span>
          <div>
            <div className="login-title">Lumina Books</div>
            <div className="login-tag">Trust and owner accounting</div>
          </div>
        </div>
        <h1 className="login-h1">Sign in</h1>
        {sp.error ? <div className="login-alert" role="alert">That username or password didn&apos;t match. Check for caps lock and try again.</div> : null}
        {sp.signedout ? <div className="login-note">You&apos;re signed out.</div> : null}
        {sp.expired ? <div className="login-note">Please sign in again.</div> : null}
        <form action="/api/login" method="post" className="login-form">
          <input type="hidden" name="next" value={next} />
          <label>
            <span>Username</span>
            <input name="username" type="text" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required autoFocus />
          </label>
          <label>
            <span>Password</span>
            <input name="password" type="password" autoComplete="current-password" required />
          </label>
          <button type="submit" className="login-btn">Sign in</button>
        </form>
        <p className="login-foot">For the Lumina team only. Use your own username (like ramya) and the password you chose from your setup link. You&apos;ll stay signed in on this device for 14 days.</p>
      </div>
    </div>
  );
}
