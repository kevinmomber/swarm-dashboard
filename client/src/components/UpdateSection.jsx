import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Badge, useToast, ago, bytes } from './ui.jsx';
import ConfirmModal from './ConfirmModal.jsx';

const fmt = (s) => (s ? new Date(s).toLocaleString('de-DE') : '–');

export default function UpdateSection({ isAdmin = true }) {
  const toast = useToast();
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState('');
  const [repo, setRepo] = useState('');
  const [token, setToken] = useState('');
  const [dev, setDev] = useState(null);
  const [job, setJob] = useState(null);
  const [lost, setLost] = useState(false);
  const [reg, setReg] = useState(null); // Ergebnis der Registry-Prüfung
  const [ask, setAsk] = useState(null);
  const timer = useRef(null);

  const load = useCallback(async () => {
    try {
      const s = await api.get('/system/update/status');
      setSt(s); setRepo((r) => r || s.repo); setJob(s.job);
      return s;
    } catch (e) { toast(e.message, 'err'); return null; }
  }, [toast]);

  // Fortschritt abfragen; beim Umstellen startet das Dashboard selbst neu und ist kurz nicht erreichbar.
  const watch = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    const tick = async () => {
      try {
        const j = await api.get('/system/update/progress');
        setLost(false); setJob(j);
        if (j.state === 'running') { timer.current = setTimeout(tick, 3000); return; }
        load();
      } catch { setLost(true); timer.current = setTimeout(tick, 4000); }
    };
    timer.current = setTimeout(tick, 1500);
  }, [load]);

  useEffect(() => { load().then((s) => { if (s?.job?.state === 'running') watch(); }); return () => timer.current && clearTimeout(timer.current); }, [load, watch]);

  const run = async (name, fn, ok) => {
    setBusy(name);
    try { const r = await fn(); if (ok) toast(ok); return r; }
    catch (e) { toast(e.message, 'err'); return null; }
    finally { setBusy(''); }
  };

  const check = () => run('check', async () => { await api.post('/system/update/check'); await load(); });
  const saveRepo = () => run('repo', async () => { await api.put('/system/update/repo', { repo }); await load(); }, 'Repository gespeichert');
  const loginToken = () => run('login', async () => { await api.post('/system/update/github/token', { token }); setToken(''); await load(); }, 'Bei GitHub angemeldet');
  const logout = () => setAsk({
    title: 'GitHub-Anmeldung entfernen?',
    text: 'Bei einem privaten Repository ist danach keine Prüfung auf Updates mehr möglich.',
    label: 'Abmelden',
    danger: true,
    onConfirm: () => run('logout', async () => { await api.del('/system/update/github'); setDev(null); await load(); }, 'GitHub-Anmeldung entfernt'),
  });
  const startDevice = () => run('device', async () => {
    const d = await api.post('/system/update/github/device/start');
    setDev(d);
    const poll = async (wait) => {
      await new Promise((r) => setTimeout(r, wait * 1000));
      try {
        const r = await api.post('/system/update/github/device/poll');
        if (r.status === 'pending') return poll(r.interval || d.interval);
        setDev(null);
        if (r.status === 'ok') { toast('Bei GitHub angemeldet'); await load(); }
        else toast(r.status === 'denied' ? 'Die Anmeldung wurde bei GitHub abgelehnt' : 'Der Anmeldecode ist abgelaufen', 'err');
      } catch (e) { setDev(null); toast(e.message, 'err'); }
      return null;
    };
    poll(d.interval);
  });

  const apply = (dryRun) => {
    const l = st?.last;
    if (!l) return;
    setAsk({
      title: dryRun ? `Probelauf für ${l.latest}` : `Auf ${l.latest} aktualisieren?`,
      text: dryRun
        ? 'Das Paket wird geladen und geprüft, aber nichts eingespielt.'
        : [`Das Dashboard wird von ${st.current} auf ${l.latest} aktualisiert.`, 'Das Image wird auf alle Nodes geladen, Agent- und Dashboard-Service werden rollierend neu gestartet. Das Dashboard ist dabei kurz nicht erreichbar.'],
      label: dryRun ? 'Probelauf starten' : 'Jetzt aktualisieren',
      onConfirm: () => run('apply', async () => {
        await api.post('/system/update/apply', { tag: l.latest, dryRun });
        setJob({ state: 'running', kind: 'apply', tag: l.latest, dryRun, step: 'Start', steps: dryRun ? ['Download', 'Prüfung'] : ['Download', 'Prüfung', 'Image laden', 'Dienst aktualisieren'], pct: 0, detail: 'Wird gestartet …', log: [] });
        watch();
      }, dryRun ? 'Probelauf gestartet' : 'Aktualisierung gestartet'),
    });
  };

  const rollback = () => setAsk({
    title: 'Letzte Aktualisierung zurücknehmen?',
    text: `Version ${job?.previous || '?'} wird wieder bereitgestellt.`,
    label: 'Zurücknehmen',
    danger: true,
    onConfirm: () => run('rollback', async () => {
      await api.post('/system/update/rollback');
      setJob({ state: 'running', kind: 'rollback', tag: job?.previous, step: 'Dienst aktualisieren', steps: ['Dienst aktualisieren'], pct: 20, detail: 'Services werden zurückgestellt', log: [] });
      watch();
    }, 'Rücknahme gestartet'),
  });

  const regCheck = () => run('regcheck', async () => setReg(await api.post('/system/check-update')));
  const regUpdate = () => setAsk({
    title: 'Image aus Registry neu laden?',
    text: 'Der Dashboard-Service wird auf das neueste Image aus der Registry aktualisiert und startet dabei neu.',
    label: 'Aktualisieren',
    onConfirm: () => run('regupdate', () => api.post('/system/update'), 'Update angestoßen — der Dienst rollt neu (start-first).'),
  });

  if (!st) return <div className="card section"><h2>Updates</h2><div className="help">Lade…</div></div>;
  const l = st.last;
  const cap = st.capability || {};
  const running = job?.state === 'running';
  const hasJob = job?.state && job.state !== 'idle';
  const stateKind = job?.state === 'ok' ? 'ok' : job?.state === 'failed' ? 'err' : 'warn';
  const stateText = job?.state === 'ok' ? 'abgeschlossen' : job?.state === 'failed' ? 'fehlgeschlagen' : 'läuft';
  const label = job?.kind === 'rollback' ? 'Rücknahme' : job?.dryRun ? 'Probelauf' : 'Aktualisierung';

  return (
    <div className="card section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <h2 style={{ flex: 1, margin: 0 }}>⬆ Updates</h2>
        {l?.available ? <Badge kind="warn">Version {l.latest} verfügbar</Badge> : l ? <Badge kind="ok">aktuell</Badge> : null}
      </div>
      <div className="desc" style={{ marginTop: 4 }}>Prüft das GitHub-Release „latest“ und spielt das fertige Image auf alle Nodes ein.</div>

      <div className="form-row">
        <div className="rl"><div className="t">Installierte Version</div></div>
        <span className="mono">{st.current}</span>
      </div>
      <div className="form-row">
        <div className="rl"><div className="t">Quelle</div><div className="h">GitHub-Repository „Besitzer/Name“</div></div>
        {isAdmin ? (
          <div style={{ display: 'flex', gap: 6 }}>
            <input style={{ width: 280 }} value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="Besitzer/Name" aria-label="GitHub-Repository" />
            <button className="btn" disabled={busy !== '' || repo === st.repo} onClick={saveRepo}>Speichern</button>
          </div>
        ) : <span className="mono">github.com/{st.repo}</span>}
      </div>
      <div className="form-row">
        <div className="rl"><div className="t">GitHub-Konto</div><div className="h">Nur für private Repositories nötig; höheres Abfragelimit.</div></div>
        <div>
          {st.github.loggedIn
            ? <span>angemeldet als <b>{st.github.login}</b> <span className="help">({st.github.method === 'device' ? 'Browser' : 'Token'})</span>{' '}
              {isAdmin && <button className="btn sm" onClick={logout} disabled={busy !== ''}>Abmelden</button>}</span>
            : <span className="help">nicht angemeldet</span>}
        </div>
      </div>
      {l && <div className="form-row"><div className="rl"><div className="t">Letzte Prüfung</div></div><span>{fmt(l.checkedAt)}</span></div>}

      {isAdmin && !st.github.loggedIn && (
        <div className="field" style={{ marginTop: 12 }}>
          <label>Bei GitHub anmelden (optional)</label>
          <div className="help" style={{ marginBottom: 6 }}>Ein Token (fine-grained, Repository-Berechtigung „Contents“: nur Lesen) wird serverseitig gespeichert und nur für Abfrage und Download genutzt. Es wird nie angezeigt.</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input type="password" autoComplete="off" style={{ flex: 1, minWidth: 280, maxWidth: 420 }} value={token} onChange={(e) => setToken(e.target.value)} placeholder="GitHub-Token (github_pat_… oder ghp_…)" aria-label="GitHub-Token" />
            <button className="btn primary" disabled={busy !== '' || token.length < 20} onClick={loginToken}>Mit Token anmelden</button>
            {st.github.deviceFlow && <button className="btn" disabled={busy !== '' || !!dev} onClick={startDevice}>Im Browser anmelden</button>}
          </div>
          {dev && (
            <div className="card" style={{ marginTop: 8, padding: 12 }}>
              Öffnen Sie <a href={dev.verificationUri} target="_blank" rel="noreferrer noopener" style={{ color: 'var(--accent)' }}>{dev.verificationUri}</a> und geben Sie den Code ein:
              <div className="mono" style={{ fontSize: 22, fontWeight: 700, margin: '6px 0' }}>{dev.userCode}</div>
              <div className="help">Warte auf die Bestätigung bei GitHub …</div>
            </div>
          )}
        </div>
      )}

      {isAdmin && (
        <div className="actions" style={{ marginTop: 14, alignItems: 'center' }}>
          <button className="btn primary" disabled={busy !== '' || running} onClick={check}>{busy === 'check' ? 'Prüfe …' : 'Auf Updates prüfen'}</button>
          {l?.available && cap.ok && <button className="btn" disabled={busy !== '' || running} onClick={() => apply(false)}>Auf {l.latest} aktualisieren</button>}
          {l?.available && cap.ok && <button className="btn" disabled={busy !== '' || running} onClick={() => apply(true)}>Probelauf</button>}
          {l?.url && <a href={l.url} target="_blank" rel="noreferrer noopener" style={{ color: 'var(--accent)' }}>Release auf GitHub ansehen ↗</a>}
        </div>
      )}
      {!isAdmin && <div className="help" style={{ marginTop: 10 }}>Updates prüfen und einspielen dürfen nur Administratoren.</div>}

      {l && !l.available && <div className="help" style={{ marginTop: 10 }}>Die installierte Version {st.current} ist aktuell (neueste Version im Repository: {l.latest}).</div>}
      {l?.available && (
        <div style={{ marginTop: 12 }}>
          <b>Neu in {l.latest}</b>
          {l.prerelease && <span style={{ marginLeft: 6 }}><Badge kind="warn">Vorabversion</Badge></span>}
          {l.published && <span className="help"> · bereitgestellt {ago(l.published)}{l.asset ? ` · ${bytes(l.asset.size)}` : ''}</span>}
          {l.notes
            ? <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto', margin: '6px 0 0', fontSize: 12, background: 'var(--bg-elev2)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>{l.notes}</pre>
            : <div className="help">Keine Versionshinweise im Release.</div>}
          {isAdmin && !cap.ok && cap.reason && <div className="banner" style={{ marginTop: 10 }}>{cap.reason}</div>}
        </div>
      )}

      {hasJob && (
        <div style={{ marginTop: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <b>{label} {job.tag}</b>
            <Badge kind={stateKind}>{stateText}</Badge>
            {job.step && running && <span className="help">Schritt: {job.step}</span>}
          </div>
          {(running || (job.steps || []).length > 0) && (job.steps || []).length > 0 && (() => {
            const steps = job.steps;
            const idx = steps.indexOf(job.step);
            const pct = job.state === 'ok' ? 100 : Math.max(0, Math.min(100, job.pct || 0));
            return (
              <div className="upd-progress" style={{ marginTop: 8 }}>
                <div className="upd-steps">
                  {steps.map((s, i) => {
                    const done = job.state === 'ok' || (idx >= 0 && i < idx);
                    const cur = i === idx && job.state === 'running';
                    const bad = i === idx && job.state === 'failed';
                    return <span key={s} className={`upd-step ${done ? 'done' : ''} ${cur ? 'cur' : ''} ${bad ? 'bad' : ''}`}>{done ? '✓' : bad ? '✗' : i + 1} {s}</span>;
                  })}
                </div>
                <div className="upd-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                  <div className={`upd-fill ${job.state === 'failed' ? 'bad' : ''} ${running ? 'live' : ''}`} style={{ width: `${pct}%` }} />
                </div>
                <div className="help" style={{ display: 'flex', justifyContent: 'space-between', marginTop: 3 }}>
                  <span>{lost ? 'Das Dashboard startet gerade neu …' : running ? (job.detail || job.step) : ''}</span>
                  <span>{pct} %</span>
                </div>
              </div>
            );
          })()}
          {lost && !(job.steps || []).length && <div className="help">Das Dashboard startet gerade neu und ist kurz nicht erreichbar …</div>}
          {job.state === 'ok' && job.kind === 'apply' && !job.dryRun && <div className="help" style={{ marginTop: 4 }}>Bitte die Seite neu laden (Strg+F5), um die neue Oberfläche zu verwenden.</div>}
          {job.message && <div style={{ marginTop: 4 }}>{job.message}</div>}
          {(job.log || []).length > 0 && (
            <pre className="mono" style={{ maxHeight: 200, overflow: 'auto', fontSize: 11, margin: '6px 0 0', whiteSpace: 'pre-wrap', background: 'var(--bg-elev2)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>{job.log.slice(-40).join('\n')}</pre>
          )}
          {isAdmin && !running && job.previous && !job.dryRun && job.kind === 'apply' && job.state === 'ok' && (
            <button className="btn sm" style={{ marginTop: 8 }} disabled={busy !== ''} onClick={rollback}>Letzte Aktualisierung zurücknehmen ({job.previous})</button>
          )}
        </div>
      )}

      {isAdmin && !cap.ok && cap.image && (
        <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
          <div className="t" style={{ fontWeight: 500 }}>Image aus Registry neu laden</div>
          <div className="help" style={{ margin: '3px 0 8px' }}>Für Deployments mit Registry-Image „{cap.image}“: lädt den Image-Tag erneut und startet den Dienst rollierend neu.</div>
          {reg && <div className="banner" style={{ marginBottom: 8 }}>{reg.note || (reg.updateAvailable ? `Neues Image verfügbar für ${reg.tag}.` : `Bereits aktuell (${reg.tag}).`)}</div>}
          <div className="actions">
            <button className="btn" disabled={busy !== ''} onClick={regCheck}>Auf Registry-Updates prüfen</button>
            <button className="btn" disabled={busy !== ''} onClick={regUpdate}>Image neu laden &amp; aktualisieren</button>
          </div>
        </div>
      )}
      <ConfirmModal ask={ask} onClose={() => setAsk(null)} />
    </div>
  );
}
