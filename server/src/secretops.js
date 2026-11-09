import { docker } from './docker.js';

/*
 * Swarm-Secrets sind unveränderlich. "Bearbeiten" wird deshalb als Rotation umgesetzt:
 *   1. neues Secret mit neuem Wert anlegen
 *   2. alle nutzenden Services darauf umstellen (Mount-Pfad im Container bleibt gleich,
 *      die Umstellung löst einen rollierenden Neustart aus)
 *   3. altes Secret entfernen
 * Modus "keep" behält den Namen (Zwischenschritt über ein temporäres Secret, 2 Rollouts),
 * Modus "version" benennt in <name>.v<zeitstempel> um (1 Rollout).
 */

const refs = (svc) => svc.Spec?.TaskTemplate?.ContainerSpec?.Secrets || [];

export async function servicesUsingSecret(secretId) {
  const services = await docker.listServices();
  return services
    .filter((s) => refs(s).some((r) => r.SecretID === secretId))
    .map((s) => ({ id: s.ID, name: s.Spec?.Name }));
}

/** Map secretId -> [{id,name}] für die Listenansicht. */
export async function secretUsageMap() {
  const services = await docker.listServices();
  const map = new Map();
  for (const s of services) {
    for (const r of refs(s)) {
      if (!map.has(r.SecretID)) map.set(r.SecretID, []);
      map.get(r.SecretID).push({ id: s.ID, name: s.Spec?.Name });
    }
  }
  return map;
}

async function repoint(serviceId, fromId, to) {
  const svc = docker.getService(serviceId);
  const info = await svc.inspect();
  const spec = structuredClone(info.Spec);
  const list = spec.TaskTemplate.ContainerSpec.Secrets || [];
  let changed = false;
  for (const r of list) {
    if (r.SecretID !== fromId) continue;
    // Pfad im Container fest halten, auch wenn der Secret-Name wechselt.
    if (!r.File) r.File = { Name: r.SecretName, UID: '0', GID: '0', Mode: 0o444 };
    r.SecretID = to.id;
    r.SecretName = to.name;
    changed = true;
  }
  if (!changed) return false;
  spec.TaskTemplate.ForceUpdate = (spec.TaskTemplate.ForceUpdate || 0) + 1;
  await svc.update({ version: info.Version.Index, ...spec });
  return true;
}

async function create(name, b64, labels) {
  const r = await docker.createSecret({ Name: name, Data: b64, Labels: labels || {} });
  return { id: r.id || r.ID, name };
}

/**
 * @returns {{ id, name, mode, services: string[], steps: string[] }}
 */
export async function rotateSecret(oldId, { dataB64, mode = 'keep' }) {
  if (!dataB64) throw Object.assign(new Error('Wert erforderlich'), { status: 400 });
  if (mode !== 'keep' && mode !== 'version') throw Object.assign(new Error('Ungültiger Modus'), { status: 400 });

  const old = await docker.getSecret(oldId).inspect();
  const name = old.Spec?.Name;
  const labels = old.Spec?.Labels || {};
  const users = await servicesUsingSecret(old.ID);
  const steps = [];
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);

  // Ohne Nutzer: einfach ersetzen.
  if (users.length === 0) {
    await docker.getSecret(old.ID).remove();
    steps.push('Altes Secret entfernt');
    const nw = await create(mode === 'version' ? `${name}.v${stamp}` : name, dataB64, labels);
    steps.push(`Neues Secret „${nw.name}" angelegt`);
    return { id: nw.id, name: nw.name, mode, services: [], steps };
  }

  // Zwischenschritt: neues Secret (bei "keep" unter temporärem Namen).
  const first = await create(mode === 'version' ? `${name}.v${stamp}` : `${name}.rot${stamp}`, dataB64, labels);
  steps.push(`Neues Secret „${first.name}" angelegt`);

  const failed = [];
  for (const u of users) {
    try { await repoint(u.id, old.ID, first); steps.push(`Service „${u.name}" umgestellt`); }
    catch (e) { failed.push(`${u.name}: ${e.message}`); }
  }
  if (failed.length) {
    // Altes Secret bleibt bestehen, damit nichts ausfällt; bereits umgestellte Services laufen mit dem neuen.
    const err = new Error(`Umstellung unvollständig – altes Secret bleibt erhalten. Fehler: ${failed.join('; ')}`);
    err.status = 409;
    throw err;
  }

  await docker.getSecret(old.ID).remove();
  steps.push('Altes Secret entfernt');
  if (mode === 'version') return { id: first.id, name: first.name, mode, services: users.map((u) => u.name), steps };

  // "keep": Original-Name wieder belegen und Services ein zweites Mal umstellen.
  const final = await create(name, dataB64, labels);
  steps.push(`Secret „${name}" mit Originalnamen neu angelegt`);
  for (const u of users) {
    try { await repoint(u.id, first.id, final); steps.push(`Service „${u.name}" auf Originalnamen umgestellt`); }
    catch (e) { failed.push(`${u.name}: ${e.message}`); }
  }
  if (failed.length) {
    const err = new Error(`Wert rotiert, aber Rückstellung auf den Originalnamen teilweise fehlgeschlagen (Services laufen mit „${first.name}"). Fehler: ${failed.join('; ')}`);
    err.status = 409;
    throw err;
  }
  await docker.getSecret(first.id).remove().catch(() => steps.push(`Hinweis: Zwischen-Secret „${first.name}" konnte nicht entfernt werden`));
  steps.push('Zwischen-Secret entfernt');
  return { id: final.id, name, mode, services: users.map((u) => u.name), steps };
}
