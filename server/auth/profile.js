const Membership = require('../models/Membership');
const Organization = require('../models/Organization');
const { permissionsForRole } = require('./permissions');
const { accountAccessState } = require('./access');
const { isPlatformSuperuser, resolveWorkspaceAccess } = require('./platformAccess');
const { verificationMode } = require('../config/authConfig');

// Picks the organization a fresh session should open: the preferred one if the
// user is an active member of it, otherwise their earliest active membership.
async function pickActiveOrganization(userId, preferredOrgId = null) {
  const memberships = await Membership.find({ user: userId, status: 'active' }).sort({ createdAt: 1 }).exec();
  if (!memberships.length) return null;
  const orgIds = memberships.map((m) => m.organization);
  const activeOrgs = await Organization.find({ _id: { $in: orgIds }, status: 'active' }).select('_id').exec();
  const activeSet = new Set(activeOrgs.map((o) => String(o._id)));
  if (preferredOrgId && activeSet.has(String(preferredOrgId))) return preferredOrgId;
  const first = memberships.find((m) => activeSet.has(String(m.organization)));
  return first ? first.organization : null;
}

// What a member of a suspended hospital is told about it.
const suspensionNotice = (org) => ({ name: org.name, reason: org.suspensionReason || null });

// The authenticated-session payload consumed by the frontend.
async function buildSessionPayload(user, session) {
  const memberships = await Membership.find({ user: user._id, status: 'active' })
    .populate('organization', 'name shortName slug status suspensionReason')
    .sort({ createdAt: 1 })
    .exec();

  // The same decision requireOrganization makes for every workspace request.
  let organization = null;
  let role = null;
  let accessMode = null;
  let suspendedOrganization = null;
  if (session.activeOrganization) {
    const resolved = await resolveWorkspaceAccess(user, session.activeOrganization);
    if (!resolved.denied) {
      organization = resolved.organization.toPublicJSON();
      role = resolved.role;
      accessMode = resolved.accessMode;
    } else if (resolved.denied === 'suspended') {
      // Only reported to someone who could otherwise open it (a member or a superuser).
      suspendedOrganization = suspensionNotice(resolved.organization);
    }
  }
  const activeMemberships = memberships.filter((m) => m.organization);
  // Signed in with no workspace open because every hospital of theirs is suspended.
  if (!organization && !suspendedOrganization && activeMemberships.length
    && activeMemberships.every((m) => m.organization.status === 'suspended')) {
    suspendedOrganization = suspensionNotice(activeMemberships[0].organization);
  }

  return {
    user: user.toPublicJSON(),
    // Whether this account may open workspaces (see auth/access.js).
    access: accountAccessState(user),
    verificationMode: verificationMode(),
    organization,
    role,
    // 'membership', or 'platform' when a Platform Superuser opened this hospital.
    accessMode,
    suspendedOrganization,
    isPlatformSuperuser: isPlatformSuperuser(user),
    permissions: role ? permissionsForRole(role) : [],
    memberships: activeMemberships.map((m) => ({
      organizationId: String(m.organization._id),
      name: m.organization.name,
      shortName: m.organization.shortName,
      role: m.role,
      status: m.organization.status,
    })),
    csrfToken: session.csrfToken,
  };
}

module.exports = { pickActiveOrganization, buildSessionPayload };
