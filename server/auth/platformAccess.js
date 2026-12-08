const Membership = require('../models/Membership');
const Organization = require('../models/Organization');
const { accountAccessState, accessDenial } = require('./access');

// Platform Superusers: the single definition of who they are and of how anyone
// reaches a hospital workspace. requireOrganization (every hospital route) and
// the session payload (what the client shows) both go through
// resolveWorkspaceAccess, so they can never disagree.
//
// Storage is unchanged: a superuser is a User with platformRole
// 'platform_admin'. All superusers have the same authority; nothing here
// distinguishes one from another.

// An active, cleared account holding the platform role.
function isPlatformSuperuser(user) {
  return Boolean(
    user
    && user.isActive !== false
    && user.platformRole === 'platform_admin'
    && accountAccessState(user) === 'ok'
  );
}

// Gate for the platform API.
function requirePlatformAdmin(req, res, next) {
  if (!req.user || req.user.platformRole !== 'platform_admin') {
    return res.status(403).json({ error: 'Platform administrator access is required', code: 'PLATFORM_ADMIN_REQUIRED' });
  }
  const access = accountAccessState(req.user);
  if (access !== 'ok') return res.status(403).json(accessDenial(access));
  return next();
}

// How `user` may open organization `organizationId`:
//  { organization, role, accessMode: 'membership', membership } - an active member
//  { organization, role: 'owner', accessMode: 'platform', membership } - a Platform
//     Superuser, with owner-equivalent rights, whether or not they are a member
//     (a superuser who is the hospital's own owner keeps 'membership')
//  { denied: 'no_access' | 'suspended', organization? } - otherwise
// Suspended hospitals are closed to everyone, superusers included: they
// reactivate it from the console first.
async function resolveWorkspaceAccess(user, organizationId) {
  if (!user || !organizationId) return { denied: 'no_access' };
  const [membership, organization] = await Promise.all([
    Membership.findOne({ user: user._id, organization: organizationId, status: 'active' }).exec(),
    Organization.findById(organizationId).exec(),
  ]).catch(() => [null, null]);

  const superuser = isPlatformSuperuser(user);
  if (!organization || (!membership && !superuser)) return { denied: 'no_access' };
  if (organization.status !== 'active') return { denied: 'suspended', organization };

  if (superuser && (!membership || membership.role !== 'owner')) {
    return { organization, role: 'owner', accessMode: 'platform', membership };
  }
  return { organization, role: membership.role, accessMode: 'membership', membership };
}

module.exports = { isPlatformSuperuser, requirePlatformAdmin, resolveWorkspaceAccess };
