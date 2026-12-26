import crypto from 'node:crypto';
import {
  saveDB, getUserById, getSessionByToken, addSession, removeSession, pruneExpiredSessions,
} from './store.js';

const SESSION_COOKIE = 'sp_session';
const SESSION_DAYS = 30;

export function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {}
  }
  return out;
}

export function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    email: u.email || '',
    role: u.role,
    balance_paise: u.balance_paise || 0,
    referral_code: u.referral_code || '',
    referral_earnings_paise: u.referral_earnings_paise || 0,
    created_at: u.created_at,
  };
}

export function createSession(res, user, req) {
  const token = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  pruneExpiredSessions(now);
  addSession({
    token,
    user_id: user.id,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + SESSION_DAYS * 86400 * 1000).toISOString(),
  });
  saveDB();
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

export function destroySession(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token && removeSession(token)) {
    saveDB();
  }
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}

export function userFromRequest(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const session = getSessionByToken(token);
  if (!session) return null;
  if (Date.parse(session.expires_at || '') < Date.now()) {
    removeSession(token);
    saveDB();
    return null;
  }
  const user = getUserById(session.user_id);
  if (!user || user.disabled) return null;
  return user;
}

export function attachUser(req, res, next) {
  req.user = userFromRequest(req);
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in to continue.', login_required: true });
  return next();
}

export function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in to continue.', login_required: true });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required.' });
  return next();
}
