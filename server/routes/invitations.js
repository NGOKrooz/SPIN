const express = require('express');

const Invitation = require('../models/Invitation');
const Organization = require('../models/Organization');
const Membership = require('../models/Membership');
const User = require('../models/User');
const { requireCsrf } = require('../auth/middleware');
const { hashToken, hashPassword, validatePasswordStrength } = require('../auth/credentials');
const { createSession, revokeSession, setSessionCookie } = require('../auth/sessions');
const { buildSessionPayload } = require('../auth/profile');
const { sensitiveLimiter } = require('../auth/rateLimit');
const { clean } = require('../auth/validation');
const { audit } = require('../auth/audit');
const { verificationMode } = require('../config/authConfig');

const router = express.Router();
const INVALID = 'This invitation is invalid, has expired or has already been used.';

async function findUsableInvitation(token) {
  if (!token || typeof token !== 'string') return null;
  const invitation = await Invitation.findOne({ tokenHash: hashToken(token) }).exec();
  if (!invitation || !invitation.isUsable()) return null;
  const organization = await Organization.findById(invitation.organization).exec();
  if (!organization || organization.status !== 'active') return null;
  return { invitation, organization };
}

// POST /api/invitations/lookup - details for the acceptance page.
// (POST so the token never lands in URL-based request logs.)
router.post('/lookup', sensitiveLimiter, async (req, res, next) => {
  try {
    const found = await findUsableInvitation(req.body && req.body.token);
    if (!found) return res.status(404).json({ error: INVALID });
    const { invitation, organization } = found;
    const accountExists = Boolean(await User.exists({ email: invitation.email }));
    return res.json({
      email: invitation.email,
      role: invitation.role,
      organization: { name: organization.name, shortName: organization.shortName, logoUrl: organization.toPublicJSON().logoUrl },
      accountExists,
      signedInAsInvitee: Boolean(req.user && req.user.email === invitation.email),
    });
  } catch (err) {
    return next(err);
  }
});

// POST /api/invitations/accept
//  - new person: { token, fullName, password, passwordConfirm } creates the account
//  - existing account: must be signed in as the invited email
router.post('/accept', sensitiveLimiter, requireCsrf, async (req, res, next) => {
  try {
    const { token } = req.body || {};
    const found = await findUsableInvitation(token);
    if (!found) return res.status(400).json({ error: INVALID });
    const { invitation, organization } = found;

    let user = await User.findOne({ email: invitation.email }).exec();
    let createdUser = false;

    if (user) {
      if (!req.user || String(req.user._id) !== String(user._id)) {
        return res.status(409).json({ error: 'An account already exists for this email. Sign in as that account to accept the invitation.', code: 'SIGN_IN_REQUIRED' });
      }
      if (!user.isActive) return res.status(403).json({ error: 'This account has been deactivated' });
    } else {
      const fullName = clean(req.body.fullName, 120);
      if (fullName.length < 2) return res.status(400).json({ error: 'Enter your full name', fieldErrors: { fullName: 'Enter your full name' } });
      const passwordError = validatePasswordStrength(req.body.password);
      if (passwordError) return res.status(400).json({ error: passwordError, fieldErrors: { password: passwordError } });
      if (req.body.password !== req.body.passwordConfirm) {
        return res.status(400).json({ error: 'Passwords do not match', fieldErrors: { passwordConfirm: 'Passwords do not match' } });
      }
      // Invitation links are only ever emailed to the invitee (the API never
      // returns them to the inviter), so holding one proves control of this
      // inbox. An existing account is NOT verified by accepting: it keeps its
      // own verification state and must confirm its email the normal way.
      user = await User.create({
        fullName,
        email: invitation.email,
        passwordHash: await hashPassword(req.body.password),
        emailVerified: true,
        // Staging manual approval: every new account waits for a platform administrator.
        approvalStatus: verificationMode() === 'manual_approval' ? 'pending' : null,
      });
      createdUser = true;
    }

    // Claim the invitation atomically so two concurrent accepts cannot both succeed.
    const claimed = await Invitation.findOneAndUpdate(
      { _id: invitation._id, acceptedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } },
      { acceptedAt: new Date(), acceptedBy: user._id },
      { new: true }
    ).exec();
    if (!claimed) {
      if (createdUser) await User.deleteOne({ _id: user._id });
      return res.status(400).json({ error: INVALID });
    }

    const existing = await Membership.findOne({ user: user._id, organization: organization._id }).exec();
    if (existing) {
      // Re-inviting a deactivated member reactivates them with the invited role.
      existing.role = invitation.role;
      existing.status = 'active';
      existing.invitedBy = invitation.invitedBy;
      await existing.save();
    } else {
      await Membership.create({
        user: user._id,
        organization: organization._id,
        role: invitation.role,
        invitedBy: invitation.invitedBy,
      });
    }

    if (req.session) await revokeSession(req.session._id);
    const { token: sessionToken, session } = await createSession({ userId: user._id, organizationId: organization._id, req });
    setSessionCookie(res, sessionToken);

    await audit(req, 'organization.invitation_accepted', {
      actor: user._id,
      organization: organization._id,
      target: invitation._id,
      metadata: { role: invitation.role, newAccount: createdUser },
    });

    return res.json(await buildSessionPayload(user, session));
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'An account already exists for this email. Sign in to accept the invitation.', code: 'SIGN_IN_REQUIRED' });
    }
    return next(err);
  }
});

module.exports = router;
