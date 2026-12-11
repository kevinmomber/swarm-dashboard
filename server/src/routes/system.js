import { Router } from 'express';
import { systemInfo, checkUpdate, selfUpdate } from '../system.js';
import * as upd from '../updater.js';

const router = Router();

router.get('/version', async (req, res, next) => {
  try { res.json(await systemInfo()); } catch (err) { next(err); }
});

router.post('/check-update', async (req, res, next) => {
  try { res.json(await checkUpdate()); } catch (err) { next(err); }
});

router.post('/update', async (req, res, next) => {
  try { res.json(await selfUpdate()); } catch (err) { next(err); }
});

/* ---- Aktualisierung aus GitHub-Release ---- */

const wrap = (fn) => async (req, res, next) => {
  try { res.json(await fn(req)); }
  catch (err) {
    if (err instanceof upd.UpdateError) return res.status([400, 401, 403, 404, 409, 429].includes(err.status) ? err.status : 502).json({ error: err.message });
    next(err);
  }
};

router.get('/update/status', wrap(() => upd.status()));
router.get('/update/progress', wrap(() => upd.progress()));
router.put('/update/repo', wrap(async (req) => ({ repo: await upd.setRepo(req.body?.repo) })));
router.post('/update/check', wrap(() => upd.check()));
router.post('/update/github/token', wrap((req) => upd.loginWithToken(req.body?.token)));
router.post('/update/github/device/start', wrap(() => upd.deviceStart()));
router.post('/update/github/device/poll', wrap(() => upd.devicePoll()));
router.delete('/update/github', wrap(() => upd.logout()));
router.post('/update/apply', wrap((req) => upd.apply({ tag: String(req.body?.tag || ''), dryRun: Boolean(req.body?.dryRun) })));
router.post('/update/rollback', wrap(() => upd.rollback()));

export default router;
