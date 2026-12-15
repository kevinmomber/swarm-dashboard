import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Badge, useToast } from './ui.jsx';

const snippet = (kind, count = 1) => `    deploy:
      resources:
        reservations:
          generic_resources:
            - discrete_resource_spec:
                kind: '${kind}'
                value: ${count}
`;

/** GPU-Prüfung der Compose-Datei im Stack-/Template-Editor: Anforderungen, Warnungen und YAML-Vorlage. */
export default function GpuCheck({ compose }) {
  const toast = useToast();
  const [res, setRes] = useState(null);

  useEffect(() => {
    const relevant = /generic_resources|NVIDIA_VISIBLE_DEVICES/.test(compose);
    const timer = setTimeout(() => {
      api.post('/stacks/gpu-check', { compose })
        .then((r) => setRes({ ...r, relevant }))
        .catch(() => setRes((p) => (p ? { ...p, relevant } : null)));
    }, 600);
    return () => clearTimeout(timer);
  }, [compose]);

  if (!res) return null;
  const kinds = res.kinds || [];
  const kind = kinds[0]?.kind || 'NVIDIA-GPU';
  const copy = async () => {
    try { await navigator.clipboard.writeText(snippet(kind)); toast('GPU-Block kopiert – unter den Service einfügen'); }
    catch { toast('Kopieren fehlgeschlagen', 'err'); }
  };
  if (!res.relevant && kinds.length === 0) return null;

  return (
    <div className="field">
      <label>GPU</label>
      {res.requests.length > 0 && (
        <div className="pill-group" style={{ marginBottom: 6 }}>
          {res.requests.map((r) => <Badge key={`${r.service}${r.kind}`} kind="info">{r.service} · {r.count}× {r.kind}</Badge>)}
        </div>
      )}
      {res.warnings.map((w, i) => <div key={i} className="banner" style={{ marginBottom: 6 }}>{w}</div>)}
      {res.infos.map((w, i) => <div key={i} className="help" style={{ marginBottom: 6 }}>ℹ {w}</div>)}
      {res.requests.length === 0 && res.infos.length === 0 && (
        <div className="help" style={{ marginBottom: 6 }}>Keine GPU-Anforderung in dieser Datei.</div>
      )}
      <div className="actions" style={{ alignItems: 'center' }}>
        <button className="btn sm" type="button" onClick={copy}>GPU-Block kopieren</button>
        <span className="help">
          {kinds.length ? `Im Cluster: ${kinds.map((k) => `${k.kind} ×${k.total}`).join(', ')}` : 'Kein Node meldet GPU-Ressourcen.'}
        </span>
      </div>
    </div>
  );
}