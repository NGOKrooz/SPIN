const Session = require('../models/Session');
const { generateToken, hashToken } = require('./credentials');

const SESSION_COOKIE = 'spin_session';
const IDLE_TIMEOUT_MS = (Number(process.env.SESSION_IDLE_HOURS) || 12) * 60 * 60 * 1000;
const ABSOLUTE_TIMEOUT_MS = (Number(process.env.SESSION_MAX_DAYS) || 7) * 24 * 60 * 60 * 1000;
// Avoid a database write on every request just to slide the idle window.
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

function cookieOptions() {
  const isProduction = process.env.NODE_ENV === 'production';
  // Frontend and API on different sites need SameSite=None, which browsers
  // only accept together with Secure.
  const sameSite = (process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
  const secure = sameSite === 'none'
    ? true
    : (process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : isProduction);
  return {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
    maxAge: ABSOLUTE_TIMEOUT_MS,
  };
}

async function createSession({ userId, organizationId, req }) {
  const token = generateToken(32);
  const now = Date.now();
  const session = await Session.create({
    tokenHash: hashToken(token),
    csrfToken: generateToken(24),
    user: userId,
    activeOrganization: organizationId || null,
    idleExpiresAt: new Date(now + IDLE_TIMEOUT_MS),
    expiresAt: new Date(now + ABSOLUTE_TIMEOUT_MS),
    userAgent: String((req && req.get && req.get('user-agent')) || '').slice(0, 300),
    ip: String((req && req.ip) || ''),
  });
  return { token, session };
}

async function findValidSession(token) {
  if (!token || typeof token !== 'string') return null;
  const session = await Session.findOne({ tokenHash: hashToken(token) }).exec();
  if (!session) return null;
  const now = new Date();
  if (session.revokedAt || session.expiresAt <= now || session.idleExpiresAt <= now) {
    return null;
  }
  if (now - session.lastSeenAt > TOUCH_INTERVAL_MS) {
    session.lastSeenAt = now;
    session.idleExpiresAt = new Date(Math.min(now.getTime() + IDLE_TIMEOUT_MS, session.expiresAt.getTime()));
    await session.save();
  }
  return session;
}

async function revokeSession(sessionId) {
  await Session.updateOne({ _id: sessionId, revokedAt: null }, { revokedAt: new Date() }).exec();
}

// organizationId limits revocation to the sessions that have that hospital open.
async function revokeAllUserSessions(userId, { exceptSessionId = null, organizationId = null } = {}) {
  const filter = { user: userId, revokedAt: null };
  if (organizationId) filter.activeOrganization = organizationId;
  if (exceptSessionId) filter._id = { $ne: exceptSessionId };
  await Session.updateMany(filter, { revokedAt: new Date() }).exec();
}

function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, cookieOptions());
}

function clearSessionCookie(res) {
  const { maxAge, ...opts } = cookieOptions();
  res.clearCookie(SESSION_COOKIE, opts);
}

module.exports = {
  SESSION_COOKIE,
  createSession,
  findValidSession,
  revokeSession,
  revokeAllUserSessions,
  setSessionCookie,
  clearSessionCookie,
  cookieOptions,
};
