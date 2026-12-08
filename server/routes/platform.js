const express = require('express');
const mongoose = require('mongoose');

const User = require('../models/User');
const Membership = require('../models/Membership');
const Organization = require('../models/Organization');
const AuditLog = require('../models/AuditLog');
const PlatformInvitation = require('../models/PlatformInvitation');
const Intern = require('../models/Intern');
const Unit = require('../models/Unit');
const Rotation = require('../models/Rotation');
const { requireAuth, requireCsrf } = require('../auth/middleware');
const { requirePlatformAdmin, resolveWorkspaceAccess } = require('../auth/platformAccess');
const { buildSessionPayload } = require('../auth/profile');
const { revokeAllUserSessions } = require('../auth/sessions');
const { normalizeEmail, isValidEmail, verifyPassword, generateToken, hashToken } = require('../auth/credentials');
const { sensitiveLimiter } = require('../auth/rateLimit');
const { clean } = require('../auth/validation');
const { audit, recordRequest } = require('../auth/audit');
const mailer = require('../auth/mailer');
const { runWithTenant } = require('../tenancy/tenantContext');
const { verificationMode, registrationMode } = require('../config/authConfig');

// The platform console API, for Platform Superusers only (auth/platformAccess.js).
// It never runs inside a tenant scope and never returns hospital records
// (interns, units, rotations, patients); a superuser who needs those opens the
// hospital's workspace (POST /hospitals/:id/open), after which the ordinary
// hospital routes serve exactly that one hospital, audited.
//
// Every superuser has the same authority here. Nothing in this API grants or
// removes the platform role itself, except accepting a superuser invitation.
const router = express.Router();
const STATUSES = ['pending', 'approved', 'rejected'];
const INVITATION_TTL_HOURS = 48;
const manualApproval = () => verificationMode() === 'manual_approval';

// Under manual approval an account with no decision yet (approvalStatus null,
// e.g. created before the mode was switched on) is pending too, exactly as
// auth/access.js treats it, so it can always be found and decided.
const statusFilter = (status) => (status === 'pending' && manualApproval()
  ? { $in: ['pending', null] }
  : status);

// Console responses carry personal data: never cache them. Every
// state-changing console request is recorded before it runs (recordRequest),
// against the hospital when the path names one, so the hospital's owners see it.
function platformContext(req, res, next) {
  res.set('Cache-Control', 'no-store');
  req.accessMode = 'platform';
  const match = req.path.match(/^\/hospitals\/([0-9a-fA-F]{24})(?:\/|$)/);
  if (match) req.auditOrganization = match[1];
  next();
}

router.use(requireAuth, requireCsrf, requirePlatformAdmin, platformContext, recordRequest('platform.request'));

const person = (u) => (u && u.fullName ? { fullName: u.fullName, email: u.email } : null);
const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const searchTerm = (value) => clean(value, 100);
const validId = (id) => mongoose.isValidObjectId(id);

// ?page=1&pageSize=50 (at most 100), newest first.
function paging(req, defaultSize = 50) {
  const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(req.query.pageSize)) || defaultSize));
  return { page, pageSize, skip: (page - 1) * pageSize };
}

async function describe(users) {
  const memberships = await Membership.find({ user: { $in: users.map((u) => u._id) } })
    .populate('organization', 'name shortName city state country institutionType department status createdAt')
    .sort({ createdAt: 1 })
    .exec();
  return users.map((u) => ({
    id: String(u._id),
    fullName: u.fullName,
    email: u.email,
    registeredAt: u.createdAt,
    lastLoginAt: u.lastLoginAt,
    emailVerified: u.emailVerified,
    isActive: u.isActive,
    approvalStatus: u.approvalStatus,
    decidedAt: u.approvalDecidedAt,
    decidedBy: person(u.approvalDecidedBy),
    reason: u.approvalReason,
    isPlatformAdmin: u.platformRole === 'platform_admin',
    hospitals: memberships
      .filter((m) => String(m.user) === String(u._id) && m.organization)
      .map((m) => ({
        id: String(m.organization._id),
        name: m.organization.name,
        shortName: m.organization.shortName,
        institutionType: m.organization.institutionType,
        department: m.organization.department,
        city: m.organization.city,
        state: m.organization.state,
        country: m.organization.country,
        registeredAt: m.organization.createdAt,
        organizationStatus: m.organization.status,
        role: m.role,
        membershipStatus: m.status,
      })),
  }));
}

function auditEntry(e) {
  return {
    id: String(e._id),
    action: e.action,
    actor: person(e.actor),
    organization: e.organization && e.organization.name
      ? { id: String(e.organization._id), name: e.organization.name, shortName: e.organization.shortName }
      : null,
    target: e.target,
    metadata: e.metadata || null,
    request: e.request || null,
    createdAt: e.createdAt,
  };
}

const platformActivityFilter = () => ({ $or: [{ action: /^platform\./ }, { 'metadata.accessMode': 'platform' }] });

// ---------------------------------------------------------------- overview

// GET /api/platform/overview
router.get('/overview', async (req, res, next) => {
  try {
    const now = new Date();
    const [hospitals, activeHospitals, suspendedHospitals, users, activeUsers, superusers, pendingApprovals, openInvitations, recent] = await Promise.all([
      Organization.countDocuments({}),
      Organization.countDocuments({ status: 'active' }),
      Organization.countDocuments({ status: 'suspended' }),
      User.countDocuments({}),
      User.countDocuments({ isActive: true }),
      User.countDocuments({ platformRole: 'platform_admin' }),
      manualApproval() ? User.countDocuments({ approvalStatus: statusFilter('pending') }) : Promise.resolve(0),
      PlatformInvitation.countDocuments({ acceptedAt: null, revokedAt: null, expiresAt: { $gt: now } }),
      AuditLog.find(platformActivityFilter())
        .populate('actor', 'fullName email')
        .populate('organization', 'name shortName')
        .sort({ createdAt: -1 })
        .limit(15)
        .exec(),
    ]);
    return res.json({
      viewer: { fullName: req.user.fullName, email: req.user.email },
      manualApproval: manualApproval(),
      counts: { hospitals, activeHospitals, suspendedHospitals, users, activeUsers, superusers, pendingApprovals, openInvitations },
      recentActivity: recent.map(auditEntry),
    });
  } catch (err) {
    return next(err);
  }
});

// --------------------------------------------------------------- hospitals

function hospitalSummary(org, { memberCount = 0, owners = [] } = {}) {
  return {
    id: String(org._id),
    name: org.name,
    shortName: org.shortName,
    institutionType: org.institutionType,
    department: org.department,
    city: org.city,
    state: org.state,
    country: org.country,
    contactEmail: org.contactEmail,
    contactPhone: org.contactPhone,
    address: org.address,
    status: org.status,
    suspendedAt: org.suspendedAt || null,
    suspendedBy: person(org.suspendedBy),
    suspensionReason: org.suspensionReason || null,
    createdAt: org.createdAt,
    memberCount,
    owners,
  };
}

async function ownersAndCounts(orgIds) {
  const [counts, owners] = await Promise.all([
    Membership.aggregate([
      { $match: { organization: { $in: orgIds }, status: 'active' } },
      { $group: { _id: '$organization', count: { $sum: 1 } } },
    ]),
    Membership.find({ organization: { $in: orgIds }, role: 'owner', status: 'active' })
      .populate('user', 'fullName email')
      .exec(),
  ]);
  const countOf = new Map(counts.map((c) => [String(c._id), c.count]));
  const ownersOf = (id) => owners
    .filter((m) => String(m.organization) === String(id) && m.user)
    .map((m) => person(m.user));
  return (id) => ({ memberCount: countOf.get(String(id)) || 0, owners: ownersOf(id) });
}

// GET /api/platform/hospitals?search=&status=active|suspended&page=&pageSize=
router.get('/hospitals', async (req, res, next) => {
  try {
    const filter = {};
    if (['active', 'suspended'].includes(req.query.status)) filter.status = req.query.status;
    const term = searchTerm(req.query.search);
    if (term) {
      const re = new RegExp(escapeRegex(term), 'i');
      filter.$or = [{ name: re }, { shortName: re }, { city: re }, { state: re }, { contactEmail: re }];
    }
    const { page, pageSize, skip } = paging(req);
    const [orgs, total] = await Promise.all([
      Organization.find(filter)
        .populate('suspendedBy', 'fullName email')
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(pageSize)
        .exec(),
      Organization.countDocuments(filter),
    ]);
    const extras = await ownersAndCounts(orgs.map((o) => o._id));
    return res.json({ hospitals: orgs.map((o) => hospitalSummary(o, extras(o._id))), total, page, pageSize });
  } catch (err) {
    return next(err);
  }
});

async function findHospital(req, res) {
  if (!validId(req.params.id)) {
    res.status(404).json({ error: 'Hospital not found' });
    return null;
  }
  const org = await Organization.findById(req.params.id).populate('suspendedBy', 'fullName email').exec();
  if (!org) res.status(404).json({ error: 'Hospital not found' });
  return org;
}

// GET /api/platform/hospitals/:id - profile, staff, record counts and recent audit entries.
const MEMBER_LIST_LIMIT = 500;

router.get('/hospitals/:id', async (req, res, next) => {
  try {
    const org = await findHospital(req, res);
    if (!org) return undefined;
    const [extras, members, recordCounts, recentAudit] = await Promise.all([
      ownersAndCounts([org._id]),
      Membership.find({ organization: org._id })
        .populate('user', 'fullName email isActive lastLoginAt platformRole')
        .sort({ createdAt: 1 })
        .limit(MEMBER_LIST_LIMIT) // memberCount gives the full number
        .exec(),
      // Counts only, inside this one hospital's tenant scope.
      runWithTenant(org._id, () => Promise.all([
        Intern.countDocuments({}).exec(),
        Unit.countDocuments({}).exec(),
        Rotation.countDocuments({}).exec(),
      ])),
      AuditLog.find({ organization: org._id })
        .populate('actor', 'fullName email')
        .populate('organization', 'name shortName')
        .sort({ createdAt: -1 })
        .limit(25)
        .exec(),
    ]);
    const [interns, units, rotations] = recordCounts;
    return res.json({
      hospital: {
        ...hospitalSummary(org, extras(org._id)),
        records: { interns, units, rotations },
        members: members.filter((m) => m.user).map((m) => ({
          userId: String(m.user._id),
          fullName: m.user.fullName,
          email: m.user.email,
          role: m.role,
          status: m.user.isActive ? m.status : 'deactivated',
          lastLoginAt: m.user.lastLoginAt,
          isPlatformAdmin: m.user.platformRole === 'platform_admin',
        })),
        recentAudit: recentAudit.map(auditEntry),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// POST /api/platform/hospitals/:id/open - make this hospital the session's
// workspace. Superusers get owner-equivalent access without a membership.
router.post('/hospitals/:id/open', async (req, res, next) => {
  try {
    const org = await findHospital(req, res);
    if (!org) return undefined;
    const resolved = await resolveWorkspaceAccess(req.user, org._id);
    if (resolved.denied === 'suspended') {
      return res.status(409).json({ error: 'This hospital is suspended. Reactivate it before opening its workspace.', code: 'ORGANIZATION_SUSPENDED' });
    }
    if (resolved.denied) return res.status(403).json({ error: 'You do not have access to this organization' });

    req.session.activeOrganization = org._id;
    await req.session.save();
    await audit(req, 'platform.workspace_opened', {
      organization: org._id,
      target: org._id,
      metadata: { hospital: org.name, accessMode: resolved.accessMode },
    });
    return res.json(await buildSessionPayload(req.user, req.session));
  } catch (err) {
    return next(err);
  }
});

async function setHospitalStatus(req, res, next, { to, action }) {
  try {
    if (!validId(req.params.id)) return res.status(404).json({ error: 'Hospital not found' });
    const from = to === 'suspended' ? 'active' : 'suspended';
    const reason = to === 'suspended' ? clean(req.body && req.body.reason, 300) || null : null;
    const update = to === 'suspended'
      ? { status: 'suspended', suspendedAt: new Date(), suspendedBy: req.user._id, suspensionReason: reason, updatedAt: new Date() }
      : { status: 'active', suspendedAt: null, suspendedBy: null, suspensionReason: null, updatedAt: new Date() };
    // Atomic transition: two superusers cannot both act on the same state.
    const org = await Organization.findOneAndUpdate({ _id: req.params.id, status: from }, { $set: update }, { new: true })
      .populate('suspendedBy', 'fullName email')
      .exec();
    if (!org) {
      const exists = await Organization.exists({ _id: req.params.id });
      if (!exists) return res.status(404).json({ error: 'Hospital not found' });
      return res.status(409).json({ error: `This hospital is already ${to}`, code: 'ALREADY_IN_STATE' });
    }
    await audit(req, action, { organization: org._id, target: org._id, metadata: { hospital: org.name, reason: reason || undefined } });
    const extras = await ownersAndCounts([org._id]);
    return res.json({ hospital: hospitalSummary(org, extras(org._id)) });
  } catch (err) {
    return next(err);
  }
}

// POST /api/platform/hospitals/:id/suspend { reason? } - closes the workspace to
// all of its staff (and to superusers) on their next request.
router.post('/hospitals/:id/suspend', (req, res, next) => setHospitalStatus(req, res, next, {
  to: 'suspended', action: 'platform.hospital_suspended',
}));

// POST /api/platform/hospitals/:id/reactivate
router.post('/hospitals/:id/reactivate', (req, res, next) => setHospitalStatus(req, res, next, {
  to: 'active', action: 'platform.hospital_reactivated',
}));

// ------------------------------------------------------------------- users

// GET /api/platform/users?search=&filter=all|superusers|inactive&page=&pageSize=
router.get('/users', async (req, res, next) => {
  try {
    const filter = {};
    if (req.query.filter === 'superusers') filter.platformRole = 'platform_admin';
    if (req.query.filter === 'inactive') filter.isActive = false;
    const term = searchTerm(req.query.search);
    if (term) {
      const re = new RegExp(escapeRegex(term), 'i');
      filter.$or = [{ fullName: re }, { email: re }];
    }
    const { page, pageSize, skip } = paging(req);
    const [users, total] = await Promise.all([
      User.find(filter)
        .populate('approvalDecidedBy', 'fullName email')
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(pageSize)
        .exec(),
      User.countDocuments(filter),
    ]);
    return res.json({ total, page, pageSize, users: await describe(users) });
  } catch (err) {
    return next(err);
  }
});

// Superuser invitations go by email only through a real provider (or the test
// outbox). Everywhere else, including development and a server with NODE_ENV
// unset, the link is shown once to the inviter: it is never written to a file,
// and accepting it does not count as proof that the invitee owns the address.
function invitationDelivery() {
  return mailer.isConfigured() || process.env.NODE_ENV === 'test' ? 'email' : 'manual';
}

// An action on a person's account is filed under every hospital they belong
// to, so each hospital's owner can see it in their own audit log. The first
// entry completes this request's write-ahead record; the rest are copies.
async function auditForUserHospitals(req, action, userId, { metadata }) {
  const orgIds = await Membership.distinct('organization', { user: userId }).exec();
  if (orgIds.length === 0) {
    await audit(req, action, { target: String(userId), metadata });
    return;
  }
  for (const organization of orgIds) {
    await audit(req, action, { organization, target: String(userId), metadata });
  }
}

async function setUserActive(req, res, next, { to, action }) {
  try {
    const { userId } = req.params;
    if (!validId(userId)) return res.status(404).json({ error: 'User not found' });
    const target = await User.findById(userId).exec();
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (!to) {
      if (String(target._id) === String(req.user._id)) {
        return res.status(400).json({ error: 'You cannot deactivate your own account', code: 'CANNOT_CHANGE_SELF' });
      }
      // Superusers have equal authority: none can lock another out.
      if (target.platformRole === 'platform_admin') {
        return res.status(409).json({ error: 'Platform Superusers cannot be deactivated from the console', code: 'TARGET_IS_PLATFORM_ADMIN' });
      }
    }
    const updated = await User.findOneAndUpdate(
      { _id: target._id, isActive: !to },
      { $set: { isActive: to, updatedAt: new Date() } },
      { new: true }
    ).populate('approvalDecidedBy', 'fullName email').exec();
    if (!updated) return res.status(409).json({ error: `This account is already ${to ? 'active' : 'deactivated'}`, code: 'ALREADY_IN_STATE' });
    if (!to) await revokeAllUserSessions(updated._id);
    await auditForUserHospitals(req, action, updated._id, { metadata: { email: updated.email } });
    const [user] = await describe([updated]);
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

// POST /api/platform/users/:userId/deactivate - signs the account out everywhere.
router.post('/users/:userId/deactivate', (req, res, next) => setUserActive(req, res, next, {
  to: false, action: 'platform.user_deactivated',
}));

// POST /api/platform/users/:userId/reactivate
router.post('/users/:userId/reactivate', (req, res, next) => setUserActive(req, res, next, {
  to: true, action: 'platform.user_reactivated',
}));

// ----------------------------------------------------------- registrations

// GET /api/platform/registrations?status=pending|approved|rejected
router.get('/registrations', async (req, res, next) => {
  try {
    const status = STATUSES.includes(req.query.status) ? req.query.status : 'pending';
    const { page, pageSize, skip } = paging(req);
    const users = await User.find({ approvalStatus: statusFilter(status) })
      .sort({ [status === 'pending' ? 'createdAt' : 'approvalDecidedAt']: status === 'pending' ? 1 : -1, _id: 1 })
      .skip(skip)
      .limit(pageSize)
      .populate('approvalDecidedBy', 'fullName email')
      .exec();
    const counts = {};
    for (const s of STATUSES) counts[s] = await User.countDocuments({ approvalStatus: statusFilter(s) });
    const registrations = (await describe(users)).map((r) => ({ ...r, approvalStatus: r.approvalStatus || 'pending' }));
    return res.json({ status, manualApproval: manualApproval(), counts, registrations, page, pageSize });
  } catch (err) {
    return next(err);
  }
});

async function decide(req, res, next, { to, from, action }) {
  try {
    // Outside manual approval a decision would change nothing about access, so
    // none is recorded (a "rejected" account could still sign in and work).
    if (!manualApproval()) {
      return res.status(409).json({ error: 'Manual approval is not enabled on this server; accounts are cleared by email verification.', code: 'MANUAL_APPROVAL_DISABLED' });
    }
    const { userId } = req.params;
    if (!validId(userId)) return res.status(404).json({ error: 'Registration not found' });
    const target = await User.findById(userId).select('approvalStatus platformRole email').exec();
    if (!target) return res.status(404).json({ error: 'Registration not found' });
    const previousStatus = target.approvalStatus || 'pending';

    if (to === 'rejected') {
      if (String(target._id) === String(req.user._id)) {
        return res.status(400).json({ error: 'You cannot reject your own account', code: 'CANNOT_REJECT_SELF' });
      }
      if (target.platformRole === 'platform_admin') {
        return res.status(409).json({ error: 'Remove platform administrator status before rejecting this account', code: 'TARGET_IS_PLATFORM_ADMIN' });
      }
    }

    const reason = to === 'rejected' ? clean(req.body && req.body.reason, 300) || null : null;
    // Atomic transition: two administrators cannot both decide the same registration.
    const updated = await User.findOneAndUpdate(
      { _id: target._id, approvalStatus: { $in: from } },
      { $set: { approvalStatus: to, approvalDecidedAt: new Date(), approvalDecidedBy: req.user._id, approvalReason: reason } },
      { new: true }
    ).populate('approvalDecidedBy', 'fullName email').exec();
    if (!updated) {
      return res.status(409).json({ error: `This registration is already ${to}`, code: 'ALREADY_DECIDED' });
    }

    // A rejected account loses any session it had.
    if (to === 'rejected') await revokeAllUserSessions(updated._id);
    await auditForUserHospitals(req, action, updated._id, {
      metadata: { email: updated.email, previousStatus, reason: reason || undefined },
    });
    const [registration] = await describe([updated]);
    return res.json({ registration });
  } catch (err) {
    return next(err);
  }
}

// POST /api/platform/registrations/:userId/approve
router.post('/registrations/:userId/approve', (req, res, next) => decide(req, res, next, {
  to: 'approved', from: ['pending', null, 'rejected'], action: 'platform.registration_approved',
}));

// POST /api/platform/registrations/:userId/reject  { reason? }
router.post('/registrations/:userId/reject', (req, res, next) => decide(req, res, next, {
  to: 'rejected', from: ['pending', null, 'approved'], action: 'platform.registration_rejected',
}));

// ---------------------------------------------- superusers and invitations

// GET /api/platform/superusers
router.get('/superusers', async (req, res, next) => {
  try {
    const users = await User.find({ platformRole: 'platform_admin' }).sort({ createdAt: 1 }).exec();
    return res.json({
      superusers: users.map((u) => ({
        id: String(u._id),
        fullName: u.fullName,
        email: u.email,
        isActive: u.isActive,
        lastLoginAt: u.lastLoginAt,
        createdAt: u.createdAt,
        isSelf: String(u._id) === String(req.user._id),
      })),
    });
  } catch (err) {
    return next(err);
  }
});

function invitationState(inv, now = new Date()) {
  if (inv.acceptedAt) return 'accepted';
  if (inv.revokedAt) return 'revoked';
  if (inv.expiresAt <= now) return 'expired';
  return 'pending';
}

function invitationJSON(inv) {
  return {
    id: String(inv._id),
    email: inv.email,
    delivery: inv.delivery,
    state: invitationState(inv),
    invitedBy: person(inv.invitedBy),
    acceptedBy: person(inv.acceptedBy),
    expiresAt: inv.expiresAt,
    acceptedAt: inv.acceptedAt,
    revokedAt: inv.revokedAt,
    createdAt: inv.createdAt,
  };
}

// GET /api/platform/invitations - recent superuser invitations (never tokens).
router.get('/invitations', async (req, res, next) => {
  try {
    const invitations = await PlatformInvitation.find({})
      .populate('invitedBy', 'fullName email')
      .populate('acceptedBy', 'fullName email')
      .sort({ createdAt: -1 })
      .limit(50)
      .exec();
    return res.json({ invitations: invitations.map(invitationJSON), ttlHours: INVITATION_TTL_HOURS });
  } catch (err) {
    return next(err);
  }
});

// POST /api/platform/invitations { email, currentPassword }
// Only an existing superuser can invite, and must re-enter their own password.
// With email available the link goes only to the invitee's inbox. Without it
// (staging) the link is returned once, in this response only, for the inviter
// to hand over themselves; it is never stored readably or logged.
router.post('/invitations', sensitiveLimiter, async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body && req.body.email);
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Enter a valid email address', fieldErrors: { email: 'Enter a valid email address' } });
    }
    const inviter = await User.findById(req.user._id).select('+passwordHash').exec();
    const passwordOk = await verifyPassword(req.body && req.body.currentPassword, inviter && inviter.passwordHash);
    if (!passwordOk) {
      await audit(req, 'platform.superuser_invitation_denied', { metadata: { email, reason: 'password_confirmation_failed' } });
      return res.status(403).json({ error: 'Your password was not correct', code: 'PASSWORD_CONFIRMATION_FAILED', fieldErrors: { currentPassword: 'Your password was not correct' } });
    }
    const existing = await User.findOne({ email }).select('platformRole').exec();
    if (existing && existing.platformRole === 'platform_admin') {
      return res.status(409).json({ error: 'This person is already a Platform Superuser', code: 'ALREADY_SUPERUSER' });
    }

    const delivery = invitationDelivery();
    const token = generateToken(32);
    const invitation = await PlatformInvitation.create({
      email,
      tokenHash: hashToken(token),
      invitedBy: req.user._id,
      delivery,
      expiresAt: new Date(Date.now() + INVITATION_TTL_HOURS * 60 * 60 * 1000),
    });

    if (delivery === 'email') {
      const sent = await mailer.sendPlatformInvitation({ to: email, token, inviterName: req.user.fullName, hours: INVITATION_TTL_HOURS });
      if (!mailer.deliveryAccepted(sent)) {
        await PlatformInvitation.deleteOne({ _id: invitation._id }).exec();
        return res.status(503).json({ error: 'The invitation email could not be sent. Please try again later.', code: 'EMAIL_DELIVERY_FAILED' });
      }
    }

    // One live invitation per email: retire earlier ones.
    await PlatformInvitation.updateMany(
      { email, acceptedAt: null, revokedAt: null, _id: { $lt: invitation._id } },
      { revokedAt: new Date(), revokedBy: req.user._id }
    ).exec();
    await audit(req, 'platform.superuser_invited', { target: String(invitation._id), metadata: { email, delivery } });

    await invitation.populate('invitedBy', 'fullName email');
    return res.status(201).json({
      invitation: invitationJSON(invitation),
      // Present only when there is no email: shown once, never retrievable again.
      link: delivery === 'manual' ? mailer.platformInvitationLink(token) : undefined,
    });
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/platform/invitations/:id
router.delete('/invitations/:id', async (req, res, next) => {
  try {
    if (!validId(req.params.id)) return res.status(404).json({ error: 'Invitation not found' });
    const invitation = await PlatformInvitation.findOneAndUpdate(
      { _id: req.params.id, acceptedAt: null, revokedAt: null },
      { revokedAt: new Date(), revokedBy: req.user._id },
      { new: true }
    ).exec();
    if (!invitation) return res.status(404).json({ error: 'Invitation not found' });
    await audit(req, 'platform.superuser_invitation_revoked', { target: String(invitation._id), metadata: { email: invitation.email } });
    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
});

// ------------------------------------------------------------- audit log

// GET /api/platform/audit?action=<prefix>&hospital=<id>&platformOnly=true&before=<iso>
router.get('/audit', async (req, res, next) => {
  try {
    const filter = {};
    const action = clean(req.query.action, 60);
    if (action && /^[a-z_.]+$/.test(action)) filter.action = new RegExp(`^${escapeRegex(action)}`);
    if (req.query.hospital) {
      if (!validId(req.query.hospital)) return res.json({ entries: [], nextBefore: null });
      filter.organization = req.query.hospital;
    }
    if (req.query.platformOnly === 'true') Object.assign(filter, platformActivityFilter());
    const before = req.query.before ? new Date(req.query.before) : null;
    if (before && !Number.isNaN(before.getTime())) filter.createdAt = { $lt: before };

    const limit = 100;
    const entries = await AuditLog.find(filter)
      .populate('actor', 'fullName email')
      .populate('organization', 'name shortName')
      .sort({ createdAt: -1 })
      .limit(limit)
      .exec();
    return res.json({
      entries: entries.map(auditEntry),
      nextBefore: entries.length === limit ? entries[entries.length - 1].createdAt : null,
    });
  } catch (err) {
    return next(err);
  }
});

// -------------------------------------------------------------- settings

// GET /api/platform/settings - how this deployment is configured. Read-only:
// these come from the server's environment and change only by redeploying.
router.get('/settings', (req, res) => {
  const appOrigin = (() => {
    try { return new URL(process.env.APP_URL).origin; } catch (err) { return null; }
  })();
  res.json({
    environment: process.env.SPIN_ENVIRONMENT || process.env.NODE_ENV || 'development',
    appOrigin,
    registrationMode: registrationMode(),
    accountVerification: verificationMode(),
    emailProviderConfigured: mailer.isConfigured(),
    sessionIdleHours: Number(process.env.SESSION_IDLE_HOURS) || 12,
    sessionMaxDays: Number(process.env.SESSION_MAX_DAYS) || 7,
    superuserInvitationHours: INVITATION_TTL_HOURS,
    superuserInvitationDelivery: invitationDelivery(),
  });
});

module.exports = router;
module.exports.INVITATION_TTL_HOURS = INVITATION_TTL_HOURS;
