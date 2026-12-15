import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { api, apiUrl, setToken, getToken } from '../api.js';

const AuthCtx = createContext(null);
export const useAuth = () => useContext(AuthCtx);

function Login({ onLogin, onDone, sso, initialError }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState(initialError || null);
  const [busy, setBusy] = useState(false);
  const [welcome, setWelcome] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const r = await onLogin(username, password);
      setWelcome(r);
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      setTimeout(() => onDone(r), reduce ? 200 : 1900);
    } catch (e2) { setErr(e2.message); setBusy(false); }
  };

  if (welcome) {
    return (
      <div className="login-wrap">
        <div className="welcome">
          <div className="welcome-ring">
            <svg viewBox="0 0 52 52" width="84" height="84" aria-hidden="true">
              <circle className="ring-bg" cx="26" cy="26" r="23" />
              <circle className="ring-fg" cx="26" cy="26" r="23" />
              <path className="ring-check" d="M15 27l8 8 14-17" />
            </svg>
            <span className="logo welcome-logo">⬡</span>
          </div>
          <div className="welcome-title">Willkommen zurück</div>
          <div className="welcome-user">{welcome.user?.username || username}</div>
          <div className="welcome-sub">Dashboard wird geladen …</div>
        </div>
      </div>
    );
  }

  return (
    <div className="login-wrap">
      <form className="card login-card" style={{ width: 340 }} onSubmit={submit}>
        <div className="brand" style={{ justifyContent: 'center', paddingBottom: 20 }}>
          <span className="logo">⬡</span><span>Swarm Dashboard</span>
        </div>
        <div className="field">
          <label>Benutzername</label>
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
        </div>
        <div className="field">
          <label>Passwort</label>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        {err && <div className="toast err" style={{ position: 'static', marginBottom: 12 }}>{err}</div>}
        <button className="btn primary" style={{ width: '100%' }} disabled={busy}>
          {busy ? 'Anmelden…' : 'Anmelden'}
        </button>
        {sso?.enabled && (
          <>
            <div className="login-or"><span>oder</span></div>
            <a className="btn login-sso" href={apiUrl('/auth/oidc/login')}>
              <span aria-hidden="true">🔐</span> Anmelden mit {sso.label}
            </a>
          </>
        )}
      </form>
    </div>
  );
}
export function AuthProvider({ children }) {
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [user, setUser] = useState(null);
  const [entered, setEntered] = useState(false);
  const [sso, setSso] = useState(null);
  const [ssoError, setSsoError] = useState(null);

  const bootstrap = useCallback(async () => {
    try {
      // Rückkehr vom Identity Provider: Ticket gegen die Sitzung tauschen oder Fehler anzeigen.
      const qs = new URLSearchParams(window.location.search);
      const ticket = qs.get('sso');
      const ssoErr = qs.get('sso_error');
      if (ticket || ssoErr) window.history.replaceState(null, '', window.location.pathname + window.location.hash);
      if (ssoErr) setSsoError(ssoErr);
      if (ticket) {
        try { const r = await api.post('/auth/oidc/ticket', { ticket }); setToken(r.token); setEntered(true); }
        catch (e) { setSsoError(e.message); }
      }
      const st = await api.get('/auth/status');
      setSso(st.sso || null);
      setEnabled(st.enabled);
      if (st.enabled && getToken()) {
        try { const me = await api.get('/auth/me'); setUser(me.user); }
        catch { setUser(null); }
      } else {
        setUser(null);
      }
    } catch { setEnabled(false); }
    finally { setReady(true); }
  }, []);

  useEffect(() => { bootstrap(); }, [bootstrap]);

  useEffect(() => {
    const onUnauth = () => setUser(null);
    window.addEventListener('swarmdash-unauth', onUnauth);
    return () => window.removeEventListener('swarmdash-unauth', onUnauth);
  }, []);

  const login = useCallback((username, password) => api.post('/auth/login', { username, password }), []);
  const finishLogin = useCallback((r) => {
    setToken(r.token);
    setEntered(true);
    setUser(r.user);
  }, []);

  const logout = useCallback(async () => {
    const viaSso = user?.via === 'sso';
    api.post('/auth/logout').catch(() => {});
    setToken(null);
    setEntered(false);
    setUser(null);
    if (viaSso) { // auch die Sitzung beim Identity Provider beenden
      try { const r = await api.get('/auth/oidc/logout-url'); if (r.url) window.location.assign(r.url); } catch { /* lokal abgemeldet */ }
    }
  }, [user]);

  const value = { enabled, user, login, logout, refresh: bootstrap };

  if (!ready) return <div className="spinner" style={{ marginTop: '20vh' }}>Lade…</div>;
  if (enabled && !user) return <AuthCtx.Provider value={value}><Login onLogin={login} onDone={finishLogin} sso={sso} initialError={ssoError} /></AuthCtx.Provider>;
  return <AuthCtx.Provider value={value}>{entered ? <div className="app-enter">{children}</div> : children}</AuthCtx.Provider>;
}
