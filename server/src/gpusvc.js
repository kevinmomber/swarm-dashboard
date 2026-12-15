import { docker } from './docker.js';
import { genericTotals, agentMetrics } from './metrics.js';

/*
 * GPU-Anforderungen von Services (Swarm "generic resources").
 * Ein Service fordert GPUs über TaskTemplate.Resources.Reservations.GenericResources an
 * (DiscreteResourceSpec { Kind, Value }); der Scheduler platziert ihn nur auf Nodes, die eine
 * passende Ressource in der Node-Beschreibung melden (daemon.json "node-generic-resources").
 */

export const GPU_RE = /gpu/i;
const KIND_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const isGpuSpec = (g) => g?.DiscreteResourceSpec && GPU_RE.test(g.DiscreteResourceSpec.Kind || '');

export class GpuError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

/** Aktuelle GPU-Anforderung eines Service-Specs: { kind, count } oder null. */
export function gpuRequestOf(spec) {
  const g = (spec?.TaskTemplate?.Resources?.Reservations?.GenericResources || []).find(isGpuSpec);
  return g ? { kind: g.DiscreteResourceSpec.Kind, count: Number(g.DiscreteResourceSpec.Value) || 0 } : null;
}

/** GPU-Ressourcen im Cluster: je Kind Gesamtzahl, Maximum je Node und die Nodes. */
export async function clusterGpuKinds() {
  const nodes = await docker.listNodes();
  const byKind = new Map();
  for (const n of nodes) {
    const host = n.Description?.Hostname;
    for (const g of genericTotals(n)) {
      if (!GPU_RE.test(g.kind)) continue;
      const e = byKind.get(g.kind) || { kind: g.kind, total: 0, maxPerNode: 0, nodes: [] };
      e.total += g.total;
      if (g.total > e.maxPerNode) e.maxPerNode = g.total;
      e.nodes.push({ hostname: host, count: g.total, ready: n.Status?.State === 'ready' && n.Spec?.Availability === 'active' });
      byKind.set(g.kind, e);
    }
  }
  return [...byKind.values()];
}

/** Prüft eine Anforderung gegen die Cluster-Ressourcen; liefert Fehlertext oder null. */
export function checkRequest(kind, count, kinds) {
  if (!KIND_RE.test(String(kind || ''))) return 'Ungültiger Ressourcen-Typ.';
  if (!Number.isInteger(count) || count < 1 || count > 64) return 'Die Anzahl muss eine ganze Zahl von 1 bis 64 sein.';
  const k = kinds.find((x) => x.kind === kind);
  if (!k) {
    return kinds.length
      ? `Auf keinem Node ist die Ressource „${kind}“ hinterlegt. Vorhanden: ${kinds.map((x) => x.kind).join(', ')}.`
      : `Kein Node meldet GPU-Ressourcen. In /etc/docker/daemon.json „node-generic-resources“ (z. B. "${kind}=GPU-<uuid>") eintragen und Docker neu starten.`;
  }
  if (count > k.maxPerNode) {
    return `Kein einzelner Node hat ${count}× ${kind} (Maximum ${k.maxPerNode}). Ein Task läuft immer auf genau einem Node.`;
  }
  return null;
}

/**
 * Setzt oder entfernt die GPU-Anforderung im Service-Spec (verändert spec).
 * @param gpu  { kind, count } zum Setzen, null/count 0 zum Entfernen
 */
export function applyGpuReservation(spec, gpu, kinds) {
  const res = spec.TaskTemplate.Resources || {};
  const reservations = { ...(res.Reservations || {}) };
  const others = (reservations.GenericResources || []).filter((g) => !isGpuSpec(g));
  const count = Number(gpu?.count);
  if (gpu && count > 0) {
    const err = checkRequest(gpu.kind, count, kinds);
    if (err) throw new GpuError(err);
    others.push({ DiscreteResourceSpec: { Kind: gpu.kind, Value: count } });
  }
  if (others.length) reservations.GenericResources = others; else delete reservations.GenericResources;
  spec.TaskTemplate.Resources = { ...res, Reservations: reservations };
}

/** GPU-Speicher je Swarm-Service (Summe der Prozess-VRAM aus den Agent-Daten) und je Container. */
export async function gpuUsage() {
  const agents = await agentMetrics().catch(() => ({}));
  const byService = new Map();
  const byContainer = new Map();
  const seen = new Set();
  for (const a of Object.values(agents)) {
    if (!a?.nodeId || seen.has(a.nodeId)) continue; // jeder Agent steht unter ID und Hostname
    seen.add(a.nodeId);
    for (const p of a.gpu?.processes || []) {
      if (!p.container || !p.vram) continue;
      byContainer.set(p.container.id, (byContainer.get(p.container.id) || 0) + p.vram);
      if (p.container.service) byService.set(p.container.service, (byService.get(p.container.service) || 0) + p.vram);
    }
  }
  return { byService, byContainer };
}

/** Compose-Datei auf GPU-Anforderungen prüfen (Stack-/Template-Editor). */
export function analyzeCompose(doc, kinds) {
  const requests = [];
  const warnings = [];
  const infos = [];
  for (const [name, svc] of Object.entries(doc?.services || {})) {
    const gens = svc?.deploy?.resources?.reservations?.generic_resources || [];
    for (const g of Array.isArray(gens) ? gens : []) {
      const d = g?.discrete_resource_spec;
      if (!d) continue;
      const kind = String(d.kind ?? '');
      const count = Number(d.value);
      if (!GPU_RE.test(kind)) continue;
      requests.push({ service: name, kind, count });
      const err = checkRequest(kind, count, kinds);
      if (err) warnings.push(`${name}: ${err}`);
    }
    const env = svc?.environment;
    const envList = Array.isArray(env) ? env : Object.entries(env || {}).map(([k, v]) => `${k}=${v}`);
    const visible = envList.find((e) => /^NVIDIA_VISIBLE_DEVICES=/.test(String(e)));
    if (visible && !requests.some((r) => r.service === name)) {
      infos.push(`${name}: nutzt GPUs über ${visible}, hat aber keine Swarm-Reservierung. Der Scheduler kennt die Belegung dann nicht und kann mehrere Services auf dieselbe GPU legen.`);
    }
  }
  return { requests, warnings, infos, kinds };
}
