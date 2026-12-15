import { Router } from 'express';
import { docker, requireManager } from '../docker.js';
import { exportService, updateServiceLabels, resolveRunningContainer } from '../serviceops.js';
import { migrateServiceToNode, containerStatsOnNodes, volumeSizeOnNode } from '../cluster.js';
import { containerNetworksOnNodes } from '../networkops.js';
import { PROXY_LABEL, GROUP_LABEL, BACKUP_LABEL } from '../settings.js';
import { authConfigFor } from '../registryauth.js';
import { gpuRequestOf, clusterGpuKinds, applyGpuReservation, gpuUsage, GpuError } from '../gpusvc.js';

const router = Router();

/** Map serviceId -> { running, desired } from live tasks. */
async function taskSummary() {
  const tasks = await docker.listTasks();
  const byService = new Map();
  for (const t of tasks) {
    const sid = t.ServiceID;
    if (!byService.has(sid)) byService.set(sid, { running: 0, total: 0, states: {} });
    const rec = byService.get(sid);
    rec.total += 1;
    const state = t.Status?.State || 'unknown';
    rec.states[state] = (rec.states[state] || 0) + 1;
    if (state === 'running') rec.running += 1;
  }
  return byService;
}

router.get('/', async (req, res, next) => {
  try {
    await requireManager();
    const [services, summary, usage] = await Promise.all([docker.listServices(), taskSummary(), gpuUsage().catch(() => ({ byService: new Map() }))]);
    res.json(
      services.map((s) => {
        const spec = s.Spec || {};
        const mode = spec.Mode || {};
        const replicated = mode.Replicated;
        const desired = replicated ? replicated.Replicas : mode.Global ? null : 0;
        const sum = summary.get(s.ID) || { running: 0, total: 0, states: {} };
        const labels = spec.Labels || {};
        return {
          id: s.ID,
          name: spec.Name,
          stack: labels['com.docker.stack.namespace'] || null,
          mode: replicated ? 'replicated' : mode.Global ? 'global' : 'other',
          image: (spec.TaskTemplate?.ContainerSpec?.Image || '').split('@')[0],
          desired,
          running: sum.running,
          taskStates: sum.states,
          gpu: (() => {
            const req = gpuRequestOf(spec);
            const vram = usage.byService.get(spec.Name) || 0;
            return req || vram ? { kind: req?.kind || null, count: req?.count || 0, vramUsed: vram || null } : null;
          })(),
          labels,
          backupTag: labels[BACKUP_LABEL] || null,
          proxy: labels[PROXY_LABEL] === 'true' || labels[PROXY_LABEL] === '1',
          group: labels[GROUP_LABEL] || null,
          ports: (s.Endpoint?.Ports || []).map((p) => ({
            published: p.PublishedPort,
            target: p.TargetPort,
            protocol: p.Protocol,
            mode: p.PublishMode,
          })),
          createdAt: s.CreatedAt,
          updatedAt: s.UpdatedAt,
          updateState: s.UpdateStatus?.State || null,
          hasPrevious: Boolean(s.PreviousSpec),
          version: s.Version?.Index,
        };
      })
    );
  } catch (err) {
    next(err);
  }
});

// Check every service's image for a newer version in the registry (no pull).
router.post('/check-updates', async (req, res, next) => {
  try {
    await requireManager();
    const services = await docker.listServices();
    const byTag = new Map();
    const latestFor = (tag) => {
      if (byTag.has(tag)) return byTag.get(tag);
      const p = (async () => {
        try {
          const authconfig = await authConfigFor(tag);
          const opts = authconfig ? { authconfig } : {};
          const d = await docker.getImage(tag).distribution(opts);
          return { digest: d?.Descriptor?.digest || null };
        } catch (e) { return { error: e.message }; }
      })();
      byTag.set(tag, p);
      return p;
    };
    const result = {};
    await Promise.all(
      services.map(async (s) => {
        const img = s.Spec?.TaskTemplate?.ContainerSpec?.Image || '';
        const tag = img.split('@')[0];
        const current = img.includes('@') ? img.split('@')[1] : null;
        const latest = await latestFor(tag);
        result[s.ID] = {
          image: tag,
          current,
          latest: latest.digest || null,
          updateAvailable: Boolean(current && latest.digest && current !== latest.digest),
          error: latest.error || null,
        };
      })
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Cluster topology: stacks -> services -> networks (for the diagram view).
router.get('/topology', async (req, res, next) => {
  try {
    await requireManager();
    const [services, networks, summary] = await Promise.all([
      docker.listServices(), docker.listNetworks(), taskSummary(),
    ]);
    const netName = new Map(networks.map((n) => [n.Id, n.Name]));
    // Swarm-internal networks missing from the list (e.g. swarm-scoped "host").
    const unknown = new Set();
    for (const s of services) for (const n of (s.Spec?.TaskTemplate?.Networks || [])) if (!netName.has(n.Target)) unknown.add(n.Target);
    await Promise.all([...unknown].map(async (t) => {
      try { netName.set(t, (await docker.getNetwork(t).inspect()).Name); } catch { /* keep raw id */ }
    }));
    const svc = services.map((s) => {
      const spec = s.Spec || {};
      const nets = (spec.TaskTemplate?.Networks || []).map((n) => netName.get(n.Target) || n.Target).filter((n) => n && n !== 'ingress');
      const sum = summary.get(s.ID) || { running: 0 };
      const mode = spec.Mode || {};
      return {
        id: s.ID,
        name: spec.Name,
        stack: spec.Labels?.['com.docker.stack.namespace'] || null,
        running: sum.running,
        desired: mode.Replicated ? (mode.Replicated.Replicas ?? null) : (mode.Global ? 'global' : null),
        networks: [...new Set(nets)],
        ports: (s.Endpoint?.Ports || []).filter((p) => p.PublishedPort).map((p) => p.PublishedPort),
      };
    });
    const usedNets = [...new Set(svc.flatMap((s) => s.networks))].sort();
    res.json({ services: svc, networks: usedNets });
  } catch (err) { next(err); }
});

router.get('/:id', async (req, res, next) => {
  try {
    await requireManager();
    const svc = docker.getService(req.params.id);
    res.json(await svc.inspect());
  } catch (err) {
    next(err);
  }
});

// Scale a replicated service.
router.post('/:id/scale', async (req, res, next) => {
  try {
    await requireManager();
    const replicas = Number(req.body.replicas);
    if (!Number.isInteger(replicas) || replicas < 0) {
      return res.status(400).json({ error: 'replicas muss eine ganze Zahl >= 0 sein' });
    }
    const svc = docker.getService(req.params.id);
    const info = await svc.inspect();
    if (!info.Spec.Mode?.Replicated) {
      return res.status(400).json({ error: 'Nur replizierte Services können skaliert werden' });
    }
    const spec = structuredClone(info.Spec);
    spec.Mode.Replicated.Replicas = replicas;
    await svc.update({ version: info.Version.Index, ...spec });
    res.json({ ok: true, replicas });
  } catch (err) {
    next(err);
  }
});

// Update image and/or force a rolling restart.
router.post('/:id/update', async (req, res, next) => {
  try {
    await requireManager();
    const { image, force } = req.body;
    const svc = docker.getService(req.params.id);
    const info = await svc.inspect();
    const spec = structuredClone(info.Spec);
    if (image) spec.TaskTemplate.ContainerSpec.Image = image;
    if (force || !image) {
      spec.TaskTemplate.ForceUpdate = (spec.TaskTemplate.ForceUpdate || 0) + 1;
    }
    await svc.update({ version: info.Version.Index, ...spec });
    res.json({ ok: true, image: image || spec.TaskTemplate.ContainerSpec.Image });
  } catch (err) {
    next(err);
  }
});

// Roll a service back to its previous spec (Docker keeps PreviousSpec after an update).
router.post('/:id/rollback', async (req, res, next) => {
  try {
    await requireManager();
    const svc = docker.getService(req.params.id);
    const info = await svc.inspect();
    if (!info.PreviousSpec) {
      return res.status(400).json({ error: 'Keine vorherige Version vorhanden (kein PreviousSpec)' });
    }
    const prev = structuredClone(info.PreviousSpec);
    prev.TaskTemplate = prev.TaskTemplate || {};
    prev.TaskTemplate.ForceUpdate = (prev.TaskTemplate.ForceUpdate || 0) + 1;
    await svc.update({ version: info.Version.Index, ...prev });
    const image = (prev.TaskTemplate?.ContainerSpec?.Image || '').split('@')[0];
    res.json({ ok: true, image });
  } catch (err) {
    next(err);
  }
});

// vMotion-style migration: move a service (incl. named-volume data) to another node.
router.post('/:id/migrate', async (req, res, next) => {
  const { targetNode } = req.body || {};
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (res.flushHeaders) res.flushHeaders();
  const send = (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* client gone */ } };
  try {
    await requireManager();
    if (!targetNode) throw new Error('targetNode erforderlich');
    const result = await migrateServiceToNode({
      serviceId: req.params.id,
      targetHostname: targetNode,
      onPhase: (phase) => send({ type: 'phase', phase }),
      onVolume: (volume) => send({ type: 'volume', volume }),
      onSize: (total) => send({ type: 'size', total }),
      onBytes: (bytes) => send({ type: 'progress', bytes }),
    });
    send({ type: 'done', result });
  } catch (e) {
    send({ type: 'error', message: e.message });
  }
  res.end();
});

// Full editable config of a service (prefill for the edit form).
router.get('/:id/config', async (req, res, next) => {
  try {
    await requireManager();
    const info = await docker.getService(req.params.id).inspect();
    const spec = info.Spec || {};
    const cs = spec.TaskTemplate?.ContainerSpec || {};
    const mode = spec.Mode || {};
    const nets = await docker.listNetworks();
    const nameById = new Map(nets.map((n) => [n.Id, n.Name]));
    // Swarm may reference networks missing from the list (e.g. the swarm-scoped
    // "host" network it creates internally) - resolve those by inspecting them.
    const targets = (spec.TaskTemplate?.Networks || []).map((n) => n.Target);
    await Promise.all(targets.filter((t) => !nameById.has(t)).map(async (t) => {
      try { nameById.set(t, (await docker.getNetwork(t).inspect()).Name); } catch { /* keep raw id */ }
    }));
    const networks = targets.map((t) => nameById.get(t) || t);
    // The built-in "host" network is local-scoped, so it is offered separately
    // (hostNetwork flag) instead of as one of the overlay checkboxes.
    const hostNetwork = networks.includes('host');
    const availableNetworks = nets
      .filter((n) => n.Scope === 'swarm' || n.Driver === 'overlay')
      .map((n) => n.Name)
      .filter((n) => n && n !== 'ingress' && n !== 'host')
      .sort();
    const ports = (spec.EndpointSpec?.Ports || []).map((p) => ({
      published: p.PublishedPort ?? '', target: p.TargetPort, protocol: (p.Protocol || 'tcp'), mode: p.PublishMode || 'ingress',
    }));
    const mounts = (cs.Mounts || []).map((m) => ({
      type: m.Type || 'volume', source: m.Source || '', target: m.Target || '', readOnly: !!m.ReadOnly,
    }));
    const resNano = spec.TaskTemplate?.Resources || {};
    const toCpus = (nano) => (nano ? Math.round((nano / 1e9) * 100) / 100 : '');
    const toMb = (bytes) => (bytes ? Math.round(bytes / (1024 * 1024)) : '');
    // Placement: current node constraint (node.hostname==X) + selectable nodes.
    const constraints = spec.TaskTemplate?.Placement?.Constraints || [];
    const nodeConstraint = constraints.find((c) => /^node\.hostname\s*==/.test(c));
    const placementNode = nodeConstraint ? nodeConstraint.split('==')[1].trim() : '';
    const otherConstraints = constraints.filter((c) => !/^node\.hostname\s*==/.test(c));
    const swarmNodes = await docker.listNodes();
    const availableNodes = swarmNodes.map((n) => ({
      hostname: n.Description?.Hostname,
      role: n.Spec?.Role,
      availability: n.Spec?.Availability,
      state: n.Status?.State,
    })).filter((n) => n.hostname);
    const gpuKinds = await clusterGpuKinds().catch(() => []);
    res.json({
      id: info.ID,
      name: spec.Name,
      image: (cs.Image || '').split('@')[0],
      mode: mode.Replicated ? 'replicated' : mode.Global ? 'global' : 'other',
      replicas: mode.Replicated?.Replicas ?? null,
      env: cs.Env || [],
      args: cs.Args || [],
      restartCondition: spec.TaskTemplate?.RestartPolicy?.Condition || 'any',
      ports,
      mounts,
      networks: networks.filter((n) => n !== 'host'),
      hostNetwork,
      availableNetworks,
      cpuLimit: toCpus(resNano.Limits?.NanoCPUs),
      memLimit: toMb(resNano.Limits?.MemoryBytes),
      cpuReservation: toCpus(resNano.Reservations?.NanoCPUs),
      memReservation: toMb(resNano.Reservations?.MemoryBytes),
      placementNode,
      otherConstraints,
      availableNodes,
      gpu: gpuRequestOf(spec),
      gpuKinds,
    });
  } catch (err) {
    next(err);
  }
});

// Apply a full edit to a service (rolling redeploy via swarm update).
router.post('/:id/edit', async (req, res, next) => {
  try {
    await requireManager();
    const patch = req.body?.patch || req.body || {};
    const svc = docker.getService(req.params.id);
    const info = await svc.inspect();
    const spec = structuredClone(info.Spec);
    spec.TaskTemplate = spec.TaskTemplate || {};
    spec.TaskTemplate.ContainerSpec = spec.TaskTemplate.ContainerSpec || {};
    const cs = spec.TaskTemplate.ContainerSpec;

    if (typeof patch.image === 'string' && patch.image.trim()) cs.Image = patch.image.trim();
    if (Array.isArray(patch.env)) cs.Env = patch.env;
    if (Array.isArray(patch.args)) cs.Args = patch.args.length ? patch.args : undefined;
    if (spec.Mode?.Replicated && patch.replicas !== undefined && patch.replicas !== null && patch.replicas !== '') {
      const r = Number(patch.replicas);
      if (Number.isInteger(r) && r >= 0) spec.Mode.Replicated.Replicas = r;
    }
    if (typeof patch.restartCondition === 'string' && patch.restartCondition) {
      spec.TaskTemplate.RestartPolicy = { ...(spec.TaskTemplate.RestartPolicy || {}), Condition: patch.restartCondition };
    }
    if (Array.isArray(patch.ports)) {
      spec.EndpointSpec = spec.EndpointSpec || {};
      spec.EndpointSpec.Ports = patch.ports
        .filter((p) => String(p.target ?? '').trim())
        .map((p) => {
          const port = { Protocol: (p.protocol || 'tcp'), TargetPort: Number(p.target), PublishMode: p.mode || 'ingress' };
          if (String(p.published ?? '').trim() !== '') port.PublishedPort = Number(p.published);
          return port;
        });
    }
    if (Array.isArray(patch.mounts)) {
      cs.Mounts = patch.mounts
        .filter((m) => m && m.source && m.target)
        .map((m) => ({ Type: m.type === 'bind' ? 'bind' : 'volume', Source: String(m.source).trim(), Target: String(m.target).trim(), ReadOnly: Boolean(m.readOnly) }));
    }
    if (patch.hostNetwork === true) {
      // Host networking: the task shares the node's network namespace. Swarm only
      // allows it as the sole network, and the routing mesh (ingress/VIP) cannot
      // publish ports for it, so published ports are dropped and DNS-RR is used.
      const nets = await docker.listNetworks();
      const host = nets.find((n) => n.Name === 'host' && n.Driver === 'host');
      if (!host) return res.status(400).json({ error: 'Host-Netzwerk auf diesem Cluster nicht gefunden' });
      spec.TaskTemplate.Networks = [{ Target: host.Id }];
      spec.EndpointSpec = { ...(spec.EndpointSpec || {}), Mode: 'dnsrr', Ports: [] };
    } else if (Array.isArray(patch.networks)) {
      const nets = await docker.listNetworks();
      const idByName = new Map(nets.map((n) => [n.Name, n.Id]));
      spec.TaskTemplate.Networks = patch.networks.filter((nn) => nn !== 'host').map((nn) => ({ Target: idByName.get(nn) || nn }));
      // Leaving host mode: restore the default VIP endpoint mode, but only if the
      // service was actually on the host network (don't touch deliberate dnsrr).
      if (patch.hostNetwork === false && spec.EndpointSpec?.Mode === 'dnsrr') {
        let wasHost = false;
        for (const t of (info.Spec.TaskTemplate?.Networks || [])) {
          try { if ((await docker.getNetwork(t.Target).inspect()).Driver === 'host') wasHost = true; } catch { /* ignore */ }
        }
        if (wasHost) spec.EndpointSpec.Mode = 'vip';
      }
    }
    // Resource limits / reservations (CPUs and Memory in MB from the UI).
    const hasRes = ['cpuLimit', 'memLimit', 'cpuReservation', 'memReservation'].some((k) => patch[k] !== undefined);
    if (hasRes) {
      const nano = (cpus) => (cpus === '' || cpus == null ? undefined : Math.round(Number(cpus) * 1e9));
      const bytes = (mb) => (mb === '' || mb == null ? undefined : Math.round(Number(mb) * 1024 * 1024));
      const r = spec.TaskTemplate.Resources || {};
      const limits = { ...(r.Limits || {}) };
      const reservations = { ...(r.Reservations || {}) };
      if (patch.cpuLimit !== undefined) { const v = nano(patch.cpuLimit); if (v) limits.NanoCPUs = v; else delete limits.NanoCPUs; }
      if (patch.memLimit !== undefined) { const v = bytes(patch.memLimit); if (v) limits.MemoryBytes = v; else delete limits.MemoryBytes; }
      if (patch.cpuReservation !== undefined) { const v = nano(patch.cpuReservation); if (v) reservations.NanoCPUs = v; else delete reservations.NanoCPUs; }
      if (patch.memReservation !== undefined) { const v = bytes(patch.memReservation); if (v) reservations.MemoryBytes = v; else delete reservations.MemoryBytes; }
      spec.TaskTemplate.Resources = { Limits: limits, Reservations: reservations };
    }
    // GPU-Anforderung (Swarm generic resources): { kind, count } setzen, null entfernen.
    if (patch.gpu !== undefined) {
      try { applyGpuReservation(spec, patch.gpu, patch.gpu ? await clusterGpuKinds() : []); }
      catch (e) { if (e instanceof GpuError) return res.status(400).json({ error: e.message }); throw e; }
    }
    // Placement: pin (or unpin) the service to a specific node via node.hostname.
    if (patch.placementNode !== undefined) {
      const existing = spec.TaskTemplate.Placement?.Constraints || [];
      const kept = existing.filter((c) => !/^node\.hostname\s*==/.test(c));
      const node = String(patch.placementNode || '').trim();
      if (node) kept.push(`node.hostname==${node}`);
      spec.TaskTemplate.Placement = { ...(spec.TaskTemplate.Placement || {}), Constraints: kept };
    }
    spec.TaskTemplate.ForceUpdate = (spec.TaskTemplate.ForceUpdate || 0) + 1;
    await svc.update({ version: info.Version.Index, ...spec });
    res.json({ ok: true, image: cs.Image });
  } catch (err) {
    next(err);
  }
});

// Resolve a running task container (id + node + image) for inspection tabs.
router.get('/:id/runtime', async (req, res, next) => {
  try {
    await requireManager();
    const rc = await resolveRunningContainer(req.params.id);
    const info = await docker.getService(req.params.id).inspect();
    const image = (info.Spec.TaskTemplate?.ContainerSpec?.Image || '').split('@')[0];
    res.json({ containerId: rc.containerId, nodeId: rc.nodeId, node: rc.node, image });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    await requireManager();
    await docker.getService(req.params.id).remove();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Add/remove labels (used by tagging, backup, proxy).
router.post('/:id/labels', async (req, res, next) => {
  try {
    const { add = {}, remove = [] } = req.body || {};
    const labels = await updateServiceLabels(req.params.id, { add, remove });
    res.json({ ok: true, labels });
  } catch (err) {
    next(err);
  }
});

// Export the service's running container as a downloadable image tarball.
router.get('/:id/export', async (req, res, next) => {
  try {
    await exportService(req.params.id, res, { forceAgent: req.query.via === 'agent' });
  } catch (err) {
    if (!res.headersSent) next(err);
    else res.destroy();
  }
});

// Placement: which nodes currently run this service's tasks.
router.get('/:id/placement', async (req, res, next) => {
  try {
    await requireManager();
    const info = await docker.getService(req.params.id).inspect();
    const name = info.Spec.Name;
    const [tasks, nodes] = await Promise.all([
      docker.listTasks({ filters: { service: [name] } }),
      docker.listNodes(),
    ]);
    const nodeMap = new Map(
      nodes.map((n) => [n.ID, {
        id: n.ID,
        hostname: n.Description?.Hostname,
        role: n.Spec?.Role,
        availability: n.Spec?.Availability,
        state: n.Status?.State,
        leader: n.ManagerStatus?.Leader ?? false,
      }])
    );
    const running = tasks
      .filter((t) => t.Status?.State === 'running')
      .map((t) => ({
        taskId: t.ID,
        slot: t.Slot ?? null,
        state: t.Status?.State,
        desiredState: t.DesiredState,
        timestamp: t.Status?.Timestamp,
        containerId: t.Status?.ContainerStatus?.ContainerID || null,
        node: nodeMap.get(t.NodeID) || { hostname: t.NodeID, role: '?', id: t.NodeID },
        // Per-network addresses of this task (from swarm's network attachments).
        addresses: Object.fromEntries((t.NetworksAttachments || []).map((a) => [a.Network?.ID, (a.Addresses || []).map((x) => String(x).split('/')[0])])),
      }))
      .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));

    // Live CPU/RAM per task, resolved node-aware (local socket + node agents).
    const stats = await containerStatsOnNodes(
      running.filter((t) => t.containerId).map((t) => ({ nodeId: t.node.id, containerId: t.containerId }))
    ).catch(() => ({}));
    for (const t of running) t.stats = (t.containerId && stats[t.containerId]) || null;
    const gpuUse = await gpuUsage().catch(() => ({ byContainer: new Map() }));
    for (const t of running) {
      const id = (t.containerId || '').slice(0, 12);
      t.gpuVram = (id && gpuUse.byContainer.get(id)) || null;
    }

    // Networks: those configured on the service plus whatever the tasks are really
    // attached to (e.g. the implicit ingress network when ports are published).
    const netIds = new Set([
      ...(info.Spec?.TaskTemplate?.Networks || []).map((n) => n.Target),
      ...(info.Spec?.Networks || []).map((n) => n.Target),
      ...running.flatMap((t) => Object.keys(t.addresses)),
    ].filter(Boolean));
    const networks = (await Promise.all([...netIds].map(async (id) => {
      try {
        const n = await docker.getNetwork(id).inspect();
        const cfgName = n.ConfigFrom?.Network || null;
        return {
          id: n.Id, name: n.Name, driver: n.Driver, scope: n.Scope, ingress: !!n.Ingress,
          internal: !!n.Internal, ipv6: !!n.EnableIPv6, configFrom: cfgName,
          subnets: (n.IPAM?.Config || []).map((c) => c.Subnet).filter(Boolean),
          configured: (info.Spec?.TaskTemplate?.Networks || []).some((x) => x.Target === id),
        };
      } catch { return { id, name: id.slice(0, 12), driver: '?', scope: '?', configured: true, subnets: [] }; }
    }))).sort((a, b) => (a.ingress - b.ingress) || a.name.localeCompare(b.name));
    const cnets = await containerNetworksOnNodes(
      running.filter((t) => t.containerId).map((t) => ({ nodeId: t.node.id, containerId: t.containerId }))
    ).catch(() => ({}));
    for (const t of running) {
      t.networks = networks
        .filter((n) => t.addresses[n.id]?.length || cnets[t.containerId]?.[n.name])
        .map((n) => {
          // Swarm attachments cover overlay networks; macvlan/ipvlan addresses come
          // from the container itself.
          const swarmIps = t.addresses[n.id] || [];
          const c = cnets[t.containerId]?.[n.name];
          const own = c ? [c.ip, c.ip6].filter(Boolean) : [];
          return { id: n.id, addresses: swarmIps.length ? swarmIps : own, mac: c?.mac || null };
        });
      delete t.addresses;
    }

    // Configs / secrets assigned to the service. Names only – secret contents are
    // never read here.
    const cs = info.Spec?.TaskTemplate?.ContainerSpec || {};
    const configs = (cs.Configs || []).map((c) => ({ name: c.ConfigName, target: c.File?.Name || null }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const secrets = (cs.Secrets || []).map((s) => ({ name: s.SecretName }))
      .sort((a, b) => a.name.localeCompare(b.name));

    // Named volumes mounted by the service, sized on a node that runs a task.
    const mounts = info.Spec?.TaskTemplate?.ContainerSpec?.Mounts || [];
    const anyNode = running[0]?.node?.id || null;
    const volumes = await Promise.all(
      mounts
        .filter((m) => m.Type === 'volume' && m.Source)
        .map(async (m) => ({
          name: m.Source,
          target: m.Target || null,
          bytes: await volumeSizeOnNode(anyNode, m.Source).catch(() => null),
        }))
    );

    res.json({ service: name, tasks: running, volumes, networks, configs, secrets, gpu: gpuRequestOf(info.Spec) });
  } catch (err) {
    next(err);
  }
});

export default router;
