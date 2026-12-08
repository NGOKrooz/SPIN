const express = require('express');
const multer = require('multer');

const Organization = require('../models/Organization');
const Membership = require('../models/Membership');
const Invitation = require('../models/Invitation');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const {
  requireAuth,
  requireCsrf,
  requireOrganization,
  auditWorkspaceWrites,
  requirePermission,
} = require('../auth/middleware');
const { ORG_ROLES, canAssignRole, canManageMember } = require('../auth/permissions');
const { normalizeEmail, isValidEmail, generateToken, hashToken } = require('../auth/credentials');
const { revokeAllUserSessions } = require('../auth/sessions');
const { clean } = require('../auth/validation');
const { audit } = require('../auth/audit');
const mailer = require('../auth/mailer');

const router = express.Router();
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LOGO_BYTES = 512 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LOGO_BYTES, files: 1 },
});

// Raster formats only (SVG can carry script). Checked by magic bytes, not by
// the client-declared MIME type.
function sniffImageType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

router.use(requireAuth, requireCsrf, requireOrganization, auditWorkspaceWrites);

// GET /api/organizations/current
router.get('/current', (req, res) => {
  res.json({ organization: req.organization.toPublicJSON(), role: req.membership.role, accessMode: req.accessMode });
});

// PATCH /api/organizations/current - hospital details and branding
router.patch('/current', requirePermission('organization:manage'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const org = req.organization;
    const fieldErrors = {};

    const textFields = {
      name: 160, shortName: 60, country: 80, state: 80, city: 80,
      contactPhone: 40, address: 300, institutionType: 80, department: 120,
    };
    Object.entries(textFields).forEach(([field, max]) => {
      if (body[field] !== undefined) org[field] = clean(body[field], max);
    });
    if (body.contactEmail !== undefined) {
      const email = normalizeEmail(body.contactEmail);
      if (!isValidEmail(email)) fieldErrors.contactEmail = 'Enter a valid email';
      else org.contactEmail = email;
    }
    if (body.settings && body.settings.dashboardTitle !== undefined) {
      org.settings.dashboardTitle = clean(body.settings.dashboardTitle, 80) || 'Internship Scheduler';
    }
    ['name', 'shortName', 'country', 'state', 'city'].forEach((field) => {
      if (!org[field]) fieldErrors[field] = 'This field is required';
    });
    if (Object.keys(fieldErrors).length) {
      return res.status(400).json({ error: Object.values(fieldErrors)[0], fieldErrors });
    }

    // slug, identityKey, status and membership are deliberately not editable here.
    await org.save();
    await audit(req, 'organization.updated', { target: org._id, metadata: { fields: Object.keys(body) } });
    return res.json({ organization: org.toPublicJSON() });
  } catch (err) {
    return next(err);
  }
});

// PUT /api/organizations/current/logo (multipart field "logo")
router.put('/current/logo', requirePermission('organization:manage'), (req, res, next) => {
  upload.single('logo')(req, res, async (uploadErr) => {
    try {
      if (uploadErr) {
        const message = uploadErr.code === 'LIMIT_FILE_SIZE' ? 'Logo must be 512 KB or smaller' : 'Logo upload failed';
        return res.status(400).json({ error: message });
      }
      const contentType = sniffImageType(req.file && req.file.buffer);
      if (!contentType) return res.status(400).json({ error: 'Logo must be a PNG, JPEG or WebP image' });

      const org = req.organization;
      org.logo = { data: req.file.buffer, contentType, updatedAt: new Date() };
      await org.save();
      await audit(req, 'organization.logo_updated', { target: org._id });
      return res.json({ organization: org.toPublicJSON() });
    } catch (err) {
      return next(err);
    }
  });
});

// DELETE /api/organizations/current/logo
router.delete('/current/logo', requirePermission('organization:manage'), async (req, res, next) => {
  try {
    const org = req.organization;
    org.logo = { data: undefined, contentType: null, updatedAt: new Date() };
    await org.save();
    await audit(req, 'organization.logo_removed', { target: org._id });
    return res.json({ organization: org.toPublicJSON() });
  } catch (err) {
    return next(err);
  }
});

// GET /api/organizations/current/members
router.get('/current/members', requirePermission('members:read'), async (req, res, next) => {
  try {
    const memberships = await Membership.find({ organization: req.organizationId })
      .populate('user', 'fullName email emailVerified isActive lastLoginAt')
      .sort({ createdAt: 1 })
      .exec();
    const invitations = await Invitation.find({
      organization: req.organizationId,
      acceptedAt: null,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    }).sort({ createdAt: -1 }).exec();

    return res.json({
      members: memberships.filter((m) => m.user).map((m) => ({
        membershipId: String(m._id),
        userId: String(m.user._id),
        fullName: m.user.fullName,
        email: m.user.email,
        emailVerified: m.user.emailVerified,
        role: m.role,
        status: m.user.isActive ? m.status : 'deactivated',
        lastLoginAt: m.user.lastLoginAt,
        joinedAt: m.createdAt,
        isSelf: String(m.user._id) === String(req.user._id),
      })),
      invitations: invitations.map((inv) => ({
        id: String(inv._id),
        email: inv.email,
        role: inv.role,
        expiresAt: inv.expiresAt,
        createdAt: inv.createdAt,
      })),
    });
  } catch (err) {
    return next(err);
  }
});

async function countActiveOwners(organizationId) {
  return Membership.countDocuments({ organization: organizationId, role: 'owner', status: 'active' });
}

// PATCH /api/organizations/current/members/:membershipId - change role or deactivate
router.patch('/current/members/:membershipId', requirePermission('members:manage'), async (req, res, next) => {
  try {
    // Scoped to the caller's organization: another hospital's membership id is simply "not found".
    const membership = await Membership.findOne({ _id: req.params.membershipId, organization: req.organizationId })
      .exec()
      .catch(() => null);
    if (!membership) return res.status(404).json({ error: 'Member not found' });

    if (String(membership.user) === String(req.user._id)) {
      return res.status(403).json({ error: 'You cannot change your own role or access' });
    }

    const actorRole = req.membership.role;
    if (!canManageMember(actorRole, membership.role)) {
      return res.status(403).json({ error: 'You do not have permission to manage this member' });
    }

    const { role, status } = req.body || {};
    const changes = {};

    if (role !== undefined) {
      if (!ORG_ROLES.includes(role) || !canAssignRole(actorRole, role)) {
        return res.status(403).json({ error: 'You cannot assign that role' });
      }
      if (membership.role === 'owner' && role !== 'owner' && (await countActiveOwners(req.organizationId)) <= 1) {
        return res.status(400).json({ error: 'A workspace must keep at least one owner' });
      }
      changes.role = { from: membership.role, to: role };
      membership.role = role;
    }

    if (status !== undefined) {
      if (!['active', 'deactivated'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
      if (membership.role === 'owner' && status === 'deactivated' && (await countActiveOwners(req.organizationId)) <= 1) {
        return res.status(400).json({ error: 'A workspace must keep at least one owner' });
      }
      changes.status = { from: membership.status, to: status };
      membership.status = status;
    }

    await membership.save();
    if (status === 'deactivated') {
      // Membership is re-checked on every request; revoking also ends any session
      // that has this organization open straight away. The person's sessions in
      // other hospitals (or a superuser's platform console) are not this
      // hospital's to end.
      await revokeAllUserSessions(membership.user, { organizationId: req.organizationId });
    }
    await audit(req, 'organization.member_updated', { target: membership._id, metadata: changes });
    return res.json({ success: true, membershipId: String(membership._id), role: membership.role, status: membership.status });
  } catch (err) {
    return next(err);
  }
});

// POST /api/organizations/current/invitations
router.post('/current/invitations', requirePermission('members:manage'), async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body && req.body.email);
    const role = String((req.body && req.body.role) || '');
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address', fieldErrors: { email: 'Enter a valid email address' } });
    if (!ORG_ROLES.includes(role)) return res.status(400).json({ error: 'Choose a valid role', fieldErrors: { role: 'Choose a valid role' } });
    if (!canAssignRole(req.membership.role, role)) {
      return res.status(403).json({ error: 'You cannot invite someone with that role' });
    }

    const existingUser = await User.findOne({ email }).exec();
    if (existingUser && (await Membership.exists({ user: existingUser._id, organization: req.organizationId }))) {
      return res.status(409).json({ error: 'This person is already a member of your workspace' });
    }

    // The link goes only to the invitee's inbox - never back to the inviter - so
    // whoever redeems it has shown control of that inbox (see invitations.js).
    const token = generateToken(32);
    const invitation = await Invitation.create({
      organization: req.organizationId, // always the inviter's own organization
      email,
      role,
      tokenHash: hashToken(token),
      invitedBy: req.user._id,
      expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
    });

    const delivery = await mailer.sendInvitation({
      to: email,
      token,
      organizationName: req.organization.name,
      inviterName: req.user.fullName,
      role,
    });
    if (!mailer.deliveryAccepted(delivery)) {
      // Nobody can use a link that was never delivered; keep any earlier invitation.
      await Invitation.deleteOne({ _id: invitation._id }).exec();
      return res.status(503).json({ error: 'The invitation email could not be sent. Please try again later.', code: 'EMAIL_DELIVERY_FAILED' });
    }

    // One live invitation per email per organization: retire the earlier ones.
    await Invitation.updateMany(
      { organization: req.organizationId, email, acceptedAt: null, revokedAt: null, _id: { $lt: invitation._id } },
      { revokedAt: new Date() }
    ).exec();
    await audit(req, 'organization.invitation_created', { target: invitation._id, metadata: { email, role } });

    return res.status(201).json({
      invitation: { id: String(invitation._id), email, role, expiresAt: invitation.expiresAt },
      emailDelivery: mailer.deliveryStatus(delivery),
    });
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/organizations/current/invitations/:id
router.delete('/current/invitations/:id', requirePermission('members:manage'), async (req, res, next) => {
  try {
    const invitation = await Invitation.findOneAndUpdate(
      { _id: req.params.id, organization: req.organizationId, acceptedAt: null, revokedAt: null },
      { revokedAt: new Date() },
      { new: true }
    ).exec().catch(() => null);
    if (!invitation) return res.status(404).json({ error: 'Invitation not found' });
    await audit(req, 'organization.invitation_revoked', { target: invitation._id });
    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
});

// GET /api/organizations/current/audit-log[?platformOnly=true][&before=<createdAt of the last entry>]
// Newest first, 200 per page; pass the last entry's createdAt as before for older ones.
// This hospital's own entries only, including every action a Platform
// Superuser took here (viaPlatform) and platform decisions about the hospital
// (opening its workspace, suspension). Never another hospital's entries.
router.get('/current/audit-log', requirePermission('organization:manage'), async (req, res, next) => {
  try {
    const filter = { organization: req.organizationId };
    if (req.query.platformOnly === 'true') {
      filter.$or = [{ 'metadata.accessMode': 'platform' }, { action: /^platform\./ }];
    }
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !Number.isNaN(before.getTime())) filter.createdAt = { $lt: before };
    const entries = await AuditLog.find(filter)
      .populate('actor', 'fullName email')
      .sort({ createdAt: -1 })
      .limit(200)
      .exec();
    const meta = (e) => e.metadata || {};
    const requestOf = (e) => e.request || {};
    return res.json(entries.map((e) => ({
      id: String(e._id),
      action: e.action,
      actor: e.actor ? { fullName: e.actor.fullName, email: e.actor.email } : null,
      viaPlatform: meta(e).accessMode === 'platform' || e.action.startsWith('platform.'),
      method: requestOf(e).method || null,
      route: requestOf(e).route || null,
      status: requestOf(e).status === undefined ? null : requestOf(e).status,
      createdAt: e.createdAt,
    })));
  } catch (err) {
    return next(err);
  }
});

module.exports = router;

// Public logo endpoint (logos are shown on the login screen of a workspace and in the header).
const publicRouter = express.Router();
publicRouter.get('/organizations/:id/logo', async (req, res) => {
  try {
    const org = await Organization.findById(req.params.id).select('+logo.data logo.contentType status').exec();
    if (!org || org.status !== 'active' || !org.logo || !org.logo.contentType || !org.logo.data) {
      return res.status(404).end();
    }
    res.set('Content-Type', org.logo.contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.send(org.logo.data);
  } catch (err) {
    return res.status(404).end();
  }
});

module.exports.publicRouter = publicRouter;
