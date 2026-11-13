const path = require('path');
const request = require('supertest');
const { spawnSync } = require('child_process');

const Organization = require('../models/Organization');
const User = require('../models/User');
const Membership = require('../models/Membership');
const AuthToken = require('../models/AuthToken');
const AuditLog = require('../models/AuditLog');
const Invitation = require('../models/Invitation');
const mailer = require('../auth/mailer');
const { checkAuthConfiguration, parseRegistrationMode } = require('../config/authConfig');
const { hashToken } = require('../auth/credentials');
const {
  PASSWORD,
  startDatabase,
  stopDatabase,
  resetDatabase,
  buildApp,
  hospitalPayload,
  Client,
  registerHospital,
  lastEmailTo,
  tokenFromEmail,
  settleBackgroundWork,
} = require('../test-support/authHelpers');

jest.setTimeout(180000);

// Phase 2: registration modes, mandatory email verification and email delivery.
describe('registration modes and email verification', () => {
  let server;
  let app;

  beforeAll(async () => {
    server = await startDatabase({ replSet: true });
    app = buildApp();
  });

  afterEach(async () => {
    delete process.env.REGISTRATION_MODE;
    jest.restoreAllMocks();
    await resetDatabase();
  });

  afterAll(async () => {
    await stopDatabase(server);
  });

  // Owner invites `email` as a rotation manager; returns the invitation token.
  async function invite(owner, email) {
    const res = await owner.post('/api/organizations/current/invitations', { email, role: 'rotation_manager' });
    expect(res.status).toBe(201);
    return tokenFromEmail(lastEmailTo(email));
  }

  // Moves the user's resend cooldown into the past.
  async function pastCooldown(email) {
    await User.updateOne({ email }, { verificationEmailSentAt: new Date(Date.now() - 2 * 60 * 1000) });
  }

  async function acceptAsNewAccount(token, fullName = 'New Staff') {
    const client = new Client(app);
    const res = client.remember(await client.post('/api/invitations/accept', { token, fullName, password: PASSWORD, passwordConfirm: PASSWORD }));
    return { client, res };
  }

  describe('REGISTRATION_MODE', () => {
    it('defaults to open: anyone can register a hospital', async () => {
      const config = await request(app).get('/api/config');
      expect(config.body).toMatchObject({ registrationMode: 'open', emailVerificationRequired: true });

      const res = await new Client(app).register(hospitalPayload('Alpha'));
      expect(res.status).toBe(201);
      expect(res.body.organization.slug).toBe('alpha');
    });

    it('invite_only refuses self-registration on the server and creates nothing', async () => {
      process.env.REGISTRATION_MODE = 'invite_only';
      expect((await request(app).get('/api/config')).body.registrationMode).toBe('invite_only');

      const res = await request(app).post('/api/auth/register').send(hospitalPayload('Alpha'));
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('REGISTRATION_INVITE_ONLY');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await Organization.countDocuments()).toBe(0);
      expect(await User.countDocuments()).toBe(0);
      expect(mailer.getTestOutbox()).toHaveLength(0);
    });

    it('treats an unrecognised value as invite_only (fails closed) and reports it as a startup error', async () => {
      process.env.REGISTRATION_MODE = 'everyone';
      const res = await request(app).post('/api/auth/register').send(hospitalPayload('Alpha'));
      expect(res.status).toBe(403);
      expect(parseRegistrationMode('everyone')).toMatchObject({ mode: 'invite_only', error: expect.stringMatching(/REGISTRATION_MODE/) });
      expect(parseRegistrationMode(' Invite_Only ')).toEqual({ mode: 'invite_only' });
      expect(parseRegistrationMode('')).toEqual({ mode: 'open' });
    });

    it('existing users can still sign in and use their workspace in invite_only mode', async () => {
      await registerHospital(app, 'Alpha');
      process.env.REGISTRATION_MODE = 'invite_only';

      const client = new Client(app);
      expect((await client.login('owner@alpha.example')).status).toBe(200);
      expect((await client.get('/api/interns')).status).toBe(200);
    });

    it.each(['open', 'invite_only'])('invitation acceptance creates a working, verified account in %s mode', async (mode) => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      process.env.REGISTRATION_MODE = mode;

      const token = await invite(owner, 'staff@alpha.example');
      const { client, res } = await acceptAsNewAccount(token);
      expect(res.status).toBe(200);
      expect(res.body.role).toBe('rotation_manager');
      expect(res.body.user.emailVerified).toBe(true);
      expect((await client.get('/api/interns')).status).toBe(200);
      expect((await new Client(app).login('staff@alpha.example')).status).toBe(200);
    });

    it('accepting an invitation does not verify an existing unverified account; it must verify its own inbox', async () => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      const { client: other, payload } = await registerHospital(app, 'Beta', undefined, { verify: false });
      const ownVerification = tokenFromEmail(lastEmailTo(payload.adminEmail));

      const token = await invite(owner, 'owner@beta.example');
      const accept = other.remember(await other.post('/api/invitations/accept', { token }));
      expect(accept.status).toBe(200);
      expect(accept.body.user.emailVerified).toBe(false);
      expect(await Membership.countDocuments({ user: (await User.findOne({ email: 'owner@beta.example' }))._id })).toBe(2);
      // Neither the invited workspace nor its own one opens before verification.
      expect((await other.get('/api/interns')).body.code).toBe('EMAIL_NOT_VERIFIED');

      expect((await request(app).post('/api/auth/verify-email').send({ token: ownVerification })).status).toBe(200);
      expect((await other.get('/api/interns')).status).toBe(200);
    });
  });

  describe('invitation links stay with the invitee', () => {
    it('never returns the invitation link or token to the inviter, nor records it in the audit log', async () => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      const res = await owner.post('/api/organizations/current/invitations', { email: 'staff@alpha.example', role: 'viewer' });
      const token = tokenFromEmail(lastEmailTo('staff@alpha.example'));

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ invitation: expect.any(Object), emailDelivery: 'sent' });
      expect(JSON.stringify(res.body)).not.toMatch(/token|accept-invite/i);
      expect(JSON.stringify(res.body)).not.toContain(token);
      expect(JSON.stringify(await AuditLog.find({}).lean())).not.toContain(token);
      const members = await owner.get('/api/organizations/current/members');
      expect(JSON.stringify(members.body)).not.toContain(token);
    });

    it('the reported bypass is closed: an inviter cannot get a verified account for an inbox they do not control', async () => {
      // Attacker: owns hospital Alpha (verified) and registered Gamma under someone else's address.
      const { client: attacker } = await registerHospital(app, 'Alpha');
      const { client: squatter } = await registerHospital(app, 'Gamma', { adminEmail: 'target@victim.example' }, { verify: false });
      const invite1 = await attacker.post('/api/organizations/current/invitations', { email: 'target@victim.example', role: 'viewer' });
      const invite2 = await attacker.post('/api/organizations/current/invitations', { email: 'fresh@victim.example', role: 'viewer' });
      expect([invite1.status, invite2.status]).toEqual([201, 201]);

      // Without the emailed token there is nothing to accept with.
      for (const body of [{}, { token: '' }, { token: 'guessed-token' }]) {
        const r = await squatter.post('/api/invitations/accept', { ...body, fullName: 'X Y', password: PASSWORD, passwordConfirm: PASSWORD });
        expect(r.status).toBe(400);
      }
      expect((await User.findOne({ email: 'target@victim.example' })).emailVerified).toBe(false);
      expect(await User.countDocuments({ email: 'fresh@victim.example' })).toBe(0);
      expect((await squatter.get('/api/interns')).body.code).toBe('EMAIL_NOT_VERIFIED');
    });

    it('a failed invitation email creates nothing usable and keeps the earlier invitation valid', async () => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      expect((await owner.post('/api/organizations/current/invitations', { email: 'staff@alpha.example', role: 'viewer' })).status).toBe(201);
      const earlier = tokenFromEmail(lastEmailTo('staff@alpha.example'));

      jest.spyOn(mailer, 'sendInvitation').mockResolvedValueOnce({ delivered: false, channel: 'email' });
      const failed = await owner.post('/api/organizations/current/invitations', { email: 'staff@alpha.example', role: 'admin' });
      expect(failed.status).toBe(503);
      expect(failed.body.code).toBe('EMAIL_DELIVERY_FAILED');
      expect(await Invitation.countDocuments({ email: 'staff@alpha.example' })).toBe(1);
      expect((await request(app).post('/api/invitations/lookup').send({ token: earlier })).status).toBe(200);

      // A successful re-invite replaces the earlier one.
      expect((await owner.post('/api/organizations/current/invitations', { email: 'staff@alpha.example', role: 'admin' })).status).toBe(201);
      expect((await request(app).post('/api/invitations/lookup').send({ token: earlier })).status).toBe(404);
    });
  });

  describe('mandatory email verification', () => {
    it('sends a verification email on registration and keeps the workspace closed until it is used', async () => {
      const { client, payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const message = lastEmailTo(payload.adminEmail);
      expect(message.subject).toMatch(/Verify/);
      expect(message.text).toMatch(/\/verify-email\?token=/);

      // Signed in, but not into the workspace.
      const me = await client.me();
      expect(me.status).toBe(200);
      expect(me.body.user.emailVerified).toBe(false);
      for (const [method, url, body] of [
        ['get', '/api/interns'], ['get', '/api/units'], ['get', '/api/dashboard'], ['get', '/api/organizations/current'],
        ['get', '/api/organizations/current/members'], ['post', '/api/units', { name: 'ICU', durationDays: 20 }],
        ['post', '/api/organizations/current/invitations', { email: 'x@alpha.example', role: 'viewer' }],
      ]) {
        const res = method === 'get' ? await client.get(url) : await client.post(url, body);
        expect([method, url, res.status, res.body.code]).toEqual([method, url, 403, 'EMAIL_NOT_VERIFIED']);
      }

      const verify = await request(app).post('/api/auth/verify-email').send({ token: tokenFromEmail(message) });
      expect(verify.status).toBe(200);
      expect((await client.me()).body.user.emailVerified).toBe(true);
      expect((await client.get('/api/interns')).status).toBe(200);
      expect(await AuditLog.countDocuments({ action: 'auth.email_verified' })).toBe(1);
    });

    it('stores only a hash of a 48-hour token', async () => {
      const { payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const token = tokenFromEmail(lastEmailTo(payload.adminEmail));
      const record = await AuthToken.findOne({ type: 'email_verification' }).lean();

      expect(token.length).toBeGreaterThanOrEqual(40);
      expect(await AuthToken.countDocuments({ tokenHash: token })).toBe(0);
      const hours = (record.expiresAt - record.createdAt) / 36e5;
      expect(hours).toBeGreaterThan(47.9);
      expect(hours).toBeLessThanOrEqual(48);
    });

    it('rejects missing, malformed and unknown tokens', async () => {
      await registerHospital(app, 'Alpha', undefined, { verify: false });
      for (const body of [{}, { token: '' }, { token: 12345 }, { token: 'not-a-real-token' }]) {
        const res = await request(app).post('/api/auth/verify-email').send(body);
        expect([JSON.stringify(body), res.status, res.body.code]).toEqual([JSON.stringify(body), 400, 'TOKEN_INVALID']);
      }
      expect((await User.findOne({ email: 'owner@alpha.example' })).emailVerified).toBe(false);
    });

    it('rejects an expired token and leaves the account unverified', async () => {
      const { payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const token = tokenFromEmail(lastEmailTo(payload.adminEmail));
      await AuthToken.updateMany({ type: 'email_verification' }, { expiresAt: new Date(Date.now() - 1000) });

      const res = await request(app).post('/api/auth/verify-email').send({ token });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('TOKEN_EXPIRED');
      expect((await User.findOne({ email: 'owner@alpha.example' })).emailVerified).toBe(false);
    });

    it('accepts a token once; reusing it is rejected as used', async () => {
      const { payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const token = tokenFromEmail(lastEmailTo(payload.adminEmail));

      expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(200);
      const again = await request(app).post('/api/auth/verify-email').send({ token });
      expect(again.status).toBe(400);
      expect(again.body.code).toBe('TOKEN_USED');
    });

    it('lets a signed-in user request another email; the older link stops working', async () => {
      const { client, payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const first = tokenFromEmail(lastEmailTo(payload.adminEmail));
      await pastCooldown(payload.adminEmail);

      const resend = await client.post('/api/auth/resend-verification');
      expect(resend.status).toBe(200);
      expect(resend.body.emailDelivery).toBe('sent');
      const second = tokenFromEmail(lastEmailTo(payload.adminEmail));
      expect(second).not.toBe(first);

      expect((await request(app).post('/api/auth/verify-email').send({ token: first })).body.code).toBe('TOKEN_USED');
      expect((await request(app).post('/api/auth/verify-email').send({ token: second })).status).toBe(200);

      const after = await client.post('/api/auth/resend-verification');
      expect(after.body.emailDelivery).toBe('not_needed');
    });

    it('rate-limits resending per user, and requires a session and the CSRF token', async () => {
      const { client } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const tooSoon = await client.post('/api/auth/resend-verification');
      expect(tooSoon.status).toBe(429);
      expect(tooSoon.body.code).toBe('RESEND_TOO_SOON');
      expect(Number(tooSoon.headers['retry-after'])).toBeGreaterThan(0);

      expect((await request(app).post('/api/auth/resend-verification')).status).toBe(401);
      expect((await client.agent.post('/api/auth/resend-verification')).status).toBe(403);
    });

    it('when the email cannot be sent: registration still succeeds, resend reports failure, and the previous link keeps working', async () => {
      const failed = { delivered: false, channel: 'email' };
      const spy = jest.spyOn(mailer, 'sendEmailVerification').mockResolvedValueOnce(failed);

      const client = new Client(app);
      const reg = await client.register(hospitalPayload('Alpha'));
      expect(reg.status).toBe(201);
      expect(reg.body.emailDelivery).toBe('not_sent');
      // The unsent token was discarded, so there is nothing to wait for.
      expect(await AuthToken.countDocuments({ type: 'email_verification' })).toBe(0);

      spy.mockRestore();
      const ok = await client.post('/api/auth/resend-verification');
      expect(ok.status).toBe(200);
      const working = tokenFromEmail(lastEmailTo('owner@alpha.example'));

      await pastCooldown('owner@alpha.example');
      jest.spyOn(mailer, 'sendEmailVerification').mockResolvedValueOnce(failed);
      const down = await client.post('/api/auth/resend-verification');
      expect(down.status).toBe(503);
      expect(down.body.code).toBe('EMAIL_DELIVERY_FAILED');

      // The failed attempt gave the cooldown window back: retrying works at once.
      jest.spyOn(mailer, 'sendEmailVerification').mockResolvedValueOnce(failed);
      expect((await client.post('/api/auth/resend-verification')).status).toBe(503);

      expect((await request(app).post('/api/auth/verify-email').send({ token: working })).status).toBe(200);
    });
  });

  describe('resend cooldown under concurrency', () => {
    const usableVerificationTokens = async (email) => {
      const user = await User.findOne({ email });
      return AuthToken.countDocuments({ user: user._id, type: 'email_verification', usedAt: null, expiresAt: { $gt: new Date() } });
    };

    it('five simultaneous resends: exactly one email and one replacement link', async () => {
      const { client, payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const original = tokenFromEmail(lastEmailTo(payload.adminEmail));
      await pastCooldown(payload.adminEmail);
      const sentBefore = mailer.getTestOutbox().filter((m) => m.to === payload.adminEmail).length;

      const results = await Promise.all([1, 2, 3, 4, 5].map(() => client.post('/api/auth/resend-verification')));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 429, 429, 429, 429]);
      results.filter((r) => r.status === 429).forEach((r) => expect(r.body.code).toBe('RESEND_TOO_SOON'));
      expect(mailer.getTestOutbox().filter((m) => m.to === payload.adminEmail).length - sentBefore).toBe(1);
      expect(await usableVerificationTokens(payload.adminEmail)).toBe(1);

      // The one usable link is the newly emailed one.
      expect((await request(app).post('/api/auth/verify-email').send({ token: original })).body.code).toBe('TOKEN_USED');
      expect((await request(app).post('/api/auth/verify-email').send({ token: tokenFromEmail(lastEmailTo(payload.adminEmail)) })).status).toBe(200);
    });

    it('a second burst inside the window gets no email at all', async () => {
      const { client, payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      await pastCooldown(payload.adminEmail);
      expect((await client.post('/api/auth/resend-verification')).status).toBe(200);
      const sentBefore = mailer.getTestOutbox().length;

      const burst = await Promise.all([1, 2, 3, 4, 5].map(() => client.post('/api/auth/resend-verification')));
      expect(burst.every((r) => r.status === 429)).toBe(true);
      expect(mailer.getTestOutbox().length).toBe(sentBefore);
    });

    it('when the winning send fails, the previous link survives and the window is released exactly once', async () => {
      const { client, payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const original = tokenFromEmail(lastEmailTo(payload.adminEmail));
      await pastCooldown(payload.adminEmail);

      // A slow failure, so every competing request runs while the window is claimed.
      jest.spyOn(mailer, 'sendEmailVerification').mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 300));
        return { delivered: false, channel: 'email' };
      });
      const failing = await Promise.all([1, 2, 3, 4, 5].map(() => client.post('/api/auth/resend-verification')));
      expect(failing.filter((r) => r.status === 503)).toHaveLength(1);
      expect(failing.filter((r) => r.status === 429)).toHaveLength(4);
      expect(mailer.sendEmailVerification).toHaveBeenCalledTimes(1);
      jest.restoreAllMocks();

      expect(await usableVerificationTokens(payload.adminEmail)).toBe(1);
      expect((await client.post('/api/auth/resend-verification')).status).toBe(200);
      expect((await request(app).post('/api/auth/verify-email').send({ token: original })).body.code).toBe('TOKEN_USED');
      expect((await request(app).post('/api/auth/verify-email').send({ token: tokenFromEmail(lastEmailTo(payload.adminEmail)) })).status).toBe(200);
    });
  });

  describe('outstanding reset links after a password change', () => {
    // An extra live reset link, as could exist after concurrent requests across instances.
    async function plantResetToken(email) {
      const token = `planted-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const user = await User.findOne({ email });
      await AuthToken.create({ type: 'password_reset', tokenHash: hashToken(token), user: user._id, expiresAt: new Date(Date.now() + 60 * 60 * 1000) });
      return token;
    }
    const resetWith = (token, password = 'Brand-new-pass-77') => request(app).post('/api/auth/reset-password').send({ token, password, passwordConfirm: password });

    it('a successful reset retires every other outstanding reset link', async () => {
      await registerHospital(app, 'Alpha');
      await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      await settleBackgroundWork();
      const emailed = tokenFromEmail(lastEmailTo('owner@alpha.example'));
      // Newer than the emailed link, so only the reset itself can retire it.
      const planted = await plantResetToken('owner@alpha.example');

      expect((await resetWith(emailed)).status).toBe(200);
      expect((await resetWith(planted, 'Attacker-pass-999')).status).toBe(400);
      expect((await new Client(app).login('owner@alpha.example', 'Brand-new-pass-77')).status).toBe(200);
      const user = await User.findOne({ email: 'owner@alpha.example' });
      expect(await AuthToken.countDocuments({ user: user._id, type: 'password_reset', usedAt: null })).toBe(0);
    });

    it('a signed-in password change retires outstanding reset links', async () => {
      const { client } = await registerHospital(app, 'Alpha');
      await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      await settleBackgroundWork();
      const emailed = tokenFromEmail(lastEmailTo('owner@alpha.example'));
      const planted = await plantResetToken('owner@alpha.example');

      const change = await client.post('/api/auth/change-password', { currentPassword: PASSWORD, password: 'Changed-pass-555', passwordConfirm: 'Changed-pass-555' });
      expect(change.status).toBe(200);
      expect((await resetWith(emailed, 'Attacker-pass-999')).status).toBe(400);
      expect((await resetWith(planted, 'Attacker-pass-999')).status).toBe(400);
      expect((await new Client(app).login('owner@alpha.example', 'Changed-pass-555')).status).toBe(200);
    });

    it('a failed password change leaves the reset link usable, and verification links are untouched', async () => {
      const { client, payload } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      const verifyToken = tokenFromEmail(lastEmailTo(payload.adminEmail));
      await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      await settleBackgroundWork();
      const emailed = tokenFromEmail(lastEmailTo('owner@alpha.example'));

      const wrong = await client.post('/api/auth/change-password', { currentPassword: 'Not-the-password-1', password: 'Changed-pass-555', passwordConfirm: 'Changed-pass-555' });
      expect(wrong.status).toBe(400);
      expect((await resetWith(emailed)).status).toBe(200);
      expect((await request(app).post('/api/auth/verify-email').send({ token: verifyToken })).status).toBe(200);
    });
  });

  describe('password reset delivery', () => {
    it('emails a single-use 1-hour reset link and answers identically for unknown emails', async () => {
      await registerHospital(app, 'Alpha');
      const known = await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      const unknown = await request(app).post('/api/auth/forgot-password').send({ email: 'nobody@alpha.example' });
      expect(known.status).toBe(200);
      expect(unknown.body).toEqual(known.body);

      await settleBackgroundWork(); // the email is sent after the response
      const message = lastEmailTo('owner@alpha.example');
      expect(lastEmailTo('nobody@alpha.example')).toBeNull();
      expect(message.subject).toMatch(/Reset/);
      expect(message.text).toMatch(/\/reset-password\?token=/);
      const record = await AuthToken.findOne({ type: 'password_reset' }).lean();
      expect((record.expiresAt - record.createdAt) / 36e5).toBeCloseTo(1, 1);

      const token = tokenFromEmail(message);
      const reset = await request(app).post('/api/auth/reset-password').send({ token, password: 'Brand-new-pass-77', passwordConfirm: 'Brand-new-pass-77' });
      expect(reset.status).toBe(200);
      expect((await request(app).post('/api/auth/reset-password').send({ token, password: 'Other-pass-8888', passwordConfirm: 'Other-pass-8888' })).status).toBe(400);
      expect((await request(app).post('/api/auth/reset-password').send({ token: 'forged', password: 'Other-pass-8888', passwordConfirm: 'Other-pass-8888' })).status).toBe(400);
      expect((await new Client(app).login('owner@alpha.example', 'Brand-new-pass-77')).status).toBe(200);
    });

    it('a failed reset email gives the same answer and leaves the previous reset link valid', async () => {
      await registerHospital(app, 'Alpha');
      await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      await settleBackgroundWork();
      const earlier = tokenFromEmail(lastEmailTo('owner@alpha.example'));

      jest.spyOn(mailer, 'sendPasswordReset').mockResolvedValueOnce({ delivered: false, channel: 'email' });
      const res = await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/If an account exists/);
      await settleBackgroundWork();
      expect(await AuditLog.countDocuments({ action: 'auth.password_reset_requested', 'metadata.emailDelivery': 'not_sent' })).toBe(1);

      const reset = await request(app).post('/api/auth/reset-password').send({ token: earlier, password: 'Brand-new-pass-77', passwordConfirm: 'Brand-new-pass-77' });
      expect(reset.status).toBe(200);
    });

    it('with a slow email provider, known and unknown emails get the same status, body and timing', async () => {
      await registerHospital(app, 'Alpha');
      const PROVIDER_DELAY_MS = 400;
      const realSend = mailer.sendPasswordReset;
      jest.spyOn(mailer, 'sendPasswordReset').mockImplementation(async (...args) => {
        await new Promise((r) => setTimeout(r, PROVIDER_DELAY_MS));
        return realSend(...args);
      });

      const timed = async (email) => {
        const started = process.hrtime.bigint();
        const res = await request(app).post('/api/auth/forgot-password').send({ email });
        return { ms: Number(process.hrtime.bigint() - started) / 1e6, status: res.status, body: JSON.stringify(res.body) };
      };
      const known = [];
      const unknown = [];
      for (let i = 0; i < 5; i += 1) {
        known.push(await timed('owner@alpha.example'));
        unknown.push(await timed(`nobody${i}@alpha.example`));
        await settleBackgroundWork();
      }

      const all = [...known, ...unknown];
      expect(new Set(all.map((r) => `${r.status} ${r.body}`)).size).toBe(1);
      const median = (xs) => xs.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(xs.length / 2)];
      // Neither waits for the provider, and they are indistinguishable.
      expect(Math.max(...all.map((r) => r.ms))).toBeLessThan(PROVIDER_DELAY_MS / 2);
      expect(Math.abs(median(known) - median(unknown))).toBeLessThan(50);
      // The known account still received its reset emails.
      expect(mailer.sendPasswordReset).toHaveBeenCalledTimes(5);
      expect(mailer.getTestOutbox().filter((m) => m.to === 'owner@alpha.example' && /Reset/.test(m.subject))).toHaveLength(5);
    });
  });

  describe('sign-in is unchanged', () => {
    it('unverified users can still sign in, see their status, and sign out', async () => {
      await registerHospital(app, 'Alpha', undefined, { verify: false });
      const client = new Client(app);
      const login = await client.login('owner@alpha.example');
      expect(login.status).toBe(200);
      expect(login.body.user.emailVerified).toBe(false);
      expect(login.body.organization.slug).toBe('alpha');
      expect((await client.post('/api/auth/logout')).status).toBe(200);
      expect((await client.get('/api/auth/me')).status).toBe(401);
    });

    it('wrong passwords are still rejected generically', async () => {
      await registerHospital(app, 'Alpha');
      const res = await new Client(app).login('owner@alpha.example', 'Wrong-password-11');
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('Invalid email or password');
    });

    it('membership data is untouched by verification', async () => {
      await registerHospital(app, 'Alpha');
      expect(await Membership.countDocuments({ role: 'owner', status: 'active' })).toBe(1);
    });
  });
});

describe('email delivery and startup configuration', () => {
  it('reports missing production email settings and invalid registration modes', () => {
    expect(checkAuthConfiguration({ NODE_ENV: 'development' })).toEqual([]);
    expect(checkAuthConfiguration({ NODE_ENV: 'development', REGISTRATION_MODE: 'everyone' })).toHaveLength(1);

    const prod = checkAuthConfiguration({ NODE_ENV: 'production' }).join('\n');
    expect(prod).toMatch(/RESEND_API_KEY/);
    expect(prod).toMatch(/EMAIL_FROM/);
    expect(prod).toMatch(/APP_URL/);
    expect(checkAuthConfiguration({ NODE_ENV: 'production', RESEND_API_KEY: 'k', EMAIL_FROM: 'SPIN <no-reply@spin.example>', APP_URL: 'http://spin.example' }).join()).toMatch(/https/);
    expect(checkAuthConfiguration({ NODE_ENV: 'production', RESEND_API_KEY: 'k', EMAIL_FROM: 'SPIN <no-reply@spin.example>', APP_URL: 'https://spin.example' })).toEqual([]);
  });

  it.each([
    [{ NODE_ENV: 'development', REGISTRATION_MODE: 'everyone' }, /REGISTRATION_MODE/],
    [{ NODE_ENV: 'production', RESEND_API_KEY: '', EMAIL_FROM: '', APP_URL: '' }, /RESEND_API_KEY/],
  ])('the server refuses to start with an invalid configuration (%o)', (env, pattern) => {
    const childEnv = { ...process.env, PORT: '0', MONGO_URI: 'mongodb://127.0.0.1:1/never_used', ...env };
    const result = spawnSync(process.execPath, ['index.js'], { cwd: path.join(__dirname, '..'), env: childEnv, encoding: 'utf8', timeout: 60000 });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).toBe(1);
    expect(output).toMatch(/Invalid configuration/);
    expect(output).toMatch(pattern);
    expect(output).not.toMatch(/Connecting to MongoDB/);
  });

  it('gives up on a hung email provider after the timeout and reports the message as not delivered', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { NODE_ENV: 'production', RESEND_API_KEY: 'test-key', EMAIL_FROM: 'SPIN <no-reply@spin.example>', EMAIL_TIMEOUT_MS: '50' });
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
    }));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const started = Date.now();
      const result = await mailer.sendEmailVerification({ to: 'someone@spin.example', token: 'secret-token-value' });
      expect(result).toEqual({ delivered: false, channel: 'email' });
      expect(Date.now() - started).toBeLessThan(5000);
      // The failure is logged without the recipient or the link.
      const logged = errorSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).toMatch(/Failed to send/);
      expect(logged).not.toMatch(/someone@spin\.example|secret-token-value/);
    } finally {
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
      process.env = saved;
    }
  });
});
