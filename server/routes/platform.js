const express = require('express');
const mongoose = require('mongoose');

const User = require('../models/User');
const Membership = require('../models/Membership');
const { requireAuth, requireCsrf } = require('../auth/middleware');
const { accountAccessState, accessDenial } = require('../auth/access');
const { revokeAllUserSessions } = require('../auth/sessions');
const { clean } = require('../auth/validation');
const { audit } = require('../auth/audit');
const { verificationMode } = require('../config/authConfig');

// Platform administration: reviewing registrations (staging manual approval).
// Platform admins see account and hospital identity details only. This router
// never runs inside a tenant scope and never reads hospital-owned data
// (interns, units, rotations, ...); platform-admin status grants no access to
// any hospital workspace.
const router = express.Router();
const STATUSES = ['pending', 'approved', 'rejected'];
const manualApproval = () => verificationMode() === 'manual_approval';

// Under manual approval an account with no decision yet (approvalStatus null,
// e.g. created before the mode was switched on) is pending too, exactly as
// auth/access.js treats it, so it can always be found and decided.
const statusFilter = (status) => (status === 'pending' && manualApproval()
  ? { $in: ['pending', null] }
  : status);

function requirePlatformAdmin(req, res, next) {
  if (!req.user || req.user.platformRole !== 'platform_admin') {
    return res.status(403).json({ error: 'Platform administrator access is required', code: 'PLATFORM_ADMIN_REQUIRED' });
  }
  const access = accountAccessState(req.user);
  if (access !== 'ok') return res.status(403).json(accessDenial(access));
  return next();
}

router.use(requireAuth, requireCsrf, requirePlatformAdmin);

const person = (u) => (u && u.fullName ? { fullName: u.fullName, email: u.email } : null);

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

// GET /api/platform/registrations?status=pending|approved|rejected
router.get('/registrations', async (req, res, next) => {
  try {
    const status = STATUSES.includes(req.query.status) ? req.query.status : 'pending';
    const users = await User.find({ approvalStatus: statusFilter(status) })
      .sort({ [status === 'pending' ? 'createdAt' : 'approvalDecidedAt']: status === 'pending' ? 1 : -1 })
      .limit(200)
      .populate('approvalDecidedBy', 'fullName email')
      .exec();
    const counts = {};
    for (const s of STATUSES) counts[s] = await User.countDocuments({ approvalStatus: statusFilter(s) });
    const registrations = (await describe(users)).map((r) => ({ ...r, approvalStatus: r.approvalStatus || 'pending' }));
    return res.json({ status, manualApproval: manualApproval(), counts, registrations });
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
    if (!mongoose.isValidObjectId(userId)) return res.status(404).json({ error: 'Registration not found' });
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
    await audit(req, action, {
      target: String(updated._id),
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

module.exports = router;
