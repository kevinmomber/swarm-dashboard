import { Badge, bytes, Copy } from './ui.jsx';

const pct = (used, total) => (total ? Math.round((used / total) * 100) : null);

function Meter({ pct: p, caption, warnAt = 70, critAt = 90 }) {
  const v = p == null ? null : Math.max(0, Math.min(100, p));
  const color = v == null ? 'var(--border)' : v >= critAt ? 'var(--red)' : v >= warnAt ? 'var(--amber)' : 'var(--accent)';
  return (
    <div style={{ minWidth: 120 }}>
      <div style={{ height: 6, borderRadius: 4, background: 'var(--bg-elev2)', overflow: 'hidden' }}>
        <div style={{ width: `${v ?? 0}%`, height: '100%', background: color, transition: 'width .3s' }} />
      </div>
      <div className="help" style={{ marginTop: 3 }}>{caption ?? (v == null ? '–' : `${v}%`)}</div>
    </div>
  );
}

const tempColor = (t) => (t == null ? 'var(--text-dim)' : t >= 85 ? 'var(--red)' : t >= 75 ? 'var(--amber)' : 'var(--text)');

function Device({ d }) {
  const vram = pct(d.vramUsed, d.vramTotal);
  return (
    <tr>
      <td>
        <div style={{ fontWeight: 600 }}>{d.index != null ? `GPU ${d.index} · ` : ''}{d.name}</div>
        <div className="mono help" style={{ fontSize: 11 }}>
          {d.slot}{d.driver ? ` · ${d.driver}` : ''}{d.integrated ? ' · integriert' : ''}{d.uuid ? ' · ' : ''}{d.uuid && <>{d.uuid.slice(0, 12)}…<Copy text={d.uuid} /></>}
        </div>
      </td>
      {d.metrics ? (
        <>
          <td><Meter pct={d.util} caption={d.util == null ? 'n/v' : `${d.util}% Rechenlast`} /></td>
          <td><Meter pct={vram} caption={d.vramTotal ? `${bytes(d.vramUsed)} / ${bytes(d.vramTotal)}` : '–'} warnAt={80} critAt={95} /></td>
          <td style={{ color: tempColor(d.temp), whiteSpace: 'nowrap' }}>{d.temp != null ? `${d.temp} °C` : '–'}</td>
          <td style={{ whiteSpace: 'nowrap' }}>{d.power != null ? `${Math.round(d.power)}${d.powerLimit ? ` / ${Math.round(d.powerLimit)}` : ''} W` : '–'}</td>
        </>
      ) : <td colSpan={4} className="help">Keine Live-Werte verfügbar</td>}
    </tr>
  );
}

function NodeGpu({ node }) {
  const g = node.gpu;
  const driverText = [g.driver?.nvidia && `Treiber ${g.driver.nvidia}`, g.driver?.cuda && `CUDA ${g.driver.cuda}`].filter(Boolean).join(' · ');
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <span style={{ fontWeight: 700, fontSize: 15 }}>{node.hostname}</span>
        <Badge kind="info">{g.devices.length} GPU{g.devices.length === 1 ? '' : 's'}</Badge>
        {driverText && <span className="help">{driverText}</span>}
        {g.runtime && g.devices.some((d) => d.vendor === 'nvidia') && (
          <Badge kind={g.runtime.nvidia ? 'ok' : 'warn'}>Runtime nvidia {g.runtime.nvidia ? '✓' : 'fehlt'}</Badge>
        )}
        {g.generic.map((r) => (
          <Badge key={r.kind} kind={r.used >= r.total && r.total > 0 ? 'warn' : 'ok'}>Swarm {r.kind}: {r.used}/{r.total} zugewiesen</Badge>
        ))}
      </div>

      {g.hints.map((h, i) => <div key={i} className="banner" style={{ marginBottom: 8 }}>{h}</div>)}

      {g.devices.length > 0 && (
        <div className="table-wrap" style={{ marginBottom: 10 }}>
          <table>
            <thead><tr><th>Gerät</th><th>Auslastung</th><th>VRAM</th><th>Temperatur</th><th>Leistung</th></tr></thead>
            <tbody>{g.devices.map((d) => <Device key={d.slot} d={d} />)}</tbody>
          </table>
        </div>
      )}

      {g.assigned.length > 0 && (
        <>
          <div className="help" style={{ marginBottom: 4 }}>Von Swarm-Services belegt</div>
          <div className="pill-group" style={{ marginBottom: 10 }}>
            {g.assigned.map((a) => (
              <Badge key={`${a.service}${a.kind}`} kind="info">{a.service} · {a.count}× {a.kind}</Badge>
            ))}
          </div>
        </>
      )}

      {g.processes.length > 0 && (
        <>
          <div className="help" style={{ marginBottom: 4 }}>Prozesse mit GPU-Speicher</div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>PID</th><th>Prozess</th><th>Container / Service</th><th>VRAM</th></tr></thead>
              <tbody>
                {g.processes.map((p) => (
                  <tr key={`${p.gpuUuid}-${p.pid}`}>
                    <td className="mono">{p.pid}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{p.process}</td>
                    <td>{p.container
                      ? <span>{p.container.service ? <Badge kind="info">{p.container.service}</Badge> : null} <span className="mono help" style={{ fontSize: 11 }}>{p.container.name}</span></span>
                      : <span className="help">Host-Prozess</span>}</td>
                    <td>{p.vram != null ? bytes(p.vram) : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

/** GPU-Übersicht aller Nodes, die GPUs oder GPU-Ressourcen melden. */
export default function GpuPanel({ nodes }) {
  const list = (nodes || []).filter((n) => n.gpu);
  if (list.length === 0) return null;
  return (
    <div style={{ marginBottom: 16 }}>
      <h3 style={{ margin: '0 0 8px' }}>GPUs</h3>
      {list.map((n) => <NodeGpu key={n.id} node={n} />)}
    </div>
  );
}

/** Kompakte Zelle für die Node-Tabelle. */
export function GpuCell({ n }) {
  const g = n?.gpu;
  if (!g || (g.devices.length === 0 && g.generic.length === 0)) return <span className="help">–</span>;
  const live = g.devices.filter((d) => d.metrics);
  if (live.length === 0) {
    const gen = g.generic[0];
    return <span className="help mono" style={{ fontSize: 11 }}>{g.devices.length ? `${g.devices.length} GPU` : ''}{gen ? ` · ${gen.used}/${gen.total} belegt` : ''}</span>;
  }
  const util = Math.round(live.reduce((s, d) => s + (d.util ?? 0), 0) / live.length);
  const vt = live.reduce((s, d) => s + (d.vramTotal || 0), 0);
  const vu = live.reduce((s, d) => s + (d.vramUsed || 0), 0);
  return <Meter pct={util} caption={`${g.devices.length}× · ${util}%${vt ? ` · ${bytes(vu)}/${bytes(vt)}` : ''}`} />;
}
