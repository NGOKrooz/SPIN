const express = require('express');

const PlatformInvitation = require('../models/PlatformInvitation');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { requireCsrf } = require('../auth/middleware');
const { hashToken, hashPassword, validatePasswordStrength } = require('../auth/credentials');
const { createSession, revokeAllUserSessions, setSessionCookie } = require('../auth/sessions');
const { buildSessionPayload, pickActiveOrganization } = require('../auth/profile');
const { sensitiveLimiter } = require('../auth/rateLimit');
const { clean } = require('../auth/validation');

// Accepting a Platform Superuser invitation. This is the only way the API ever
// grants the platform role, and it needs a live invitation that an existing
// superuser created (routes/platform.js). There is no other superuser signup.
const router = express.Router();
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
const INVALID = 'This invitation is invalid, has expired or has already been used.';

async function findUsableInvitation(token) {
  if (!token || typeof token !== 'string') return null;
  const invitation = await PlatformInvitation.findOne({ tokenHash: hashToken(token) })
    .populate('invitedBy', 'fullName platformRole isActive')
    .exec();
  if (!invitation || !invitation.isUsable()) return null;
  // An invitation dies with its inviter's authority.
  const inviter = invitation.invitedBy;
  if (!inviter || inviter.platformRole !== 'platform_admin' || !inviter.isActive) return null;
  return invitation;
}

// POST /api/platform-invitations/lookup { token } - details for the acceptance page.
router.post('/lookup', sensitiveLimiter, async (req, res, next) => {
  try {
    const invitation = await findUsableInvitation(req.body && req.body.token);
    if (!invitation) return res.status(404).json({ error: INVALID });
    return res.json({
      email: invitation.email,
      invitedBy: invitation.invitedBy.fullName,
      expiresAt: invitation.expiresAt,
      accountExists: Boolean(await User.exists({ email: invitation.email })),
      signedInAsInvitee: Boolean(req.user && req.user.email === invitation.email),
    });
  } catch (err) {
    return next(err);
  }
});

// POST /api/platform-invitations/accept
//  - new person: { token, fullName, password, passwordConfirm } creates the account
//  - existing account: must be signed in as the invited email
router.post('/accept', sensitiveLimiter, requireCsrf, async (req, res, next) => {
  try {
    const body = req.body || {};
    const invitation = await findUsableInvitation(body.token);
    if (!invitation) return res.status(400).json({ error: INVALID });

    let user = await User.findOne({ email: invitation.email }).exec();
    let createdUser = false;
    if (user) {
      if (!req.user || String(req.user._id) !== String(user._id)) {
        return res.status(409).json({ error: 'An account already exists for this email. Sign in as that account, then open the invitation link again.', code: 'SIGN_IN_REQUIRED' });
      }
      if (!user.isActive) return res.status(403).json({ error: 'This account has been deactivated' });
    } else {
      const fullName = clean(body.fullName, 120);
      if (fullName.length < 2) return res.status(400).json({ error: 'Enter your full name', fieldErrors: { fullName: 'Enter your full name' } });
      const passwordError = validatePasswordStrength(body.password);
      if (passwordError) return res.status(400).json({ error: passwordError, fieldErrors: { password: passwordError } });
      if (body.password !== body.passwordConfirm) {
        return res.status(400).json({ error: 'Passwords do not match', fieldErrors: { passwordConfirm: 'Passwords do not match' } });
      }
      // Created without the platform role; it is granted only after the
      // invitation has been claimed below.
      user = await User.create({
        fullName,
        email: invitation.email,
        passwordHash: await hashPassword(body.password),
        emailVerified: false,
        approvalStatus: 'pending',
      });
      createdUser = true;
    }

    // Claim atomically, so two concurrent accepts cannot both succeed.
    const claimed = await PlatformInvitation.findOneAndUpdate(
      { _id: invitation._id, acceptedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } },
      { acceptedAt: new Date(), acceptedBy: user._id },
      { new: true }
    ).exec();
    if (!claimed) {
      if (createdUser) await User.deleteOne({ _id: user._id });
      return res.status(400).json({ error: INVALID });
    }

    // The grant is recorded before it is made. If the record cannot be
    // written, the invitation is released again and nothing is granted.
    let acceptance;
    try {
      acceptance = await AuditLog.create({
        action: 'platform.superuser_invitation_accepted',
        actor: user._id,
        target: String(invitation._id),
        metadata: { email: user.email, newAccount: createdUser, delivery: invitation.delivery, invitedBy: invitation.invitedBy.fullName },
        ip: String(req.ip || ''),
      });
    } catch (auditErr) {
      console.error(`[audit] Could not record a superuser invitation acceptance; not granted: ${auditErr.message}`);
      await PlatformInvitation.updateOne({ _id: invitation._id, acceptedBy: user._id }, { acceptedAt: null, acceptedBy: null }).exec();
      if (createdUser) await User.deleteOne({ _id: user._id });
      return res.status(503).json({ error: 'The invitation could not be accepted right now. Please try again.', code: 'AUDIT_UNAVAILABLE' });
    }

    user.platformRole = 'platform_admin';
    user.approvalStatus = 'approved';
    user.approvalDecidedAt = new Date();
    user.approvalDecidedBy = invitation.invitedBy._id;
    // Only an emailed link proves control of the inbox. A link handed over in
    // person (no email on staging) leaves the address unverified.
    if (invitation.delivery === 'email') user.emailVerified = true;
    try {
      await user.save();
    } catch (saveErr) {
      // Nothing was granted: release the invitation so it can be used again,
      // and mark the acceptance record so it does not read as a grant.
      await PlatformInvitation.updateOne({ _id: invitation._id, acceptedBy: user._id }, { acceptedAt: null, acceptedBy: null }).exec();
      await AuditLog.updateOne({ _id: acceptance._id }, { $set: { 'metadata.outcome': 'failed_not_granted' } }).exec().catch(() => {});
      if (createdUser) await User.deleteOne({ _id: user._id });
      throw saveErr;
    }

    // New privileges: every earlier session of this account ends (one taken
    // before the grant must not carry on as if nothing changed), and this
    // browser gets a fresh session token.
    await revokeAllUserSessions(user._id);
    const organizationId = await pickActiveOrganization(user._id);
    const { token: sessionToken, session } = await createSession({ userId: user._id, organizationId, req });
    setSessionCookie(res, sessionToken);

    return res.json(await buildSessionPayload(user, session));
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'An account already exists for this email. Sign in to accept the invitation.', code: 'SIGN_IN_REQUIRED' });
    }
    return next(err);
  }
});

module.exports = router;
