import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { Badge, Copy, useToast, ago } from './ui.jsx';
import { askConfirm } from './ConfirmModal.jsx';

const ROLE_HELP = {
  viewer: 'nur lesen (Auswertungen, Fragen zum Cluster)',
  operator: 'Services, Stacks, Container ändern',
  admin: 'zusätzlich Einstellungen, PKI, Endpoints',
};
const roleKind = (r) => (r === 'admin' ? 'info' : r === 'operator' ? 'warn' : 'muted');
const DAYS = [[7, '7 Tage'], [30, '30 Tage'], [90, '90 Tage'], [365, '1 Jahr'], [null, 'unbegrenzt']];

/** API-Tokens für KI-Agenten und Automatisierung – Einstellungen → Authentifizierung. */
export default function ApiTokens() {
  const toast = useToast();
  const [list, setList] = useState(null);
  const [auth, setAuth] = useState(null);
  const [form, setForm] = useState({ name: '', role: 'viewer', days: 30 });
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);

  const load = useCallback(async () => {
    try { setList(await api.get('/auth/tokens')); } catch { setList(null); }
    try { setAuth(await api.get('/auth/status')); } catch { /* ignorieren */ }
  }, []);
  useEffect(() => { load(); }, [load]);

  if (list === null) return null;

  const create = async () => {
    if (!form.name.trim()) { toast('Name erforderlich', 'err'); return; }
    setBusy(true);
    try {
      const r = await api.post('/auth/tokens', { name: form.name.trim(), role: form.role, expiresInDays: form.days });
      setCreated(r); setForm({ ...form, name: '' }); await load();
    } catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  };

  const revoke = async (t) => {
    if (!await askConfirm(`Token „${t.name}“ widerrufen?\n\nAnwendungen, die es nutzen, verlieren sofort den Zugriff.`)) return;
    setBusy(true);
    try { await api.del(`/auth/tokens/${t.id}`); toast('Token widerrufen'); await load(); }
    catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  };

  const origin = `${window.location.origin}${(window.__BASE_PREFIX__ || '')}`;
  const example = created ? `curl -H "Authorization: Bearer ${created.token}" ${origin}/api/nodes` : '';

  return (
    <div className="card section" style={{ marginTop: 18 }}>
      <h2>API-Tokens für KI &amp; Automatisierung</h2>
      <div className="desc">
        Zugriff für KI-Agenten, Skripte und Werkzeuge ohne Benutzeranmeldung. Jedes Token hat eine Rolle und eine Laufzeit und lässt sich jederzeit widerrufen.
        Aktionen erscheinen im Audit-Log als <span className="mono">token:&lt;Name&gt;</span>. Tokens können keine Benutzer, Tokens oder SSO-Einstellungen verwalten.
      </div>
      {auth && !auth.enabled && (
        <div className="banner" style={{ marginBottom: 10 }}>Die Authentifizierung ist aus. Tokens wirken erst, wenn sie oben aktiviert wird. Bis dahin ist die API ohnehin offen.</div>
      )}

      {created && (
        <div className="card" style={{ marginBottom: 12, borderColor: 'var(--green)' }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>Token „{created.name}“ erstellt – wird nur jetzt angezeigt</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="mono" style={{ overflowWrap: 'anywhere' }}>{created.token}</span><Copy text={created.token} label="Kopieren" />
          </div>
          <div className="help" style={{ marginTop: 8 }}>Beispiel:</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <pre className="mono" style={{ fontSize: 11.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '4px 0 0', flex: 1 }}>{example}</pre><Copy text={example} />
          </div>
          <div className="help" style={{ marginTop: 6 }}>
            Eine Übersicht aller Endpunkte mit Mindestrolle liefert <span className="mono">GET {origin}/api/catalog</span> (für KI-Agenten als Werkzeugbeschreibung gedacht).
          </div>
          <button className="btn sm" style={{ marginTop: 8 }} onClick={() => setCreated(null)}>Ausblenden</button>
        </div>
      )}

      {list.length === 0
        ? <div className="empty" style={{ padding: 16 }}>Noch keine Tokens.</div>
        : (
          <table style={{ marginTop: 4 }}>
            <thead><tr><th>Name</th><th>Rolle</th><th>Läuft ab</th><th>Zuletzt genutzt</th><th>Aufrufe</th><th>Aktion</th></tr></thead>
            <tbody>
              {list.map((t) => (
                <tr key={t.id}>
                  <td><div style={{ fontWeight: 600 }}>{t.name}</div><div className="mono help" style={{ fontSize: 11 }}>{t.prefix}…</div></td>
                  <td><Badge kind={roleKind(t.role)}>{t.role}</Badge></td>
                  <td>{t.expired ? <Badge kind="err">abgelaufen</Badge> : t.expiresAt ? new Date(t.expiresAt).toLocaleDateString('de-DE') : <span className="help">nie</span>}</td>
                  <td>{t.lastUsedAt ? <span>{ago(t.lastUsedAt)}{t.lastUsedIp ? <span className="help mono" style={{ fontSize: 11 }}> · {t.lastUsedIp}</span> : null}</span> : <span className="help">noch nie</span>}</td>
                  <td>{t.uses || 0}</td>
                  <td><button className="btn sm danger" disabled={busy} onClick={() => revoke(t)}>Widerrufen</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

      <div className="form-grid" style={{ marginTop: 14 }}>
        <div className="field"><label>Name</label>
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="z. B. copilot-lesen" /></div>
        <div className="field"><label>Rolle</label>
          <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            {Object.keys(ROLE_HELP).map((r) => <option key={r} value={r}>{r} – {ROLE_HELP[r]}</option>)}
          </select></div>
        <div className="field"><label>Laufzeit</label>
          <select value={String(form.days)} onChange={(e) => setForm({ ...form, days: e.target.value === 'null' ? null : Number(e.target.value) })}>
            {DAYS.map(([d, l]) => <option key={String(d)} value={String(d)}>{l}</option>)}
          </select></div>
        <div className="field" style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button className="btn primary" disabled={busy} onClick={create}>Token erstellen</button>
        </div>
      </div>
      <div className="help">Empfehlung für KI-Agenten: Rolle <b>viewer</b> für Auswertungen, <b>operator</b> nur, wenn der Agent Änderungen vornehmen soll, und eine kurze Laufzeit.</div>
    </div>
  );
}
