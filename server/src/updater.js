import { createReadStream, createWriteStream } from 'node:fs';
import { open, readFile, writeFile, mkdir, unlink, chmod, mkdtemp, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { docker, requireManager } from './docker.js';
import { DATA_DIR } from './settings.js';
import { VERSION, findSelfService } from './system.js';
import { loadTarToNode } from './cluster.js';

/*
 * Aktualisierung aus GitHub (Release "latest" mit swarm-dashboard-latest.tar):
 *   prüfen -> Paket laden -> SHA-256 und Tags prüfen -> Image auf alle Nodes laden ->
 *   Agent- und Dashboard-Service auf die neue Version stellen (rollierend).
 * Der Fortschritt liegt in einer Datei, damit die neue Instanz das Ergebnis nach dem
 * Neustart des Dashboards übernehmen kann. Das GitHub-Token wird nie ausgegeben.
 */

const DEFAULT_REPO = 'kevinmomber/swarm-dashboard';
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const ASSET_NAME = 'swarm-dashboard-latest.tar';
const MAX_TAR = 600 * 1024 * 1024;
const NOTES_MAX = 6000;
const STORE = path.join(DATA_DIR, 'update.json');
const JOBFILE = path.join(DATA_DIR, 'update-job.json');

const apiBase = () => (process.env.UPDATE_GITHUB_API || 'https://api.github.com').replace(/\/$/, '');
const webBase = () => (process.env.UPDATE_GITHUB_WEB || 'https://github.com').replace(/\/$/, '');

export class UpdateError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/* ------------------------------ Versionen ------------------------------ */

export function parseVersion(s) {
  const m = VERSION_RE.exec(String(s || '').trim());
  if (!m) return null;
  const pre = m[4] ? m[4].split('.').map((x) => (/^\d+$/.test(x) ? [0, Number(x), ''] : [1, 0, x])) : null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1; // Release > Vorabversion
  if (!b.pre) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]; const y = b.pre[i];
    if (!x) return -1;
    if (!y) return 1;
    for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  return 0;
}

/* ------------------------------- Speicher ------------------------------ */

let store = null;
async function loadStore() {
  if (store) return store;
  try { store = JSON.parse(await readFile(STORE, 'utf8')); } catch { store = {}; }
  return store;
}
async function saveStore() {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(STORE, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(STORE, 0o600).catch(() => {});
}

export async function repo() {
  const s = await loadStore();
  const v = (s.repo || process.env.UPDATE_REPO || DEFAULT_REPO).trim();
  return REPO_RE.test(v) ? v : DEFAULT_REPO;
}

export async function setRepo(value) {
  const v = String(value || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
  if (!REPO_RE.test(v)) throw new UpdateError('Repository im Format „Besitzer/Name“ angeben (z. B. kevinmomber/swarm-dashboard)');
  const s = await loadStore();
  s.repo = v; s.last = null;
  await saveStore();
  return v;
}

const clientId = async () => ((await loadStore()).clientId || process.env.UPDATE_GITHUB_CLIENT_ID || '').trim();

export async function githubState() {
  const s = await loadStore();
  return { loggedIn: Boolean(s.token), login: s.login || null, method: s.method || null, deviceFlow: Boolean(await clientId()) };
}

export async function logout() {
  const s = await loadStore();
  delete s.token; delete s.login; delete s.method; s.last = null;
  device = null;
  await saveStore();
  return githubState();
}

/* ------------------------------ GitHub-API ----------------------------- */

async function gh(pathname, { token, accept = 'application/vnd.github+json', raw = false } = {}) {
  const headers = { 'User-Agent': 'swarm-dashboard', Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try { res = await fetch(apiBase() + pathname, { headers, signal: AbortSignal.timeout(30000) }); }
  catch (e) { throw new UpdateError(`GitHub ist nicht erreichbar (${e.cause?.code || e.name}). Internetzugang prüfen.`, 502); }
  if (res.ok) return raw ? res.text() : res.json();
  if (res.status === 401) throw new UpdateError('GitHub hat die Anmeldung abgelehnt (Token ungültig, abgelaufen oder widerrufen). Bitte erneut anmelden.', 401);
  if (res.status === 403) {
    if (res.headers.get('x-ratelimit-remaining') === '0') throw new UpdateError('GitHub-Abfragelimit erreicht. Mit angemeldetem Konto gilt ein höheres Limit; sonst später erneut prüfen.', 429);
    throw new UpdateError('GitHub verweigert den Zugriff. Das Token braucht Lesezugriff auf das Repository.', 403);
  }
  if (res.status === 404) {
    throw new UpdateError(`Repository oder Release nicht gefunden.${token ? ' Das Token hat möglicherweise keinen Zugriff auf das Repository.' : ' Bei einem privaten Repository ist die Anmeldung bei GitHub nötig.'}`, 404);
  }
  throw new UpdateError(`GitHub antwortet mit HTTP ${res.status}.`, 502);
}

export async function loginWithToken(token) {
  const t = String(token || '').trim();
  if (!/^[A-Za-z0-9_-]{20,255}$/.test(t)) throw new UpdateError('Das Token hat kein gültiges Format.');
  const me = await gh('/user', { token: t });
  if (!me?.login) throw new UpdateError('Das Token gehört zu keinem GitHub-Konto.');
  await gh(`/repos/${await repo()}`, { token: t }); // Zugriff auf das Repository prüfen
  const s = await loadStore();
  s.token = t; s.login = me.login; s.method = 'token';
  await saveStore();
  return githubState();
}

/* ------------------------------- Device-Flow --------------------------- */

let device = null;

async function form(url, fields) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'swarm-dashboard' },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) { throw new UpdateError(`GitHub ist nicht erreichbar (${e.cause?.code || e.name}).`, 502); }
  if (!res.ok) throw new UpdateError(`GitHub-Anmeldung fehlgeschlagen (HTTP ${res.status}).`, 502);
  return res.json();
}

export async function deviceStart() {
  const cid = await clientId();
  if (!cid) throw new UpdateError('Die Anmeldung per Browser ist nicht eingerichtet (OAuth-App-Client-ID fehlt). Bitte ein Token verwenden.', 409);
  const r = await form(`${webBase()}/login/device/code`, { client_id: cid, scope: 'repo' });
  if (!r.device_code) throw new UpdateError(`GitHub hat keinen Anmeldecode geliefert: ${r.error_description || r.error || 'unbekannter Fehler'}`, 502);
  device = { code: r.device_code, cid, expires: Date.now() + (r.expires_in || 900) * 1000, interval: r.interval || 5 };
  return { userCode: r.user_code, verificationUri: r.verification_uri || `${webBase()}/login/device`, expiresIn: r.expires_in || 900, interval: device.interval };
}

export async function devicePoll() {
  if (!device) throw new UpdateError('Keine Anmeldung gestartet.', 409);
  if (Date.now() > device.expires) { device = null; return { status: 'expired' }; }
  const r = await form(`${webBase()}/login/oauth/access_token`, { client_id: device.cid, device_code: device.code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
  if (r.error === 'authorization_pending' || r.error === 'slow_down') return { status: 'pending', interval: r.interval || device.interval };
  if (r.error === 'expired_token') { device = null; return { status: 'expired' }; }
  if (r.error === 'access_denied') { device = null; return { status: 'denied' }; }
  if (r.error || !r.access_token) throw new UpdateError(`GitHub-Anmeldung fehlgeschlagen: ${r.error_description || r.error || 'keine Antwort'}`, 502);
  const me = await gh('/user', { token: r.access_token });
  const s = await loadStore();
  s.token = r.access_token; s.login = me?.login || ''; s.method = 'device';
  await saveStore();
  device = null;
  return { status: 'ok', ...(await githubState()) };
}

/* ------------------------------- Prüfung ------------------------------- */

export async function check() {
  const s = await loadStore();
  const r = await repo();
  const rel = await gh(`/repos/${r}/releases/tags/latest`, { token: s.token });
  let ver = /v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(rel.name || '')?.[1];
  if (!ver) { // Fallback: Version aus der package.json am Tag "latest"
    const pkg = await gh(`/repos/${r}/contents/server/package.json?ref=latest`, { token: s.token, accept: 'application/vnd.github.raw+json', raw: true });
    try { ver = JSON.parse(pkg).version; } catch { /* unten */ }
  }
  const latest = parseVersion(ver);
  if (!latest) throw new UpdateError('Die Version des Releases konnte nicht ermittelt werden (Titel „latest (v1.2.3)“ erwartet).', 502);
  const asset = (rel.assets || []).find((a) => a.name === ASSET_NAME);
  const cur = parseVersion(VERSION);
  const out = {
    checkedAt: new Date().toISOString(), repo: r, current: VERSION, latest: ver,
    available: !cur || compareVersions(latest, cur) > 0,
    notes: String(rel.body || '').slice(0, NOTES_MAX),
    url: rel.html_url || `${webBase()}/${r}/releases/tag/latest`,
    published: asset?.updated_at || rel.published_at || null,
    prerelease: Boolean(latest.pre),
    asset: asset ? { id: asset.id, name: asset.name, size: asset.size, digest: asset.digest || null, url: asset.url, download: asset.browser_download_url } : null,
  };
  s.last = out;
  await saveStore();
  return out;
}

export async function lastCheck() {
  const s = await loadStore();
  return s.last && s.last.repo === (await repo()) ? s.last : null;
}

/* ----------------------------- Eigener Service ------------------------- */

async function services() {
  const dash = await findSelfService();
  if (!dash) return { dash: null, agent: null };
  const all = await docker.listServices();
  const stack = dash.Spec?.Labels?.['com.docker.stack.namespace'];
  const agent = all.find((s) => s.Spec?.Labels?.['com.docker.stack.namespace'] === stack && s.Spec?.Mode?.Global && /agent/i.test(s.Spec?.Name || '')) || null;
  return { dash, agent };
}

const imageOf = (svc) => (svc?.Spec?.TaskTemplate?.ContainerSpec?.Image || '').split('@')[0];
const repoOf = (ref) => ref.replace(/:[^:/]*$/, '');

async function setServiceImage(svc, ref) {
  const service = docker.getService(svc.ID);
  const info = await service.inspect();
  const spec = structuredClone(info.Spec);
  spec.TaskTemplate.ContainerSpec.Image = ref;
  spec.TaskTemplate.ForceUpdate = (spec.TaskTemplate.ForceUpdate || 0) + 1;
  await service.update({ version: info.Version.Index, ...spec });
}

/** Ob und wie sich aus GitHub aktualisieren lässt (Image-Tar benötigt das lokale Image-Repository "swarm-dashboard"). */
export async function capability() {
  try { await requireManager(); } catch { return { ok: false, reason: 'Dieser Node ist kein Swarm-Manager.' }; }
  const { dash } = await services();
  if (!dash) return { ok: false, reason: 'Eigener Dashboard-Service nicht gefunden.' };
  const ref = imageOf(dash);
  if (repoOf(ref) !== 'swarm-dashboard') {
    return { ok: false, image: ref, reason: `Der Service nutzt das Registry-Image „${ref}“. Aktualisierung über die Registry („Image aus Registry neu laden“) oder das Release-Paket manuell laden.` };
  }
  return { ok: true, image: ref };
}

/* --------------------------------- Job --------------------------------- */

let job = null;
async function readJob() {
  if (job) return job;
  try { job = JSON.parse(await readFile(JOBFILE, 'utf8')); } catch { job = { state: 'idle' }; }
  return job;
}
async function writeJob(patch) {
  job = { ...(await readJob()), ...patch };
  await writeFile(JOBFILE, JSON.stringify(job), 'utf8').catch(() => {});
  return job;
}
let lastPersist = 0;
/** Fortschritt (0-100) und Detailtext; die Datei wird höchstens alle 700 ms geschrieben (außer bei orce). */
async function prog(pct, detail, force = false) {
  const j = await readJob();
  job = { ...j, pct: Math.max(j.pct || 0, Math.min(100, Math.round(pct))), ...(detail !== undefined ? { detail } : {}) };
  if (force || Date.now() - lastPersist > 700) {
    lastPersist = Date.now();
    await writeFile(JOBFILE, JSON.stringify(job), 'utf8').catch(() => {});
  }
}
const mb = (n) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

async function log(line, step) {
  const j = await readJob();
  const entry = `${new Date().toLocaleTimeString('de-DE')} ${line}`;
  await writeJob({ log: [...(j.log || []), entry].slice(-80), ...(step ? { step } : {}) });
}

/** Beim Start: eine vor dem Umstellen unterbrochene Aktualisierung als fehlgeschlagen markieren. */
export async function recoverOnStart() {
  const j = await readJob();
  if (j.state === 'running' && j.step !== 'Dienst aktualisieren') {
    await writeJob({ state: 'failed', finishedAt: new Date().toISOString(), message: 'Die Aktualisierung wurde durch einen Neustart des Dashboards unterbrochen. Es wurde nichts umgestellt.' });
  }
}

/** Laufende Aktualisierung abschließen (neue Version läuft) oder als fehlgeschlagen kennzeichnen (Swarm hat abgebrochen). */
export async function progress() {
  const j = await readJob();
  if (j.state !== 'running' || j.step !== 'Dienst aktualisieren') return j;
  if (j.kind === 'apply' && VERSION === j.tag) {
    await writeJob({ state: 'ok', pct: 100, detail: '', finishedAt: new Date().toISOString(), message: `Version ${VERSION} läuft.` });
  } else if (j.kind === 'rollback' && VERSION === j.tag) {
    await writeJob({ state: 'ok', pct: 100, detail: '', finishedAt: new Date().toISOString(), message: `Zurückgesetzt auf Version ${VERSION}.` });
  } else {
    try {
      const { dash } = await services();
      const st = (await docker.getService(dash.ID).inspect()).UpdateStatus?.State;
      if (st === 'paused' || st === 'rollback_started' || st === 'rollback_completed') {
        await writeJob({ state: 'failed', finishedAt: new Date().toISOString(), message: `Swarm hat die Aktualisierung abgebrochen (Status: ${st}). Der vorherige Stand läuft weiter.` });
      }
    } catch { /* Manager kurz nicht erreichbar */ }
  }
  return readJob();
}

/* -------------------------------- Download ----------------------------- */

async function download(asset, token, file, onProgress) {
  // Mit Token über die API (private Repos), sonst direkter Download-Link. Auf die Weiterleitung folgen wir ohne Zugangsdaten.
  const first = token ? { url: asset.url, headers: { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream' } } : { url: asset.download, headers: {} };
  let res = await fetch(first.url, { headers: { 'User-Agent': 'swarm-dashboard', ...first.headers }, redirect: 'manual' });
  for (let i = 0; i < 5 && res.status >= 300 && res.status < 400 && res.headers.get('location'); i++) {
    res = await fetch(new URL(res.headers.get('location'), first.url).href, { headers: { 'User-Agent': 'swarm-dashboard' }, redirect: 'manual' });
  }
  if (!res.ok || !res.body) throw new UpdateError(`Das Release-Paket konnte nicht geladen werden (HTTP ${res.status}).`, 502);
  const hash = crypto.createHash('sha256');
  let size = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (c) => {
    size += c.length; hash.update(c);
    onProgress?.(size);
    if (size > MAX_TAR) body.destroy(new UpdateError('Das Release-Paket ist größer als 600 MB und wird abgelehnt.', 502));
  });
  await pipeline(body, createWriteStream(file));
  return { size, sha256: hash.digest('hex') };
}

/** Liest manifest.json aus dem (unkomprimierten) docker-save-Tar, ohne die Datei komplett zu laden. */
async function tarManifest(file) {
  const fh = await open(file, 'r');
  try {
    const head = Buffer.alloc(512);
    let off = 0;
    for (let n = 0; n < 5000; n++) {
      const { bytesRead } = await fh.read(head, 0, 512, off);
      if (bytesRead < 512 || head.every((b) => b === 0)) break;
      const name = head.toString('utf8', 0, 100).replace(/\0.*$/s, '');
      const size = parseInt(head.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim() || '0', 8);
      if (name === 'manifest.json' && size < 1024 * 1024) {
        const buf = Buffer.alloc(size);
        await fh.read(buf, 0, size, off + 512);
        return JSON.parse(buf.toString('utf8'));
      }
      off += 512 + Math.ceil(size / 512) * 512;
    }
  } finally { await fh.close(); }
  throw new UpdateError('Das Paket enthält keine manifest.json und ist kein Docker-Image.', 502);
}

/* -------------------------------- Aktualisieren ------------------------- */

async function nodeIds() {
  const nodes = await docker.listNodes();
  return nodes.filter((n) => n.Status?.State === 'ready').map((n) => ({ id: n.ID, name: n.Description?.Hostname || n.ID.slice(0, 8) }));
}

async function run(tag, dryRun) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'swarmdash-update-'));
  const file = path.join(dir, ASSET_NAME);
  // Gewichtung der Schritte an der Gesamtanzeige (Prozent); der Probelauf hat nur zwei Schritte.
  const W = dryRun ? { dl: [0, 80], chk: [80, 100] } : { dl: [0, 50], chk: [50, 60], img: [60, 85], svc: [85, 100] };
  const at = (r, f) => r[0] + (r[1] - r[0]) * Math.max(0, Math.min(1, f));
  try {
    const last = await lastCheck();
    if (!last?.asset) throw new UpdateError('Kein Release-Paket in der letzten Prüfung gefunden.');
    const s = await loadStore();

    await log(`Lade ${last.asset.name} (${(last.asset.size / 1048576).toFixed(0)} MB) …`, 'Download');
    const total = last.asset.size || 0;
    const { size, sha256 } = await download(last.asset, s.token, file, (n) => prog(at(W.dl, total ? n / total : 0), `${mb(n)}${total ? ` von ${mb(total)}` : ''}`));
    await prog(W.dl[1], '', true);
    await log(`${(size / 1048576).toFixed(0)} MB geladen, SHA-256 ${sha256.slice(0, 12)}…`);

    await log('Prüfe Paket …', 'Prüfung');
    await prog(at(W.chk, 0.3), 'Prüfsumme und Inhalt', true);
    const expect = (last.asset.digest || '').replace(/^sha256:/, '');
    if (expect) {
      if (expect !== sha256) throw new UpdateError('Die Prüfsumme des Pakets stimmt nicht mit der von GitHub gemeldeten überein. Das Paket wird verworfen.', 502);
      await log('Prüfsumme stimmt mit GitHub überein.');
    } else {
      await log('Hinweis: GitHub liefert keine Prüfsumme zum Paket; nur der Inhalt wurde geprüft.');
    }
    const manifest = await tarManifest(file);
    const tags = manifest.flatMap((m) => m.RepoTags || []);
    if (!tags.includes(`swarm-dashboard:${tag}`)) throw new UpdateError(`Das Paket enthält das Image swarm-dashboard:${tag} nicht (enthalten: ${tags.join(', ') || 'keine Tags'}).`, 502);
    await log(`Image swarm-dashboard:${tag} im Paket gefunden.`);
    await prog(W.chk[1], '', true);

    if (dryRun) {
      await writeJob({ state: 'ok', pct: 100, detail: '', finishedAt: new Date().toISOString(), message: 'Probelauf erfolgreich: Paket geladen und geprüft. Es wurde nichts eingespielt.' });
      return;
    }

    const nodes = await nodeIds();
    await log(`Lade das Image auf ${nodes.length} Node(s) …`, 'Image laden');
    const totalBytes = Math.max(1, size * nodes.length);
    let sent = 0;
    let doneNodes = 0;
    const results = await Promise.all(nodes.map(async (n) => {
      try {
        await loadTarToNode(n.id, file, (b) => { sent += b; prog(at(W.img, sent / totalBytes), `${doneNodes} von ${nodes.length} Node(s) fertig · ${mb(sent)} von ${mb(totalBytes)}`); });
        doneNodes += 1;
        return { ...n, ok: true };
      } catch (e) { return { ...n, ok: false, error: e.message }; }
    }));
    await prog(W.img[1], '', true);
    for (const r of results) await log(r.ok ? `✓ ${r.name}` : `✗ ${r.name}: ${r.error}`);
    if (!results.some((r) => r.ok)) throw new UpdateError('Das Image konnte auf keinem Node geladen werden.', 502);
    const failed = results.filter((r) => !r.ok);
    if (failed.length) throw new UpdateError(`Das Image fehlt auf: ${failed.map((r) => r.name).join(', ')}. Es wurde nichts umgestellt.`, 502);

    const { dash, agent } = await services();
    const ref = `swarm-dashboard:${tag}`;
    await log('Stelle die Services um …', 'Dienst aktualisieren');
    await prog(at(W.svc, 0.1), 'Agent-Service wird umgestellt', true);
    if (agent) { await setServiceImage(agent, ref); await log(`Agent-Service auf ${ref} gestellt.`); }
    await writeJob({ switchedAt: new Date().toISOString(), pct: Math.round(at(W.svc, 0.5)), detail: 'Dashboard-Service wird umgestellt, der Neustart läuft' });
    await log(`Dashboard-Service auf ${ref} gestellt – rollierender Neustart (start-first), das Dashboard ist kurz nicht erreichbar.`);
    await setServiceImage(dash, ref);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function apply({ tag, dryRun = false }) {
  const cap = await capability();
  if (!cap.ok) throw new UpdateError(cap.reason, 409);
  const last = await lastCheck();
  if (!last?.available || last.latest !== tag) throw new UpdateError('Es liegt keine passende Prüfung vor. Bitte zuerst auf Updates prüfen und die gefundene Version wählen.', 409);
  const j = await readJob();
  if (j.state === 'running') throw new UpdateError('Es läuft bereits eine Aktualisierung.', 409);
  const steps = dryRun ? ['Download', 'Prüfung'] : ['Download', 'Prüfung', 'Image laden', 'Dienst aktualisieren'];
  await writeJob({ state: 'running', kind: 'apply', tag, previous: VERSION, dryRun, step: 'Start', steps, pct: 0, detail: 'Wird gestartet …', startedAt: new Date().toISOString(), finishedAt: null, switchedAt: null, message: '', log: [] });
  run(tag, dryRun).catch(async (e) => {
    await log(`Fehler: ${e.message}`);
    await writeJob({ state: 'failed', finishedAt: new Date().toISOString(), message: e.message });
  });
  return { ok: true };
}

export async function rollback() {
  const cap = await capability();
  if (!cap.ok) throw new UpdateError(cap.reason, 409);
  const j = await readJob();
  if (j.state === 'running') throw new UpdateError('Es läuft bereits eine Aktualisierung.', 409);
  const prev = j.previous;
  if (!prev || j.dryRun) throw new UpdateError('Es gibt keine Aktualisierung, die zurückgenommen werden kann.', 409);
  try { await docker.getImage(`swarm-dashboard:${prev}`).inspect(); }
  catch { throw new UpdateError(`Das Image swarm-dashboard:${prev} ist auf diesem Node nicht mehr vorhanden (z. B. durch „Images aufräumen“). Rücknahme nicht möglich.`, 409); }
  await writeJob({ state: 'running', kind: 'rollback', tag: prev, previous: j.tag, dryRun: false, step: 'Dienst aktualisieren', steps: ['Dienst aktualisieren'], pct: 20, detail: 'Services werden zurückgestellt', startedAt: new Date().toISOString(), finishedAt: null, message: '', log: [] });
  (async () => {
    const { dash, agent } = await services();
    const ref = `swarm-dashboard:${prev}`;
    if (agent) { await setServiceImage(agent, ref); await log(`Agent-Service auf ${ref} gestellt.`); }
    await writeJob({ pct: 50, detail: 'Dashboard-Service wird umgestellt, der Neustart läuft' });
    await log(`Dashboard-Service auf ${ref} gestellt – rollierender Neustart.`);
    await setServiceImage(dash, ref);
  })().catch(async (e) => {
    await log(`Fehler: ${e.message}`);
    await writeJob({ state: 'failed', finishedAt: new Date().toISOString(), message: e.message });
  });
  return { ok: true };
}

export async function status() {
  const j = await progress();
  return { current: VERSION, repo: await repo(), github: await githubState(), last: await lastCheck(), job: j, capability: await capability() };
}
