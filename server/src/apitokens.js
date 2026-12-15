import crypto from 'node:crypto';
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './settings.js';

/*
 * API-Tokens für Automatisierung und KI-Agenten.
 *  - Format: "sdt_" + 32 Zufallsbytes (base64url). Gespeichert wird nur der SHA-256-Hash; der Klartext
 *    wird einmalig beim Erstellen angezeigt.
 *  - Jedes Token hat eine Rolle (viewer = nur lesen, operator, admin) und eine Laufzeit. Es kann
 *    jederzeit widerrufen werden. Aktionen erscheinen im Audit-Log als "token:<Name>".
 *  - Tokens dürfen keine Zugangsdaten erzeugen (Tokens, Benutzer, SSO): das verlangt eine Sitzung.
 */

const FILE = path.join(DATA_DIR, 'api-tokens.json');
const PREFIX = 'sdt_';
export const ROLES = ['viewer', 'operator', 'admin'];
const TOUCH_MS = 60_000;
let cache = null;
let writeTimer = null;

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

async function load() {
  if (cache) return cache;
  try { cache = JSON.parse(await readFile(FILE, 'utf8')); } catch { cache = { tokens: [] }; }
  if (!Array.isArray(cache.tokens)) cache.tokens = [];
  return cache;
}

async function persist() {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(FILE, JSON.stringify(cache, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(FILE, 0o600).catch(() => {});
}

const publicView = (t) => ({
  id: t.id, name: t.name, role: t.role, prefix: t.prefix, createdAt: t.createdAt, createdBy: t.createdBy,
  expiresAt: t.expiresAt, lastUsedAt: t.lastUsedAt || null, lastUsedIp: t.lastUsedIp || null, uses: t.uses || 0,
  expired: Boolean(t.expiresAt && Date.parse(t.expiresAt) < Date.now()),
});

export async function listTokens() {
  return (await load()).tokens.map(publicView).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export class TokenError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** @returns {{ token: string, info: object }} – der Klartext wird nur hier zurückgegeben. */
export async function createToken({ name, role = 'viewer', expiresInDays = 30, createdBy }) {
  const n = String(name || '').trim();
  if (!/^[\p{L}\p{N} ._@-]{1,60}$/u.test(n)) throw new TokenError('Name erforderlich (max. 60 Zeichen: Buchstaben, Ziffern, Leerzeichen, . _ @ -).');
  if (!ROLES.includes(role)) throw new TokenError('Ungültige Rolle.');
  let expiresAt = null;
  if (expiresInDays !== null && expiresInDays !== '' && expiresInDays !== undefined) {
    const d = Number(expiresInDays);
    if (!Number.isInteger(d) || d < 1 || d > 3650) throw new TokenError('Laufzeit: 1 bis 3650 Tage oder unbegrenzt.');
    expiresAt = new Date(Date.now() + d * 86_400_000).toISOString();
  }
  const a = await load();
  if (a.tokens.some((t) => t.name.toLowerCase() === n.toLowerCase())) throw new TokenError('Ein Token mit diesem Namen existiert bereits.');
  if (a.tokens.length >= 200) throw new TokenError('Maximal 200 Tokens.');
  const raw = PREFIX + crypto.randomBytes(32).toString('base64url');
  const rec = {
    id: crypto.randomBytes(5).toString('hex'), name: n, role, hash: sha(raw), prefix: raw.slice(0, PREFIX.length + 6),
    createdAt: new Date().toISOString(), createdBy: createdBy || null, expiresAt, lastUsedAt: null, lastUsedIp: null, uses: 0,
  };
  a.tokens.push(rec);
  await persist();
  return { token: raw, info: publicView(rec) };
}

export async function revokeToken(id) {
  const a = await load();
  const t = a.tokens.find((x) => x.id === id);
  if (!t) throw new TokenError('Token nicht gefunden.', 404);
  a.tokens = a.tokens.filter((x) => x.id !== id);
  await persist();
  return { name: t.name };
}

export const looksLikeToken = (s) => typeof s === 'string' && s.startsWith(PREFIX);

/** Prüft ein Token; liefert den Benutzerkontext oder null. */
export async function verifyApiToken(raw, ip) {
  if (!looksLikeToken(raw) || raw.length < 40 || raw.length > 100) return null;
  const a = await load();
  const h = sha(raw);
  const t = a.tokens.find((x) => x.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)));
  if (!t) return null;
  if (t.expiresAt && Date.parse(t.expiresAt) < Date.now()) return null;
  const now = Date.now();
  t.uses = (t.uses || 0) + 1;
  if (!t.lastUsedAt || now - Date.parse(t.lastUsedAt) > TOUCH_MS) {
    t.lastUsedAt = new Date(now).toISOString();
    t.lastUsedIp = ip || null;
    clearTimeout(writeTimer);
    writeTimer = setTimeout(() => persist().catch(() => {}), 2000);
  }
  return { username: `token:${t.name}`, role: t.role, via: 'token', tokenId: t.id };
}
