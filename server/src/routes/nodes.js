import { Router } from 'express';
import { docker, requireManager } from '../docker.js';
import { reservedByNode, connectedNodeStats, agentMetrics, genericTotals, genericAssignedByNode } from '../metrics.js';
import { history as metricsHistory } from '../metricshistory.js';

const router = Router();

// Time-series history of node CPU/RAM/disk for charts.
router.get('/history', async (req, res, next) => {
  try {
    const hours = Number(req.query.hours) || 6;
    res.json(metricsHistory({ hours }));
  } catch (err) { next(err); }
});

const GPU_KINDS = /gpu/i;

/** Agent-Messwerte + Swarm-Sicht (Generic Resources, zugewiesene GPUs) zu einer Anzeige-Struktur verbinden. */
export function gpuView(agentGpu, node, assignedAll) {
  const devices = agentGpu?.devices || [];
  const generic = genericTotals(node).filter((g) => GPU_KINDS.test(g.kind));
  const assigned = (assignedAll || []).filter((a) => GPU_KINDS.test(a.kind));
  if (!devices.length && !generic.length) return null;
  const hints = [];
  const nvidia = devices.some((d) => d.vendor === 'nvidia');
  if (nvidia && agentGpu.runtime && !agentGpu.runtime.nvidia) {
    hints.push('Die NVIDIA-Container-Runtime ist in Docker nicht registriert (nvidia-container-toolkit installieren, „nvidia-ctk runtime configure --runtime=docker“ ausführen).');
  }
  if (nvidia && agentGpu.runtime?.nvidia && agentGpu.runtime.default !== 'nvidia') {
    hints.push('Die Standard-Runtime ist nicht „nvidia“ (default-runtime in /etc/docker/daemon.json). Swarm-Services bekommen sonst keinen GPU-Zugriff.');
  }
  if (nvidia && !generic.length) {
    hints.push('Auf diesem Node ist keine Swarm-Ressource für GPUs hinterlegt. In /etc/docker/daemon.json „node-generic-resources“ (z. B. "NVIDIA-GPU=GPU-<uuid>") eintragen und Docker neu starten, damit Services GPUs anfordern können.');
  }
  if (generic.length && !devices.length) hints.push('Der Node meldet GPU-Ressourcen, aber der Agent liefert keine Gerätedaten (Agent fehlt oder zu alt).');
  for (const n of agentGpu?.notes || []) hints.push(n);
  return {
    devices,
    driver: agentGpu?.driver || null,
    runtime: agentGpu?.runtime || null,
    processes: agentGpu?.processes || [],
    generic: generic.map((g) => ({ kind: g.kind, total: g.total, used: assigned.filter((a) => a.kind === g.kind).reduce((s, a) => s + a.count, 0) })),
    assigned: Object.values(assigned.reduce((m, a) => {
      const k = `${a.service}|${a.kind}`;
      (m[k] = m[k] || { service: a.service, kind: a.kind, count: 0, ids: [] }).count += a.count;
      if (a.id) m[k].ids.push(a.id);
      return m;
    }, {})),
    hints,
  };
}
router.get('/', async (req, res, next) => {
  try {
    await requireManager();
    const [nodes, reserved, info, agents, assigned] = await Promise.all([
      docker.listNodes(),
      reservedByNode(),
      docker.info(),
      agentMetrics(),
      genericAssignedByNode().catch(() => new Map()),
    ]);
    const localId = info.Swarm?.NodeID || null;

    // Connected-node fallback (only probed if no agent covers it).
    const connectedCovered = agents[localId] || (info.Name && agents[`h:${info.Name}`]);
    let connectedStats = null;
    if (!connectedCovered) {
      connectedStats = await connectedNodeStats().catch(() => null);
    }

    res.json(
      nodes.map((n) => {
        const cap = n.Description?.Resources || {};
        const r = reserved.get(n.ID) || { nanoCPUs: 0, memoryBytes: 0, tasks: 0 };
        const isLocal = n.ID === localId;
        const agent = agents[n.ID] || agents[`h:${n.Description?.Hostname}`] || null;
        let live = null;
        if (agent && !agent.error) {
          live = { source: 'agent', cpu: agent.cpu, mem: agent.mem, disk: agent.disk };
        } else if (isLocal && connectedStats && !connectedStats.error) {
          live = { source: 'probe', cpu: connectedStats.cpu, mem: connectedStats.mem, disk: connectedStats.disk };
        }
        return {
          id: n.ID,
          hostname: n.Description?.Hostname,
          role: n.Spec?.Role,
          availability: n.Spec?.Availability,
          state: n.Status?.State,
          addr: n.Status?.Addr,
          leader: n.ManagerStatus?.Leader ?? false,
          reachability: n.ManagerStatus?.Reachability ?? null,
          engineVersion: n.Description?.Engine?.EngineVersion,
          platform: n.Description?.Platform,
          connected: isLocal,
          agentVersion: agent && !agent.error ? (agent.version || null) : null,
          resources: {
            nanoCPUs: cap.NanoCPUs,
            memoryBytes: cap.MemoryBytes,
          },
          reserved: {
            nanoCPUs: r.nanoCPUs,
            memoryBytes: r.memoryBytes,
            tasks: r.tasks,
            cpuPct: cap.NanoCPUs ? Math.round((r.nanoCPUs / cap.NanoCPUs) * 100) : null,
            memPct: cap.MemoryBytes ? Math.round((r.memoryBytes / cap.MemoryBytes) * 100) : null,
          },
          live,
          gpu: gpuView(agent && !agent.error ? agent.gpu : null, n, assigned.get(n.ID)),
          labels: n.Spec?.Labels ?? {},
          version: n.Version?.Index,
        };
      })
    );
  } catch (err) {
    next(err);
  }
});

// Real host metrics for the connected node (cached) — summary cards fallback.
router.get('/metrics', async (req, res, next) => {
  try {
    await requireManager();
    res.json(await connectedNodeStats());
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    await requireManager();
    const node = docker.getNode(req.params.id);
    res.json(await node.inspect());
  } catch (err) {
    next(err);
  }
});

// Change availability: active | pause | drain
router.post('/:id/availability', async (req, res, next) => {
  try {
    await requireManager();
    const { availability } = req.body;
    if (!['active', 'pause', 'drain'].includes(availability)) {
      return res.status(400).json({ error: 'availability muss active|pause|drain sein' });
    }
    const node = docker.getNode(req.params.id);
    const info = await node.inspect();
    const spec = { ...info.Spec, Availability: availability };
    await node.update({ version: info.Version.Index, ...spec });
    res.json({ ok: true, availability });
  } catch (err) {
    next(err);
  }
});

// Change role: worker | manager
router.post('/:id/role', async (req, res, next) => {
  try {
    await requireManager();
    const { role } = req.body;
    if (!['worker', 'manager'].includes(role)) {
      return res.status(400).json({ error: 'role muss worker|manager sein' });
    }
    const node = docker.getNode(req.params.id);
    const info = await node.inspect();
    const spec = { ...info.Spec, Role: role };
    await node.update({ version: info.Version.Index, ...spec });
    res.json({ ok: true, role });
  } catch (err) {
    next(err);
  }
});

// Remove a node from the swarm (force). Cannot remove the connected node.
router.delete('/:id', async (req, res, next) => {
  try {
    const info = await docker.info();
    if (req.params.id === info.Swarm?.NodeID) {
      return res.status(400).json({ error: 'Der verbundene Node kann nicht entfernt werden' });
    }
    await docker.getNode(req.params.id).remove({ force: true });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
