const User = require('../models/User');
const { SESSION_COOKIE, findValidSession, clearSessionCookie } = require('./sessions');
const { hasPermission } = require('./permissions');
const { safeEqual } = require('./credentials');
const { runWithTenant } = require('../tenancy/tenantContext');
const { accountAccessState, accessDenial } = require('./access');
const { resolveWorkspaceAccess } = require('./platformAccess');
const { recordRequest } = require('./audit');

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

// Resolves the session's active organization to the caller's access. The
// organization always comes from the server-side session, never the client.
// Every hospital workspace route goes through here, so this is also where an
// account that may not open workspaces yet is turned away: unverified email, or
// (staging manual approval) pending or rejected registration. Sign-in, /me,
// verification and resending stay available.
//
// Access is an active membership, or Platform Superuser access (owner-equivalent,
// accessMode 'platform'); see auth/platformAccess.js. Either way the request is
// bound to exactly this one organization by bindTenant.
async function requireOrganization(req, res, next) {
  try {
    const access = accountAccessState(req.user);
    if (access !== 'ok') return res.status(403).json(accessDenial(access));

    const orgId = req.session && req.session.activeOrganization;
    if (!orgId) {
      return res.status(403).json({ error: 'No active organization for this account' });
    }

    // The client names the hospital its page was showing. If the session has
    // since moved to another hospital (another tab opened or switched one), the
    // request is refused rather than applied to a hospital the user is not
    // looking at. The header can only narrow access, never widen it.
    const expected = req.get('x-organization-id');
    if (expected && expected !== String(orgId)) {
      return res.status(409).json({
        error: 'Your workspace was changed in another tab. Reload this page to continue.',
        code: 'WORKSPACE_CHANGED',
      });
    }

    const resolved = await resolveWorkspaceAccess(req.user, orgId);
    if (resolved.denied === 'suspended') {
      return res.status(403).json({
        error: "This hospital's SPIN workspace has been suspended by the SPIN platform team. Contact your hospital administrator or SPIN support.",
        code: 'ORGANIZATION_SUSPENDED',
      });
    }
    if (resolved.denied) {
      return res.status(403).json({ error: 'You do not have access to this organization' });
    }

    // Superuser access carries no Membership document; role is all that
    // permission checks read from it.
    req.membership = resolved.accessMode === 'platform'
      ? { role: resolved.role, user: req.user._id, organization: resolved.organization._id, viaPlatform: true }
      : resolved.membership;
    req.accessMode = resolved.accessMode;
    req.organization = resolved.organization;
    req.organizationId = resolved.organization._id;
    return next();
  } catch (err) {
    return next(err);
  }
}

// Records every state-changing workspace request before it runs: who (actor),
// which hospital, method, path and access mode, completed with the status
// afterwards (see auth/audit.js). Never the body or query string, so no
// patient data or tokens enter the audit log. Mounted after
// requireOrganization, so refused attempts are recorded as well.
const auditWorkspaceWrites = recordRequest('workspace.write');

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
  return [requireAuth, requireCsrf, requireOrganization, auditWorkspaceWrites, readOr(writePermission), bindTenant];
}

module.exports = {
  parseCookies,
  loadSession,
  requireAuth,
  requireCsrf,
  requireOrganization,
  auditWorkspaceWrites,
  requirePermission,
  bindTenant,
  readOr,
  tenantRoute,
};
