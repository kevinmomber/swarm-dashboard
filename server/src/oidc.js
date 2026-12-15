import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './settings.js';

/*
 * Single Sign-on per OpenID Connect (Authorization-Code-Ablauf mit PKCE), z. B. gegen den Identity Provider
 * von ForestDir (Keycloak). Das Dashboard ist ein vertraulicher Client: Der Browser wird zum Identity Provider
 * geleitet, dieser liefert einen Code zurück, den das Dashboard serverseitig gegen ein ID-Token tauscht und prüft
 * (Signatur über JWKS, Aussteller, Zielgruppe, Ablauf, Nonce). Die Rolle ergibt sich aus den Gruppen.
 * Es entsteht dieselbe Sitzung wie bei der lokalen Anmeldung; lokale Konten bleiben als Notzugang erhalten.
 */

const FILE = path.join(DATA_DIR, 'sso.json');
const ROLE_LEVEL = { viewer: 1, operator: 2, admin: 3 };
export const DEFAULT_ROLE_MAP = 'admin=swarmdash-admins;operator=swarmdash-operators;viewer=swarmdash-viewers';
const ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384'];
const STATE_TTL_MS = 10 * 60_000;
const TICKET_TTL_MS = 60_000;
const DEFAULTS = { enabled: false, issuer: '', clientId: '', clientSecret: '', redirectUri: '', groupsClaim: 'groups', roleMap: DEFAULT_ROLE_MAP, label: 'ForestDir', caPem: '', acceptBearer: false, bearerAudience: '' };

export class SsoError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/* -------------------------------- Konfiguration ------------------------------- */

let cfg = null;
async function load() {
  if (cfg) return cfg;
  try { cfg = { ...DEFAULTS, ...JSON.parse(await readFile(FILE, 'utf8')) }; } catch { cfg = { ...DEFAULTS }; }
  return cfg;
}
async function persist() {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(FILE, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(FILE, 0o600).catch(() => {});
}

const isLoopback = (h) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(h);

export function parseRoleMap(text) {
  const out = {};
  for (const part of String(text || '').split(';')) {
    const [role, groups = ''] = part.split('=');
    const r = (role || '').trim().toLowerCase();
    if (ROLE_LEVEL[r]) out[r] = groups.split(',').map((g) => g.trim().toLowerCase()).filter(Boolean);
  }
  return out;
}

function validateCa(pem) {
  const blocks = String(pem || '').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  if (!blocks.length) throw new SsoError('Das CA-Zertifikat muss im PEM-Format vorliegen („-----BEGIN CERTIFICATE-----“).');
  for (const b of blocks) {
    try { new crypto.X509Certificate(b); } catch { throw new SsoError('Das CA-Zertifikat ist ungültig.'); }
  }
  return blocks.join('\n');
}

export async function publicConfig() {
  const c = await load();
  return {
    enabled: c.enabled, issuer: c.issuer, clientId: c.clientId, hasSecret: Boolean(c.clientSecret), redirectUri: c.redirectUri,
    groupsClaim: c.groupsClaim, roleMap: c.roleMap, label: c.label, hasCa: Boolean(c.caPem), acceptBearer: Boolean(c.acceptBearer), bearerAudience: c.bearerAudience || '',
    configured: Boolean(c.issuer && c.clientId && c.clientSecret),
  };
}

/** Für die Anmeldeseite (öffentlich): nur ob und mit welcher Beschriftung. */
export async function loginInfo() {
  const c = await load();
  return { enabled: Boolean(c.enabled && c.issuer && c.clientId && c.clientSecret), label: c.label || 'ForestDir' };
}

export async function saveConfig(patch) {
  const c = await load();
  const next = { ...c };
  if (patch.issuer !== undefined) {
    const v = String(patch.issuer).trim().replace(/\/+$/, '');
    if (v) {
      let u; try { u = new URL(v); } catch { throw new SsoError('Der Aussteller ist keine gültige Adresse.'); }
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) throw new SsoError('Der Identity Provider muss per HTTPS erreichbar sein.');
    }
    next.issuer = v;
  }
  if (patch.clientId !== undefined) {
    const v = String(patch.clientId).trim();
    if (v && !/^[\w.@:-]{1,100}$/.test(v)) throw new SsoError('Ungültige Client-ID.');
    next.clientId = v;
  }
  if (patch.clientSecret) next.clientSecret = String(patch.clientSecret).trim().slice(0, 500);
  if (patch.redirectUri !== undefined) {
    const v = String(patch.redirectUri).trim();
    if (v) {
      let u; try { u = new URL(v); } catch { throw new SsoError('Die Rückleitungsadresse ist ungültig.'); }
      if (!/\/api\/auth\/oidc\/callback$/.test(u.pathname)) throw new SsoError('Die Rückleitungsadresse muss auf …/api/auth/oidc/callback enden.');
    }
    next.redirectUri = v;
  }
  if (patch.groupsClaim !== undefined) {
    const v = String(patch.groupsClaim).trim() || 'groups';
    if (!/^[\w.:-]{1,60}$/.test(v)) throw new SsoError('Ungültiger Claim-Name.');
    next.groupsClaim = v;
  }
  if (patch.roleMap !== undefined) {
    const v = String(patch.roleMap).trim() || DEFAULT_ROLE_MAP;
    if (!Object.keys(parseRoleMap(v)).length) throw new SsoError('Die Rollenzuordnung ist leer. Format: admin=gruppe1,gruppe2;operator=gruppe3;viewer=gruppe4');
    next.roleMap = v;
  }
  if (patch.label !== undefined) next.label = String(patch.label).trim().slice(0, 40) || 'ForestDir';
  if (patch.caPem !== undefined) next.caPem = String(patch.caPem).trim() ? validateCa(patch.caPem) : '';
  if (patch.acceptBearer !== undefined) next.acceptBearer = Boolean(patch.acceptBearer);
  if (patch.bearerAudience !== undefined) {
    const v = String(patch.bearerAudience).trim();
    if (v && !/^[\w.@:/-]{1,200}$/.test(v)) throw new SsoError('Ungültige Zielgruppe (Audience).');
    next.bearerAudience = v;
  }
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (next.enabled && !(next.issuer && next.clientId && next.clientSecret)) {
    throw new SsoError('Zum Aktivieren werden Aussteller, Client-ID und Client-Geheimnis benötigt.');
  }
  cfg = next;
  disc = null; jwks = null; bearerCache.clear();
  await persist();
  return publicConfig();
}

/* ---------------------------------- HTTP ---------------------------------- */

function request(urlStr, { method = 'GET', headers = {}, body } = {}, c) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(urlStr); } catch { return reject(new SsoError('Ungültige Adresse des Identity Providers.')); }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) return reject(new SsoError('Der Identity Provider muss per HTTPS erreichbar sein.'));
    const lib = u.protocol === 'https:' ? https : http;
    const opts = { method, headers: { 'User-Agent': 'swarm-dashboard', Accept: 'application/json', ...headers }, timeout: 10_000 };
    if (u.protocol === 'https:' && c.caPem) opts.ca = [...tls.rootCertificates, c.caPem];
    const req = lib.request(u, opts, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (d) => { size += d.length; if (size > 2_000_000) { req.destroy(); reject(new SsoError('Antwort des Identity Providers zu groß.', 502)); } else chunks.push(d); });
      res.on('end', () => {
        if (res.statusCode >= 300) return reject(new SsoError(`Der Identity Provider hat die Anfrage abgelehnt (HTTP ${res.statusCode}).`, 502));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new SsoError('Ungültige Antwort des Identity Providers.', 502)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => reject(e instanceof SsoError ? e : new SsoError(
      /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|certificate/i.test(`${e.code} ${e.message}`)
        ? 'Das Zertifikat des Identity Providers wird nicht anerkannt. Bitte das CA-Zertifikat hinterlegen.'
        : `Der Identity Provider ist nicht erreichbar (${e.code || e.message}).`, 502)));
    if (body) req.write(body);
    req.end();
  });
}

let disc = null;
let jwks = null;

export async function discovery(force = false) {
  const c = await load();
  if (!c.issuer) throw new SsoError('Kein Aussteller konfiguriert.');
  if (!force && disc && Date.now() - disc.at < 600_000) return disc.data;
  const d = await request(`${c.issuer}/.well-known/openid-configuration`, {}, c);
  if (String(d.issuer || '').replace(/\/+$/, '') !== c.issuer) throw new SsoError('Der Aussteller des Identity Providers stimmt nicht mit der Konfiguration überein.');
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) if (!d[k]) throw new SsoError('Die Discovery des Identity Providers ist unvollständig.');
  disc = { at: Date.now(), data: d };
  return d;
}

async function keys(kid, force = false) {
  const c = await load();
  const d = await discovery();
  const have = jwks?.keys.find((k) => !kid || k.kid === kid);
  if (!force && have && Date.now() - jwks.at < 600_000) return jwks.keys;
  if (jwks && Date.now() - jwks.tried < 30_000 && !have) throw new SsoError('Unbekannter Signaturschlüssel im ID-Token.');
  const tried = Date.now();
  const set = await request(d.jwks_uri, {}, c);
  jwks = { at: Date.now(), tried, keys: Array.isArray(set.keys) ? set.keys : [] };
  return jwks.keys;
}

/** Verbindungsprüfung für die Einstellungen. */
export async function testConnection() {
  const d = await discovery(true);
  await keys(null, true);
  return { ok: true, issuer: d.issuer, authorization: d.authorization_endpoint, endSession: Boolean(d.end_session_endpoint), keys: jwks.keys.length };
}

/* ----------------------------------- JWT ----------------------------------- */

const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (s) => Buffer.from(s, 'base64url');

function verifyJwtSignature(token, jwk, alg) {
  const [h, p, s] = token.split('.');
  const data = Buffer.from(`${h}.${p}`);
  const sig = fromB64u(s);
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const hash = `sha${alg.slice(-3)}`;
  if (alg.startsWith('RS')) return jwk.kty === 'RSA' && crypto.verify(hash, data, key, sig);
  if (alg.startsWith('PS')) return jwk.kty === 'RSA' && crypto.verify(hash, data, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }, sig);
  return jwk.kty === 'EC' && crypto.verify(hash, data, { key, dsaEncoding: 'ieee-p1363' }, sig);
}

/** Gemeinsame Prüfung eines JWT: Verfahren, Signatur (JWKS), Aussteller und Ablauf. */
async function verifySignedJwt(token) {
  const c = await load();
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new SsoError('Das Token ist ungültig.');
  let header; let claims;
  try { header = JSON.parse(fromB64u(parts[0]).toString()); claims = JSON.parse(fromB64u(parts[1]).toString()); }
  catch { throw new SsoError('Das Token ist ungültig.'); }
  if (!ALGS.includes(header.alg)) throw new SsoError('Das Token ist mit einem nicht zugelassenen Verfahren signiert.');
  let list = await keys(header.kid);
  let jwk = list.find((k) => (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig'));
  if (!jwk) { list = await keys(header.kid, true); jwk = list.find((k) => (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig')); }
  if (!jwk) throw new SsoError('Unbekannter Signaturschlüssel im Token.');
  let ok = false;
  try { ok = verifyJwtSignature(parts.join('.'), jwk, header.alg); } catch { ok = false; }
  if (!ok) throw new SsoError('Die Signatur des Tokens ist ungültig.');
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp === undefined || claims.iss === undefined) throw new SsoError('Das Token ist unvollständig.');
  if (String(claims.iss).replace(/\/+$/, '') !== c.issuer) throw new SsoError('Das Token stammt von einem anderen Aussteller.');
  if (Number(claims.exp) + 30 < now) throw new SsoError('Das Token ist abgelaufen.');
  if (claims.nbf !== undefined && Number(claims.nbf) - 30 > now) throw new SsoError('Das Token ist noch nicht gültig.');
  return claims;
}

export async function validateIdToken(token, nonce) {
  const c = await load();
  const claims = await verifySignedJwt(token);
  const now = Math.floor(Date.now() / 1000);
  for (const k of ['iat', 'sub', 'aud']) if (claims[k] === undefined) throw new SsoError('Das ID-Token ist unvollständig.');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(c.clientId)) throw new SsoError('Das ID-Token ist nicht für dieses Dashboard ausgestellt.');
  if (aud.length > 1 && claims.azp !== c.clientId) throw new SsoError('Das ID-Token ist nicht für dieses Dashboard ausgestellt.');
  if (Number(claims.iat) - 30 > now) throw new SsoError('Das ID-Token ist noch nicht gültig.');
  const a = Buffer.from(String(claims.nonce || '')); const b = Buffer.from(nonce);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new SsoError('Das ID-Token passt nicht zu dieser Anmeldung (Nonce).');
  return claims;
}

/**
 * Access-Token des Identity Providers als Bearer (Maschinenkonten, KI-Agenten): nur wenn aktiviert.
 * Verlangt gültige Signatur, Aussteller, Ablauf, die konfigurierte Zielgruppe und eine Rolle aus den Gruppen.
 * ID-Tokens werden abgelehnt. Liefert den Benutzerkontext oder null (nie eine Ausnahme).
 */
const bearerCache = new Map();
export async function validateAccessToken(token) {
  const c = await load();
  if (!c.enabled || !c.acceptBearer || !c.issuer || !c.clientId || String(token || '').length > 8192) return null;
  const key = crypto.createHash('sha256').update(token).digest('hex');
  const hit = bearerCache.get(key);
  if (hit && hit.until > Date.now()) return hit.user;
  try {
    const claims = await verifySignedJwt(token);
    if (claims.typ === 'ID') return null;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(c.bearerAudience || c.clientId)) return null;
    const name = String(claims.preferred_username || claims.client_id || claims.azp || '').trim();
    if (!name || name.length > 64 || !/^[\p{L}\p{N}._@-]+$/u.test(name)) return null;
    const role = roleFor(groupsOf(claims, c.groupsClaim), parseRoleMap(c.roleMap));
    if (!role) return null;
    const user = { username: `idp:${name}`, role, via: 'idp' };
    if (bearerCache.size > 200) bearerCache.clear();
    bearerCache.set(key, { user, until: Math.min(Number(claims.exp) * 1000, Date.now() + 60_000) });
    return user;
  } catch { return null; }
}

/* ------------------------------- Anmeldeablauf ------------------------------ */

export function newFlow() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { state: crypto.randomBytes(24).toString('base64url'), nonce: crypto.randomBytes(24).toString('base64url'), verifier, challenge: b64u(crypto.createHash('sha256').update(verifier).digest()) };
}

export async function authorizationUrl(flow, redirectUri) {
  const c = await load();
  const d = await discovery();
  const q = new URLSearchParams({ response_type: 'code', client_id: c.clientId, redirect_uri: redirectUri, scope: 'openid profile email', state: flow.state, nonce: flow.nonce, code_challenge: flow.challenge, code_challenge_method: 'S256' });
  return d.authorization_endpoint + (d.authorization_endpoint.includes('?') ? '&' : '?') + q.toString();
}

export async function exchangeCode(code, verifier, redirectUri) {
  const c = await load();
  const d = await discovery();
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }).toString();
  const basic = Buffer.from(`${encodeURIComponent(c.clientId)}:${encodeURIComponent(c.clientSecret)}`).toString('base64');
  const r = await request(d.token_endpoint, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}`, 'Content-Length': Buffer.byteLength(body) } }, c);
  if (!r.id_token) throw new SsoError('Der Identity Provider hat kein ID-Token geliefert.', 502);
  return r;
}

export function signState(flow, secret) {
  const body = b64u(JSON.stringify({ st: flow.state, n: flow.nonce, cv: flow.verifier, exp: Date.now() + STATE_TTL_MS }));
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
}

export function readState(cookie, state, secret) {
  const fail = () => new SsoError('Die Anmeldung ist abgelaufen oder wurde nicht in diesem Browser gestartet. Bitte erneut versuchen.');
  if (!cookie || !state || !cookie.includes('.')) throw fail();
  const [body, sig] = cookie.split('.');
  const expect = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) throw fail();
  let p; try { p = JSON.parse(fromB64u(body).toString()); } catch { throw fail(); }
  if (!p.exp || p.exp < Date.now()) throw fail();
  const a = Buffer.from(String(p.st)); const b = Buffer.from(String(state));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new SsoError('Ungültiger Anmeldezustand. Bitte erneut versuchen.');
  return { nonce: p.n, verifier: p.cv };
}

/* ----------------------------- Rollen und Benutzer ---------------------------- */

export function groupsOf(claims, claim) {
  let g = claims[claim] ?? [];
  if (typeof g === 'string') g = [g];
  if (!Array.isArray(g)) return [];
  return g.map((x) => String(x).trim().replace(/^\/+|\/+$/g, '').split('/').pop().toLowerCase()).filter(Boolean);
}

export function roleFor(groups, roleMap) {
  const have = new Set(groups);
  let best = null;
  for (const [role, names] of Object.entries(roleMap)) {
    if (names.some((n) => have.has(n)) && (!best || ROLE_LEVEL[role] > ROLE_LEVEL[best])) best = role;
  }
  return best;
}

/** Dashboard-Benutzer aus den Claims; wirft ohne passende Gruppe. */
export async function identity(claims) {
  const c = await load();
  const user = String(claims.preferred_username || '').trim();
  if (!user || user.length > 64 || !/^[\p{L}\p{N}._@-]+$/u.test(user)) throw new SsoError('Das Konto liefert keinen gültigen Benutzernamen.');
  const role = roleFor(groupsOf(claims, c.groupsClaim), parseRoleMap(c.roleMap));
  if (!role) {
    const names = Object.values(parseRoleMap(c.roleMap)).flat();
    throw new SsoError(`Dieses Konto ist keiner Dashboard-Rolle zugeordnet (Gruppen: ${names.join(', ')}).`, 403);
  }
  return { username: user, role, via: 'sso', display: String(claims.name || user).slice(0, 100) };
}

export async function logoutUrl(returnTo) {
  const c = await load();
  if (!c.enabled) return null;
  const d = await discovery().catch(() => null);
  if (!d?.end_session_endpoint) return null;
  const q = new URLSearchParams({ client_id: c.clientId, post_logout_redirect_uri: returnTo });
  return d.end_session_endpoint + (d.end_session_endpoint.includes('?') ? '&' : '?') + q.toString();
}

/* ------------------------------ Einmal-Tickets ------------------------------ */

const tickets = new Map();
export function putTicket(payload) {
  const now = Date.now();
  for (const [k, v] of tickets) if (v.exp < now) tickets.delete(k);
  if (tickets.size > 500) tickets.clear();
  const t = crypto.randomBytes(24).toString('base64url');
  tickets.set(t, { ...payload, exp: now + TICKET_TTL_MS });
  return t;
}
export function takeTicket(t) {
  const v = tickets.get(String(t || ''));
  tickets.delete(String(t || ''));
  return v && v.exp >= Date.now() ? v : null;
}
