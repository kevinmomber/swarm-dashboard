import { Router } from 'express';
import {
  authStatus, setEnabled, listUsers, createUser, deleteUser, changePassword,
  verifyLogin, issueToken, verifyToken, isEnabled, sessionSecret, clientIpOf,
} from '../auth.js';
import { recordAuth } from '../audit.js';
import * as sso from '../oidc.js';
import * as tokens from '../apitokens.js';

const router = Router();

const bearer = (req) => {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
};

const clientIp = clientIpOf;

/** Während der Einrichtung (Authentifizierung aus) sind Admin-Endpunkte offen; danach genügt jeder Administrator. */
async function guardAdmin(req, res, next) {
  if (!(await isEnabled())) return next();
  const user = await verifyToken(bearer(req), clientIp(req));
  if (!user) return res.status(401).json({ error: 'Nicht authentifiziert' });
  if (user.role !== 'admin') return res.status(403).json({ error: 'Adminrecht erforderlich' });
  req.user = user;
  next();
}

/** Wie guardAdmin, aber nur für Sitzungen: API-Tokens (auch mit Rolle admin) dürfen keine Zugangsdaten erzeugen oder ändern. */
async function guardSessionAdmin(req, res, next) {
  if (!(await isEnabled())) return next();
  const user = await verifyToken(bearer(req), clientIp(req));
  if (!user) return res.status(401).json({ error: 'Nicht authentifiziert' });
  if (user.role !== 'admin') return res.status(403).json({ error: 'Adminrecht erforderlich' });
  if (user.via === 'token' || user.via === 'idp') return res.status(403).json({ error: 'Dafür ist eine Anmeldung als Administrator nötig. API-Tokens und Tokens des Identity Providers dürfen keine Zugangsdaten verwalten.' });
  req.user = user;
  next();
}

async function requireToken(req, res, next) {
  const user = await verifyToken(bearer(req), clientIp(req));
  if (!user) return res.status(401).json({ error: 'Nicht authentifiziert' });
  req.user = user;
  next();
}

router.get('/status', async (req, res, next) => {
  try { res.json({ ...(await authStatus()), sso: await sso.loginInfo() }); } catch (err) { next(err); }
});

router.post('/login', async (req, res, next) => {
  const started = Date.now();
  try {
    const { username, password } = req.body || {};
    const user = await verifyLogin(username, password);
    if (!user) {
      await recordAuth({ event: 'login', username, status: 401, ms: Date.now() - started, ip: clientIp(req) });
      return res.status(401).json({ error: 'Benutzername oder Passwort falsch' });
    }
    const body = { token: await issueToken(user), user };
    await recordAuth({ event: 'login', username: user.username, status: 200, ms: Date.now() - started, ip: clientIp(req) });
    res.json(body);
  } catch (err) { next(err); }
});

router.get('/me', async (req, res, next) => {
  try {
    if (!(await isEnabled())) return res.json({ enabled: false, user: null });
    const user = await verifyToken(bearer(req), clientIp(req));
    if (!user) return res.status(401).json({ error: 'Nicht authentifiziert' });
    res.json({ enabled: true, user });
  } catch (err) { next(err); }
});

router.post('/logout', (req, res) => res.json({ ok: true }));

router.get('/users', guardAdmin, async (req, res, next) => {
  try { res.json(await listUsers()); } catch (err) { next(err); }
});
router.post('/users', guardSessionAdmin, async (req, res, next) => {
  try {
    const { username, password, role } = req.body || {};
    res.json(await createUser(username, password, ['admin', 'operator', 'viewer'].includes(role) ? role : 'admin'));
  } catch (err) { next(err); }
});
router.delete('/users/:username', guardSessionAdmin, async (req, res, next) => {
  try { await deleteUser(req.params.username); res.json({ ok: true }); } catch (err) { next(err); }
});

router.post('/password', requireToken, async (req, res, next) => {
  try {
    if (req.user.via === 'token' || req.user.via === 'idp' || req.user.via === 'sso') return res.status(400).json({ error: 'Das Kennwort dieses Zugangs wird nicht im Dashboard verwaltet.' });
    const { username, password } = req.body || {};
    const target = username && req.user.role === 'admin' ? username : req.user.username;
    await changePassword(target, password);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post('/enable', guardSessionAdmin, async (req, res, next) => {
  try { res.json(await setEnabled(Boolean(req.body?.enabled))); } catch (err) { next(err); }
});

/* ------------------------------ Single Sign-on (OIDC) ------------------------------ */

/** Ursprung und Pfadpräfix hinter einem Reverse Proxy (Traefik: X-Forwarded-*). */
function originOf(req) {
  const first = (v) => String(v || '').split(',')[0].trim();
  const proto = first(req.headers['x-forwarded-proto']) || req.protocol;
  const host = first(req.headers['x-forwarded-host']) || req.headers.host;
  const prefix = first(req.headers['x-forwarded-prefix']).replace(/\/+$/, '');
  return { origin: `${proto}://${host}`, prefix, secure: proto === 'https' };
}
async function redirectUriFor(req) {
  const { redirectUri } = await sso.publicConfig();
  const o = originOf(req);
  return redirectUri || `${o.origin}${o.prefix}/api/auth/oidc/callback`;
}
const cookieOf = (req, name) => (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) || null;
const back = (req, res, params) => {
  const { prefix } = originOf(req);
  res.redirect(302, `${prefix}/?${new URLSearchParams(params)}`);
};
const publicMessage = (e) => (e instanceof sso.SsoError ? e.message : 'Die Anmeldung ist fehlgeschlagen. Bitte erneut versuchen.');

router.get('/oidc/config', async (req, res, next) => {
  try { res.json(await sso.loginInfo()); } catch (err) { next(err); }
});

router.get('/oidc/login', async (req, res) => {
  try {
    if (!(await sso.loginInfo()).enabled) return back(req, res, { sso_error: 'Single Sign-on ist nicht aktiviert.' });
    const flow = sso.newFlow();
    const url = await sso.authorizationUrl(flow, await redirectUriFor(req));
    const o = originOf(req);
    res.setHeader('Set-Cookie', `sd_oidc=${sso.signState(flow, await sessionSecret())}; HttpOnly; SameSite=Lax; Path=${o.prefix}/api/auth/oidc; Max-Age=600${o.secure ? '; Secure' : ''}`);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, url);
  } catch (e) { back(req, res, { sso_error: publicMessage(e) }); }
});

router.get('/oidc/callback', async (req, res) => {
  const started = Date.now();
  const o = originOf(req);
  res.setHeader('Set-Cookie', `sd_oidc=; HttpOnly; SameSite=Lax; Path=${o.prefix}/api/auth/oidc; Max-Age=0${o.secure ? '; Secure' : ''}`);
  res.setHeader('Cache-Control', 'no-store');
  let who = null;
  try {
    const { code, state, error } = req.query;
    if (error) throw new sso.SsoError(error === 'access_denied' ? 'Die Anmeldung wurde abgelehnt.' : 'Der Identity Provider hat die Anmeldung abgebrochen.');
    if (!code || typeof code !== 'string') throw new sso.SsoError('Die Antwort des Identity Providers ist unvollständig.');
    const st = sso.readState(cookieOf(req, 'sd_oidc'), String(state || ''), await sessionSecret());
    const tok = await sso.exchangeCode(code, st.verifier, await redirectUriFor(req));
    const claims = await sso.validateIdToken(tok.id_token, st.nonce);
    who = String(claims.preferred_username || '').slice(0, 64) || null;
    const user = await sso.identity(claims);
    const ticket = sso.putTicket({ token: await issueToken(user), user: { username: user.username, role: user.role, via: 'sso', display: user.display } });
    await recordAuth({ event: 'sso-login', username: user.username, status: 200, ms: Date.now() - started, ip: clientIp(req), detail: user.role });
    back(req, res, { sso: ticket });
  } catch (e) {
    await recordAuth({ event: 'sso-login', username: who, status: e.status || 401, ms: Date.now() - started, ip: clientIp(req), detail: publicMessage(e) });
    back(req, res, { sso_error: publicMessage(e) });
  }
});

router.post('/oidc/ticket', (req, res) => {
  const t = sso.takeTicket(req.body?.ticket);
  if (!t) return res.status(400).json({ error: 'Das Anmelde-Ticket ist abgelaufen. Bitte erneut anmelden.' });
  res.json({ token: t.token, user: t.user });
});

router.get('/oidc/logout-url', async (req, res, next) => {
  try {
    const o = originOf(req);
    res.json({ url: await sso.logoutUrl(`${o.origin}${o.prefix}/`) });
  } catch (err) { next(err); }
});

router.get('/oidc/admin', guardAdmin, async (req, res, next) => {
  try { res.json({ ...(await sso.publicConfig()), effectiveRedirectUri: await redirectUriFor(req), defaultRoleMap: sso.DEFAULT_ROLE_MAP }); } catch (err) { next(err); }
});
router.put('/oidc/admin', guardSessionAdmin, async (req, res, next) => {
  try {
    const out = await sso.saveConfig(req.body || {});
    await recordAuth({ event: 'sso-config', username: req.user?.username, status: 200, ip: clientIp(req), detail: out.enabled ? 'aktiviert' : 'gespeichert' });
    res.json({ ...out, effectiveRedirectUri: await redirectUriFor(req) });
  } catch (err) {
    if (err instanceof sso.SsoError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});
router.post('/oidc/admin/test', guardAdmin, async (req, res, next) => {
  try { res.json(await sso.testConnection()); }
  catch (err) {
    if (err instanceof sso.SsoError) return res.status(err.status === 502 ? 502 : 400).json({ error: err.message });
    next(err);
  }
});

/* ------------------------------ API-Tokens (KI / Automatisierung) ------------------------------ */

router.get('/tokens', guardAdmin, async (req, res, next) => {
  try { res.json(await tokens.listTokens()); } catch (err) { next(err); }
});
router.post('/tokens', guardSessionAdmin, async (req, res, next) => {
  try {
    const { name, role, expiresInDays } = req.body || {};
    const r = await tokens.createToken({ name, role, expiresInDays: expiresInDays === null ? null : expiresInDays ?? 30, createdBy: req.user?.username || null });
    await recordAuth({ event: 'token-create', username: req.user?.username, status: 200, ip: clientIp(req), detail: `${r.info.name} (${r.info.role})` });
    res.json({ ...r.info, token: r.token });
  } catch (err) {
    if (err instanceof tokens.TokenError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});
router.delete('/tokens/:id', guardSessionAdmin, async (req, res, next) => {
  try {
    const r = await tokens.revokeToken(req.params.id);
    await recordAuth({ event: 'token-revoke', username: req.user?.username, status: 200, ip: clientIp(req), detail: r.name });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof tokens.TokenError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

export default router;
