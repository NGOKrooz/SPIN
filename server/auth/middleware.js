const User = require('../models/User');
const Membership = require('../models/Membership');
const Organization = require('../models/Organization');
const { SESSION_COOKIE, findValidSession, clearSessionCookie } = require('./sessions');
const { hasPermission } = require('./permissions');
const { safeEqual } = require('./credentials');
const { runWithTenant } = require('../tenancy/tenantContext');
const { accountAccessState, accessDenial } = require('./access');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    const key = part.slice(0, idx).trim();
    if (!key || out[key] !== undefined) return;
    try {
      out[key] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch (err) {
      out[key] = part.slice(idx + 1).trim();
    }
  });
  return out;
}

// Loads the session and user, if any. Never rejects on its own.
async function loadSession(req, res, next) {
  try {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return next();

    const session = await findValidSession(token);
    if (!session) {
      clearSessionCookie(res);
      return next();
    }

    const user = await User.findById(session.user).exec();
    if (!user || !user.isActive) {
      clearSessionCookie(res);
      return next();
    }

    req.session = session;
    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

function requireAuth(req, res, next) {
  if (!req.user || !req.session) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  return next();
}

// Cookie-authenticated, state-changing requests must echo the session's CSRF
// token in a header. A cross-site form or fetch cannot read that token.
function requireCsrf(req, res, next) {
  if (SAFE_METHODS.has(req.method) || !req.session) return next();
  const provided = req.get('x-csrf-token');
  if (!provided || !safeEqual(provided, req.session.csrfToken)) {
    return res.status(403).json({ error: 'Invalid or missing CSRF token' });
  }
  return next();
}

// Resolves the session's active organization to a live membership. The
// organization always comes from the server-side session, never the client.
// Every hospital workspace route goes through here, so this is also where an
// account that may not open workspaces yet is turned away: unverified email, or
// (staging manual approval) pending or rejected registration. Sign-in, /me,
// verification and resending stay available.
async function requireOrganization(req, res, next) {
  try {
    const access = accountAccessState(req.user);
    if (access !== 'ok') return res.status(403).json(accessDenial(access));

    const orgId = req.session && req.session.activeOrganization;
    if (!orgId) {
      return res.status(403).json({ error: 'No active organization for this account' });
    }

    const [membership, organization] = await Promise.all([
      Membership.findOne({ user: req.user._id, organization: orgId, status: 'active' }).exec(),
      Organization.findById(orgId).exec(),
    ]);

    if (!membership || !organization) {
      return res.status(403).json({ error: 'You do not have access to this organization' });
    }
    if (organization.status !== 'active') {
      return res.status(403).json({ error: 'This organization is suspended' });
    }

    req.membership = membership;
    req.organization = organization;
    req.organizationId = organization._id;
    return next();
  } catch (err) {
    return next(err);
  }
}

// Runs the remainder of the request inside the organization's tenant scope.
function bindTenant(req, res, next) {
  return runWithTenant(req.organizationId, () => next());
}

function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.membership || !hasPermission(req.membership.role, permission)) {
      return res.status(403).json({ error: 'You do not have permission to perform this action' });
    }
    return next();
  };
}

// Default permission gate for legacy data routes: reads need data:read,
// writes need the route's write permission (a string, or a function of req).
function readOr(writePermission) {
  return (req, res, next) => {
    let permission = 'data:read';
    if (!SAFE_METHODS.has(req.method)) {
      permission = typeof writePermission === 'function' ? writePermission(req) : writePermission;
    }
    return requirePermission(permission)(req, res, next);
  };
}

// The full chain for a tenant-owned API router.
function tenantRoute(writePermission) {
  return [requireAuth, requireCsrf, requireOrganization, readOr(writePermission), bindTenant];
}

module.exports = {
  parseCookies,
  loadSession,
  requireAuth,
  requireCsrf,
  requireOrganization,
  requirePermission,
  bindTenant,
  readOr,
  tenantRoute,
};
