const express = require('express');

const User = require('../models/User');
const Membership = require('../models/Membership');
const AuthToken = require('../models/AuthToken');
const {
  normalizeEmail,
  isValidEmail,
  validatePasswordStrength,
  hashPassword,
  verifyPassword,
  generateToken,
  hashToken,
} = require('../auth/credentials');
const {
  createSession,
  revokeSession,
  revokeAllUserSessions,
  setSessionCookie,
  clearSessionCookie,
} = require('../auth/sessions');
const { requireAuth, requireCsrf } = require('../auth/middleware');
const { loginLimiter, sensitiveLimiter } = require('../auth/rateLimit');
const { validateRegistration, validationResponse } = require('../auth/validation');
const { pickActiveOrganization, buildSessionPayload } = require('../auth/profile');
const { audit } = require('../auth/audit');
const mailer = require('../auth/mailer');
const { runInBackground } = require('../auth/background');
const { registerOrganization, RegistrationError } = require('../services/organizationService');
const { registrationMode, verificationMode } = require('../config/authConfig');

const router = express.Router();

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
const VERIFY_TOKEN_TTL_MS = 48 * 60 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const GENERIC_LOGIN_ERROR = 'Invalid email or password';
const RESET_REQUESTED_MESSAGE = 'If an account exists for that email, a reset link has been sent.';

const { deliveryAccepted, deliveryStatus } = mailer;

// Creates a single-use token and emails it with send(token). Only after the
// email went out are the user's older tokens of that type invalidated, so a
// failed send never leaves them without a working link; the unsent token is
// discarded instead. Older means created earlier (ObjectId order), so two
// concurrent requests cannot cancel each other's links.
async function sendNewAuthToken(userId, type, ttlMs, send) {
  const token = generateToken(32);
  const record = await AuthToken.create({ type, tokenHash: hashToken(token), user: userId, expiresAt: new Date(Date.now() + ttlMs) });
  const delivery = await send(token);
  if (deliveryAccepted(delivery)) {
    await AuthToken.updateMany({ user: userId, type, usedAt: null, _id: { $lt: record._id } }, { usedAt: new Date() }).exec();
  } else {
    await AuthToken.deleteOne({ _id: record._id }).exec();
  }
  return delivery;
}

// After a password reset or change, no previously emailed reset link may still work.
async function invalidateResetTokens(userId) {
  await AuthToken.updateMany({ user: userId, type: 'password_reset', usedAt: null }, { usedAt: new Date() }).exec();
}

// Atomically marks a token used, so it can only ever be redeemed once.
async function consumeAuthToken(token, type) {
  if (!token || typeof token !== 'string') return null;
  return AuthToken.findOneAndUpdate(
    { tokenHash: hashToken(token), type, usedAt: null, expiresAt: { $gt: new Date() } },
    { usedAt: new Date() },
    { new: true }
  ).exec();
}

async function startSession(req, res, user, organizationId) {
  if (req.session) await revokeSession(req.session._id);
  const { token, session } = await createSession({ userId: user._id, organizationId, req });
  setSessionCookie(res, token);
  return session;
}

// POST /api/auth/register - create a hospital workspace and its owner account
router.post('/register', sensitiveLimiter, async (req, res, next) => {
  if (registrationMode() !== 'open') {
    return res.status(403).json({
      error: 'New accounts can only be created through an invitation from a hospital administrator.',
      code: 'REGISTRATION_INVITE_ONLY',
    });
  }
  const { values, errors } = validateRegistration(req.body);
  if (Object.keys(errors).length) return validationResponse(res, errors);

  try {
    const manualApproval = verificationMode() === 'manual_approval';
    const passwordHash = await hashPassword(req.body.password);
    const { organization, user } = await registerOrganization({
      ...values,
      passwordHash,
      approvalStatus: manualApproval ? 'pending' : null,
    });

    const session = await startSession(req, res, user, organization._id);
    await audit(req, 'organization.registered', {
      actor: user._id,
      organization: organization._id,
      target: organization._id,
      metadata: { slug: organization.slug, approval: manualApproval ? 'pending' : undefined },
    });

    // Manual approval (staging): no verification email is sent or claimed; a
    // platform administrator decides instead.
    if (manualApproval) {
      const payload = await buildSessionPayload(user, session);
      return res.status(201).json({ ...payload, emailDelivery: 'not_required' });
    }

    const delivery = await sendNewAuthToken(user._id, 'email_verification', VERIFY_TOKEN_TTL_MS,
      (token) => mailer.sendEmailVerification({ to: user.email, token }));
    // Starts the resend cooldown; a failed send leaves it open for an immediate retry.
    if (deliveryAccepted(delivery)) {
      await User.updateOne({ _id: user._id }, { verificationEmailSentAt: new Date() }).exec();
    }

    const payload = await buildSessionPayload(user, session);
    return res.status(201).json({ ...payload, emailDelivery: deliveryStatus(delivery) });
  } catch (err) {
    if (err instanceof RegistrationError) {
      return res.status(err.status).json({ error: err.message, fieldErrors: err.field ? { [err.field]: err.message } : undefined });
    }
    return next(err);
  }
});

// POST /api/auth/login
router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body && req.body.email);
    const password = req.body && req.body.password;
    if (!isValidEmail(email) || typeof password !== 'string' || !password) {
      await verifyPassword('', null); // keep timing consistent
      return res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    }

    const user = await User.findOne({ email }).select('+passwordHash').exec();
    const passwordOk = await verifyPassword(password, user ? user.passwordHash : null);
    if (!user || !passwordOk || !user.isActive) {
      await audit(req, 'auth.login_failed', { actor: user ? user._id : null, metadata: { reason: !user ? 'unknown_email' : (!passwordOk ? 'bad_password' : 'inactive') } });
      return res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    }

    const organizationId = await pickActiveOrganization(user._id);
    const session = await startSession(req, res, user, organizationId);
    user.lastLoginAt = new Date();
    await user.save();
    await audit(req, 'auth.login', { actor: user._id, organization: organizationId });

    return res.json(await buildSessionPayload(user, session));
  } catch (err) {
    return next(err);
  }
});

// POST /api/auth/logout
router.post('/logout', requireCsrf, async (req, res, next) => {
  try {
    if (req.session) {
      await revokeSession(req.session._id);
      await audit(req, 'auth.logout', { organization: req.session.activeOrganization });
    }
    clearSessionCookie(res);
    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
});

// GET /api/auth/me - restore the session after a page refresh
router.get('/me', requireAuth, async (req, res, next) => {
  try {
    return res.json(await buildSessionPayload(req.user, req.session));
  } catch (err) {
    return next(err);
  }
});

// POST /api/auth/switch-organization - change the active workspace
router.post('/switch-organization', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    const target = String((req.body && req.body.organizationId) || '');
    const membership = await Membership.findOne({ user: req.user._id, organization: target, status: 'active' }).exec().catch(() => null);
    const organizationId = membership ? await pickActiveOrganization(req.user._id, membership.organization) : null;
    if (!membership || String(organizationId) !== String(membership.organization)) {
      return res.status(403).json({ error: 'You do not have access to this organization' });
    }
    req.session.activeOrganization = membership.organization;
    await req.session.save();
    await audit(req, 'auth.switch_organization', { organization: membership.organization });
    return res.json(await buildSessionPayload(req.user, req.session));
  } catch (err) {
    return next(err);
  }
});

// POST /api/auth/forgot-password - always answers the same way, at the same speed.
// The account lookup, token and email all happen after the response is sent, so
// neither the body, the status nor the timing shows whether the account exists.
router.post('/forgot-password', sensitiveLimiter, (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const audited = { ip: req.ip };
  res.json({ success: true, message: RESET_REQUESTED_MESSAGE });

  if (!isValidEmail(email)) return;
  runInBackground('password reset request', async () => {
    const user = await User.findOne({ email, isActive: true }).exec();
    if (!user) return;
    // A delivery failure is logged by the mailer and recorded in the audit log.
    const delivery = await sendNewAuthToken(user._id, 'password_reset', RESET_TOKEN_TTL_MS,
      (token) => mailer.sendPasswordReset({ to: user.email, token }));
    await audit(audited, 'auth.password_reset_requested', { actor: user._id, metadata: { emailDelivery: deliveryStatus(delivery) } });
  });
});

// POST /api/auth/reset-password
router.post('/reset-password', sensitiveLimiter, async (req, res, next) => {
  try {
    const { token, password, passwordConfirm } = req.body || {};
    const passwordError = validatePasswordStrength(password);
    if (passwordError) return res.status(400).json({ error: passwordError, fieldErrors: { password: passwordError } });
    if (passwordConfirm !== undefined && passwordConfirm !== password) {
      return res.status(400).json({ error: 'Passwords do not match', fieldErrors: { passwordConfirm: 'Passwords do not match' } });
    }

    const record = await consumeAuthToken(token, 'password_reset');
    if (!record) return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.' });

    const user = await User.findById(record.user).exec();
    if (!user || !user.isActive) return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.' });

    user.passwordHash = await hashPassword(password);
    user.passwordChangedAt = new Date();
    await user.save();
    await invalidateResetTokens(user._id);
    await revokeAllUserSessions(user._id);
    await audit(req, 'auth.password_reset_completed', { actor: user._id });

    clearSessionCookie(res);
    return res.json({ success: true, message: 'Your password has been reset. Please sign in.' });
  } catch (err) {
    return next(err);
  }
});

// POST /api/auth/change-password - signed-in password change
router.post('/change-password', requireAuth, requireCsrf, sensitiveLimiter, async (req, res, next) => {
  try {
    const { currentPassword, password, passwordConfirm } = req.body || {};
    const user = await User.findById(req.user._id).select('+passwordHash').exec();
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      return res.status(400).json({ error: 'Current password is incorrect', fieldErrors: { currentPassword: 'Current password is incorrect' } });
    }
    const passwordError = validatePasswordStrength(password);
    if (passwordError) return res.status(400).json({ error: passwordError, fieldErrors: { password: passwordError } });
    if (passwordConfirm !== password) {
      return res.status(400).json({ error: 'Passwords do not match', fieldErrors: { passwordConfirm: 'Passwords do not match' } });
    }

    user.passwordHash = await hashPassword(password);
    user.passwordChangedAt = new Date();
    await user.save();
    await invalidateResetTokens(user._id);
    await revokeAllUserSessions(user._id, { exceptSessionId: req.session._id });
    await audit(req, 'auth.password_changed');
    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
});

// POST /api/auth/verify-email
router.post('/verify-email', sensitiveLimiter, async (req, res, next) => {
  try {
    const token = req.body && req.body.token;
    const record = await consumeAuthToken(token, 'email_verification');
    if (record) {
      await User.updateOne({ _id: record.user }, { emailVerified: true, updatedAt: new Date() }).exec();
      await audit(req, 'auth.email_verified', { actor: record.user });
      return res.json({ success: true });
    }

    // Not redeemable: say why, without changing anything.
    const known = typeof token === 'string' && token
      ? await AuthToken.findOne({ tokenHash: hashToken(token), type: 'email_verification' }).exec()
      : null;
    if (!known) {
      return res.status(400).json({ error: 'This verification link is not valid. Make sure you used the complete link from the email.', code: 'TOKEN_INVALID' });
    }
    if (known.usedAt) {
      return res.status(400).json({ error: 'This verification link has already been used or was replaced by a newer one.', code: 'TOKEN_USED' });
    }
    return res.status(400).json({ error: 'This verification link has expired. Request a new one.', code: 'TOKEN_EXPIRED' });
  } catch (err) {
    return next(err);
  }
});

// POST /api/auth/resend-verification
router.post('/resend-verification', requireAuth, requireCsrf, sensitiveLimiter, async (req, res, next) => {
  try {
    if (verificationMode() === 'manual_approval') {
      return res.status(409).json({ error: 'Accounts on this server are approved by an administrator; no verification email is used.', code: 'VERIFICATION_NOT_USED' });
    }
    if (req.user.emailVerified) return res.json({ success: true, emailDelivery: 'not_needed' });

    // Claim the cooldown window in one atomic update: of several simultaneous
    // requests, only one can match, so only one email goes out.
    const now = new Date();
    const previous = await User.findOneAndUpdate(
      {
        _id: req.user._id,
        emailVerified: false,
        $or: [{ verificationEmailSentAt: null }, { verificationEmailSentAt: { $lte: new Date(now.getTime() - RESEND_COOLDOWN_MS) } }],
      },
      { $set: { verificationEmailSentAt: now } },
      { new: false }
    ).exec();

    if (!previous) {
      const current = await User.findById(req.user._id).select('emailVerified verificationEmailSentAt').exec();
      if (current && current.emailVerified) return res.json({ success: true, emailDelivery: 'not_needed' });
      const sentAt = current && current.verificationEmailSentAt ? current.verificationEmailSentAt.getTime() : now.getTime();
      const retryAfterSeconds = Math.max(1, Math.ceil((sentAt + RESEND_COOLDOWN_MS - Date.now()) / 1000));
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        error: `Please wait ${retryAfterSeconds} seconds before requesting another email.`,
        code: 'RESEND_TOO_SOON',
        retryAfterSeconds,
      });
    }

    const delivery = await sendNewAuthToken(req.user._id, 'email_verification', VERIFY_TOKEN_TTL_MS,
      (token) => mailer.sendEmailVerification({ to: req.user.email, token }));
    if (!deliveryAccepted(delivery)) {
      // Give the window back (only if still ours) so the user can retry at once;
      // the previous link was left valid by sendNewAuthToken.
      await User.updateOne(
        { _id: req.user._id, verificationEmailSentAt: now },
        { $set: { verificationEmailSentAt: previous.verificationEmailSentAt || null } }
      ).exec();
      return res.status(503).json({ error: 'We could not send the email right now. Please try again in a few minutes.', code: 'EMAIL_DELIVERY_FAILED' });
    }
    await audit(req, 'auth.verification_resent');
    return res.json({ success: true, emailDelivery: deliveryStatus(delivery) });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
