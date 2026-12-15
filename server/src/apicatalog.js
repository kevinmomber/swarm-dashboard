import { ADMIN_ONLY_WRITE } from './auth.js';
import { VERSION } from './system.js';

/**
 * Maschinenlesbarer Katalog der API (für KI-Agenten und Skripte): wird beim Aufruf aus den
 * tatsächlich registrierten Express-Routen abgeleitet und enthält je Endpunkt die Mindestrolle.
 */
const mountOf = (layer) => {
  const src = layer.regexp?.source || '';
  if (layer.regexp?.fast_slash) return '';
  return src.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\\\//g, '/').replace(/\\(.)/g, '$1');
};

function walk(stack, base, out) {
  for (const layer of stack) {
    if (layer.route) {
      for (const m of Object.keys(layer.route.methods)) {
        if (m === '_all') continue;
        out.push({ method: m.toUpperCase(), path: `${base}${layer.route.path === '/' ? '' : layer.route.path}` || '/' });
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      walk(layer.handle.stack, base + mountOf(layer), out);
    }
  }
}

const minRole = (method, p) => {
  if (method === 'GET' || method === 'HEAD') return 'viewer';
  return ADMIN_ONLY_WRITE.some((re) => re.test(`/api${p}`)) ? 'admin' : 'operator';
};

export function buildCatalog(apiRouter, query = '') {
  const raw = [];
  walk(apiRouter.stack, '', raw);
  const seen = new Set();
  const q = String(query || '').toLowerCase();
  const endpoints = raw
    .filter((e) => !/^\/(auth)(\/|$)/.test(e.path) || e.path === '/auth/me')
    .filter((e) => !q || e.path.toLowerCase().includes(q))
    .filter((e) => { const k = `${e.method} ${e.path}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((e) => ({ ...e, minRole: minRole(e.method, e.path) }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return {
    name: 'Swarm Dashboard API', version: VERSION, base: '/api',
    auth: { scheme: 'Bearer', header: 'Authorization: Bearer <Token>', note: 'API-Token (sdt_…) unter Einstellungen → Authentifizierung erstellen; alternativ Access-Token des Identity Providers, wenn dort aktiviert. Die Rolle begrenzt die Rechte.' },
    roles: { viewer: 'nur lesen (GET)', operator: 'Änderungen an Services, Stacks, Containern usw.', admin: 'zusätzlich Einstellungen, PKI, Endpoints, Proxy' },
    notes: [
      'Antworten sind JSON; Fehler haben die Form {"error":"…"}.',
      'Zugangsdaten (Tokens, Benutzer, SSO) lassen sich nicht über API-Tokens verwalten.',
      'Löschende und ändernde Aktionen im Audit-Log erscheinen als „token:<Name>“.',
    ],
    count: endpoints.length,
    endpoints,
  };
}