const Membership = require('../models/Membership');
const Organization = require('../models/Organization');
const { permissionsForRole } = require('./permissions');
const { accountAccessState } = require('./access');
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

// The authenticated-session payload consumed by the frontend.
async function buildSessionPayload(user, session) {
  const memberships = await Membership.find({ user: user._id, status: 'active' })
    .populate('organization', 'name shortName slug status')
    .sort({ createdAt: 1 })
    .exec();

  let organization = null;
  let role = null;
  if (session.activeOrganization) {
    const active = memberships.find((m) => m.organization && String(m.organization._id) === String(session.activeOrganization));
    if (active) {
      const org = await Organization.findById(session.activeOrganization).exec();
      if (org && org.status === 'active') {
        organization = org.toPublicJSON();
        role = active.role;
      }
    }
  }

  return {
    user: user.toPublicJSON(),
    // Whether this account may open workspaces (see auth/access.js).
    access: accountAccessState(user),
    verificationMode: verificationMode(),
    organization,
    role,
    permissions: role ? permissionsForRole(role) : [],
    memberships: memberships
      .filter((m) => m.organization)
      .map((m) => ({
        organizationId: String(m.organization._id),
        name: m.organization.name,
        shortName: m.organization.shortName,
        role: m.role,
      })),
    csrfToken: session.csrfToken,
  };
}

module.exports = { pickActiveOrganization, buildSessionPayload };
