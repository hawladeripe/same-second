import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { matchLink, validateSite } from '../shared/links.js';
import { checkAddress } from './check.js';
import { learnSite } from './learn.js';
import { addressOf, createLimit } from './limits.js';

const SESSION_HOURS = 12;
const SHORTEST_PASSWORD = 10;

/**
 * The admin page's requests. There is one password, kept in the ADMIN_PASSWORD environment
 * variable. Without it the admin page is switched off, so a forgotten setting never leaves
 * the door open.
 */
export function createAdmin({ password, sites, onChange, check = checkAddress, learn = learnSite }) {
  const router = express.Router();
  const sessions = new Map(); // token -> when it ends
  const perAddress = createLimit({ max: 5, seconds: 15 * 60 });
  const everyone = createLimit({ max: 50, seconds: 15 * 60 });
  const isOn = typeof password === 'string' && password.length >= SHORTEST_PASSWORD;

  router.use(express.json({ limit: '10kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isOn) return res.status(503).json({ error: 'off', isTooShort: Boolean(password) });
    // Another website could make an admin's browser send requests here. It can't fake this.
    if (req.method !== 'GET' && !isOwnPage(req)) return res.status(403).json({ error: 'Open the admin page itself to do this.' });
    next();
  });

  router.post('/login', (req, res) => {
    const from = addressOf(req);
    if (perAddress.isUsedUp(from) || everyone.isUsedUp('all')) {
      return res.status(429).json({ error: 'Too many wrong passwords. Wait 15 minutes.' });
    }
    if (!isSame(req.body?.password, password)) {
      perAddress(from);
      everyone('all');
      return res.status(401).json({ error: 'Wrong password.' });
    }
    const token = randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_HOURS * 3600_000);
    res.cookie('admin', token, {
      httpOnly: true, // the page's own scripts can't read it, so nothing can steal it
      sameSite: 'strict',
      secure: isSecure(req),
      path: '/api/admin',
      maxAge: SESSION_HOURS * 3600_000,
    });
    res.json({ ok: true });
  });

  // Everything below needs a login.
  router.use((req, res, next) => {
    const token = /(?:^|;\s*)admin=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    const endsAt = sessions.get(token);
    if (!endsAt || endsAt < Date.now()) {
      sessions.delete(token);
      return res.status(401).json({ error: 'login' });
    }
    req.adminToken = token;
    next();
  });

  router.post('/logout', (req, res) => {
    sessions.delete(req.adminToken);
    res.clearCookie('admin', { path: '/api/admin' }).json({ ok: true });
  });

  router.get('/sites', (req, res) => res.json(overview()));

  router.post('/sites', async (req, res) => {
    const { error } = await sites.add(req.body ?? {});
    if (error) return res.status(400).json({ error });
    onChange();
    res.json(overview());
  });

  router.delete('/sites/:id', async (req, res) => {
    await sites.remove(req.params.id);
    onChange();
    res.json(overview());
  });

  /** Work out how a website shows its videos, from a link to one of them. */
  router.post('/learn', async (req, res) => {
    const known = matchLink(req.body?.link, sites.all());
    if (known) return res.status(400).json({ error: `${known.site.name} is already in the list, so people can paste that link in a room.` });
    const { site, address, error } = await learn(req.body?.link);
    if (error) return res.status(400).json({ error });
    const result = await check(address, site.kind, `https://${req.headers.host}`);
    res.json({ ...result, site, address });
  });

  /** Try a new website with a real link before adding it. */
  router.post('/check', async (req, res) => {
    const { site, error } = validateSite(req.body ?? {});
    if (error) return res.status(400).json({ error });
    const match = matchLink(req.body.link, [{ id: 'new', ...site }]);
    if (match?.site.id !== 'new') {
      return res.status(400).json({ error: site.kind === 'file'
        ? `That isn’t a link to a video file on ${site.host}. It should end in .mp4 or similar.`
        : 'That link doesn’t fit the page address above. Compare the two.' });
    }
    const result = await check(match.id, site.kind, `https://${req.headers.host}`);
    res.json({ ...result, address: match.id });
  });

  router.use((error, req, res, next) => { // eslint-disable-line no-unused-vars
    console.error('Admin request failed:', error.message);
    res.status(500).json({ error: 'That didn’t work, and nothing was changed. Try again in a minute.' });
  });

  function overview() {
    return { added: sites.added, builtIn: sites.all().filter((site) => !sites.added.includes(site)), isLasting: sites.store.isLasting };
  }

  return router;
}

/** Compare without giving away, through timing, how much of the password was right. */
function isSame(given, password) {
  if (typeof given !== 'string') return false;
  const digest = (text) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(given), digest(password));
}

function isOwnPage({ headers }) {
  try {
    return new URL(headers.origin).host === headers.host;
  } catch {
    return false;
  }
}

function isSecure(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}
