// Central role -> permission map. The backend enforces these; the frontend
// only reads them (via /api/auth/me) to decide what to show.

const ORG_ROLES = ['owner', 'admin', 'rotation_manager', 'viewer'];

// Higher rank can manage lower rank. Nobody can grant a role above their own.
const ROLE_RANK = {
  viewer: 1,
  rotation_manager: 2,
  admin: 3,
  owner: 4,
};

const PERMISSIONS = {
  'data:read': ['owner', 'admin', 'rotation_manager', 'viewer'],
  'interns:write': ['owner', 'admin'],
  'units:write': ['owner', 'admin'],
  'patients:write': ['owner', 'admin', 'rotation_manager'],
  'rotations:write': ['owner', 'admin', 'rotation_manager'],
  'movements:confirm': ['owner', 'admin', 'rotation_manager'],
  'activity:clear': ['owner', 'admin'],
  'settings:write': ['owner', 'admin'],
  'organization:manage': ['owner'],
  'members:read': ['owner', 'admin'],
  'members:manage': ['owner', 'admin'],
};

function hasPermission(role, permission) {
  const allowed = PERMISSIONS[permission];
  return Boolean(allowed && allowed.includes(role));
}

function permissionsForRole(role) {
  return Object.keys(PERMISSIONS).filter((perm) => hasPermission(role, perm));
}

function canAssignRole(actorRole, targetRole) {
  if (!ORG_ROLES.includes(targetRole)) return false;
  if (actorRole === 'owner') return true;
  // Admins can manage staff below admin; only owners create admins/owners.
  return ROLE_RANK[actorRole] > ROLE_RANK[targetRole];
}

function canManageMember(actorRole, memberRole) {
  if (actorRole === 'owner') return true;
  return ROLE_RANK[actorRole] > ROLE_RANK[memberRole];
}

module.exports = {
  ORG_ROLES,
  ROLE_RANK,
  PERMISSIONS,
  hasPermission,
  permissionsForRole,
  canAssignRole,
  canManageMember,
};
