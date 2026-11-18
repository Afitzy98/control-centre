import { useState, type FormEvent } from 'react';
import { api } from '../api';

export function Login({ tokenLogin, onLogin }: { tokenLogin: boolean; onLogin: () => void }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/login', { body: { token: token.trim() } });
      onLogin();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!tokenLogin) {
    return (
      <div className="login">
        <form>
          <img src="/icon.svg" alt="" width={64} height={64} className="login-icon" />
          <h1>Control centre</h1>
          <p className="muted">Open this through Tailscale, at your computer's .ts.net address, while signed in to a login listed in TAILSCALE_USERS.</p>
        </form>
      </div>
    );
  }

  return (
    <div className="login">
      <form onSubmit={submit}>
        <img src="/icon.svg" alt="" width={64} height={64} className="login-icon" />
        <h1>Control centre</h1>
        <p className="muted">Enter the token from your .env file. This device stays logged in for 90 days.</p>
        <input
          type="password"
          autoComplete="current-password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Token"
          aria-label="Token"
          autoFocus
        />
        {error && <p className="error-text">{error}</p>}
        <button className="btn btn-primary btn-block" disabled={busy || !token.trim()}>
          Log in
        </button>
      </form>
    </div>
  );
}
