import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { Badge, Copy, useToast } from './ui.jsx';

/** Single Sign-on per OpenID Connect (z. B. ForestDir) – Einstellungen → Authentifizierung. */
import { askConfirm } from './ConfirmModal.jsx';
export default function SsoSettings() {
  const toast = useToast();
  const [cfg, setCfg] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState('');
  const [test, setTest] = useState(null);

  const load = useCallback(async () => {
    try {
      const c = await api.get('/auth/oidc/admin');
      setCfg(c);
      setForm((f) => f || {
        issuer: c.issuer, clientId: c.clientId, clientSecret: '', redirectUri: c.redirectUri, groupsClaim: c.groupsClaim,
        roleMap: c.roleMap, label: c.label, caPem: '', enabled: c.enabled, acceptBearer: c.acceptBearer, bearerAudience: c.bearerAudience,
      });
    } catch { /* nicht berechtigt */ }
  }, []);
  useEffect(() => { load(); }, [load]);

  if (!cfg || !form) return null;
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const save = async (extra = {}) => {
    setBusy('save');
    try {
      const body = { ...form, ...extra };
      if (!body.clientSecret) delete body.clientSecret;
      if (!body.caPem) delete body.caPem;
      const c = await api.put('/auth/oidc/admin', body);
      setCfg({ ...cfg, ...c });
      setForm((f) => ({ ...f, clientSecret: '', caPem: '', enabled: c.enabled }));
      toast(c.enabled ? 'Single Sign-on gespeichert und aktiv' : 'Single Sign-on gespeichert');
      return true;
    } catch (e) { toast(e.message, 'err'); return false; } finally { setBusy(''); }
  };

  const runTest = async () => {
    setBusy('test'); setTest(null);
    try { setTest({ ok: true, ...(await api.post('/auth/oidc/admin/test', {})) }); }
    catch (e) { setTest({ ok: false, error: e.message }); } finally { setBusy(''); }
  };

  const toggle = async (on) => {
    if (on && !cfg.configured && !(form.issuer && form.clientId && (form.clientSecret || cfg.hasSecret))) {
      toast('Bitte zuerst Aussteller, Client-ID und Client-Geheimnis eintragen', 'err'); return;
    }
    const ok = await save({ enabled: on });
    if (!ok) set('enabled', cfg.enabled);
  };

  const removeCa = async () => {
    if (!await askConfirm('Hinterlegtes CA-Zertifikat entfernen?')) return;
    setBusy('save');
    try { const c = await api.put('/auth/oidc/admin', { caPem: '' }); setCfg({ ...cfg, ...c }); toast('CA-Zertifikat entfernt'); }
    catch (e) { toast(e.message, 'err'); } finally { setBusy(''); }
  };

  const redirect = cfg.effectiveRedirectUri;

  return (
    <div className="card section" style={{ marginTop: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <h2 style={{ flex: 1, margin: 0 }}>Single Sign-on</h2>
        <Badge kind={cfg.enabled ? 'ok' : 'muted'}>{cfg.enabled ? 'aktiv' : 'aus'}</Badge>
      </div>
      <div className="desc" style={{ marginTop: 4 }}>
        Anmeldung per OpenID Connect, z. B. über den Identity Provider von ForestDir. Die Rolle ergibt sich aus Gruppen. Lokale Konten bleiben als Notzugang erhalten.
      </div>

      <div className="form-row">
        <div className="rl"><div className="t">SSO-Anmeldung anbieten</div><div className="h">Zeigt auf der Anmeldeseite die Schaltfläche „Anmelden mit {form.label || 'ForestDir'}“.</div></div>
        <label className="switch">
          <input type="checkbox" checked={!!form.enabled} disabled={busy !== ''} onChange={(e) => toggle(e.target.checked)} />
          <span className="slider" />
        </label>
      </div>

      <div className="form-grid" style={{ marginTop: 12 }}>
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <label>Aussteller (Issuer)</label>
          <input value={form.issuer} onChange={(e) => set('issuer', e.target.value)} placeholder="https://idp.example/realms/opendir" />
        </div>
        <div className="field"><label>Client-ID</label>
          <input value={form.clientId} onChange={(e) => set('clientId', e.target.value)} placeholder="swarm-dashboard" /></div>
        <div className="field"><label>Client-Geheimnis {cfg.hasSecret && <Badge kind="ok">gespeichert</Badge>}</label>
          <input type="password" autoComplete="new-password" value={form.clientSecret} onChange={(e) => set('clientSecret', e.target.value)} placeholder={cfg.hasSecret ? 'unverändert lassen' : 'Geheimnis des Clients'} /></div>
        <div className="field"><label>Gruppen-Claim</label>
          <input value={form.groupsClaim} onChange={(e) => set('groupsClaim', e.target.value)} placeholder="groups" /></div>
        <div className="field"><label>Beschriftung der Schaltfläche</label>
          <input value={form.label} onChange={(e) => set('label', e.target.value)} placeholder="ForestDir" /></div>
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <label>Rollen aus Gruppen</label>
          <input className="mono" value={form.roleMap} onChange={(e) => set('roleMap', e.target.value)} placeholder={cfg.defaultRoleMap} />
          <div className="help" style={{ marginTop: 4 }}>Format <span className="mono">admin=gruppe1,gruppe2;operator=gruppe3;viewer=gruppe4</span> (höchste Rolle gilt, Groß-/Kleinschreibung egal). Konten ohne passende Gruppe werden abgelehnt.</div>
        </div>
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <label>Rückleitungsadresse (Redirect-URI) im Identity Provider eintragen</label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className="mono" style={{ fontSize: 12.5, overflowWrap: 'anywhere' }}>{redirect}</span><Copy text={redirect} />
          </div>
          <input style={{ marginTop: 6 }} value={form.redirectUri} onChange={(e) => set('redirectUri', e.target.value)} placeholder="Optional: feste Adresse, wenn sie von der automatisch ermittelten abweicht" />
        </div>
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <label>CA-Zertifikat des Identity Providers (PEM) {cfg.hasCa && <><Badge kind="ok">hinterlegt</Badge>{' '}<button className="btn sm" type="button" onClick={removeCa} disabled={busy !== ''}>Entfernen</button></>}</label>
          <textarea rows={3} className="mono" style={{ fontSize: 12 }} value={form.caPem} onChange={(e) => set('caPem', e.target.value)} placeholder={cfg.hasCa ? 'Neues Zertifikat einfügen, um es zu ersetzen' : '-----BEGIN CERTIFICATE-----  (nur nötig bei interner CA)'} />
        </div>
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text)', cursor: 'pointer' }}>
            <input type="checkbox" style={{ width: 'auto' }} checked={!!form.acceptBearer} onChange={(e) => set('acceptBearer', e.target.checked)} />
            Tokens des Identity Providers als Bearer akzeptieren (Maschinenkonten, KI-Agenten)
          </label>
          <div className="help" style={{ marginTop: 4 }}>
            Ein Agent holt sich beim Identity Provider ein Access-Token (z. B. Client-Credentials) und ruft damit die API auf. Das Token wird auf Signatur,
            Aussteller, Ablauf und Zielgruppe geprüft, die Rolle kommt aus den Gruppen wie bei der Anmeldung (das Dienstkonto des Clients muss einer Gruppe
            angehören, und der Client braucht den Gruppen-Claim). ID-Tokens werden abgelehnt, Aktionen erscheinen im Audit-Log als <span className="mono">idp:&lt;Name&gt;</span>.
          </div>
          {form.acceptBearer && (
            <input style={{ marginTop: 6 }} value={form.bearerAudience} onChange={(e) => set('bearerAudience', e.target.value)} placeholder={`Zielgruppe (aud) des Tokens – leer = Client-ID${form.clientId ? ` (${form.clientId})` : ''}`} />
          )}
        </div>
      </div>

      <div className="actions" style={{ alignItems: 'center' }}>
        <button className="btn primary" disabled={busy !== ''} onClick={() => save()}>{busy === 'save' ? 'Speichere …' : 'Speichern'}</button>
        <button className="btn" disabled={busy !== '' || !(cfg.issuer || form.issuer)} onClick={runTest}>{busy === 'test' ? 'Prüfe …' : 'Verbindung prüfen'}</button>
        <span className="help">Vor der Prüfung bitte speichern.</span>
      </div>
      {test && (
        <div className="banner" style={{ marginTop: 10, background: test.ok ? 'rgba(63,185,80,.1)' : undefined, color: test.ok ? 'var(--green)' : undefined }}>
          {test.ok
            ? `Verbindung erfolgreich: ${test.issuer} · ${test.keys} Signaturschlüssel${test.endSession ? ' · Abmeldung beim Identity Provider möglich' : ''}`
            : test.error}
        </div>
      )}

      <details style={{ marginTop: 14 }}>
        <summary className="help" style={{ cursor: 'pointer' }}>Einrichtung in ForestDir</summary>
        <ol className="help" style={{ margin: '8px 0 0 18px', lineHeight: 1.6 }}>
          <li>Unter <b>Single Sign-on → Anwendungen</b> einen OIDC-Client anlegen: vertraulich, Authorization Code mit PKCE, Redirect-URI wie oben.</li>
          <li>Client-ID und Geheimnis hier eintragen, den Aussteller (<span className="mono">…/realms/opendir</span>) und bei interner CA deren Zertifikat.</li>
          <li>Gruppen <span className="mono">swarmdash-admins</span>, <span className="mono">swarmdash-operators</span>, <span className="mono">swarmdash-viewers</span> anlegen und Benutzern zuordnen. Eigene Gruppennamen lassen sich oben zuordnen.</li>
          <li>Benutzer brauchen im Verzeichnis <span className="mono">sso-Activated=TRUE</span>, sonst kann sie der Identity Provider nicht anmelden.</li>
        </ol>
      </details>
    </div>
  );
}
