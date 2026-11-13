const mongoose = require('mongoose');
const request = require('supertest');

const Organization = require('../models/Organization');
const User = require('../models/User');
const Membership = require('../models/Membership');
const AuthToken = require('../models/AuthToken');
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

describe('authentication and onboarding', () => {
  let server;
  let app;

  beforeAll(async () => {
    // Replica set so registration exercises the real transaction path.
    server = await startDatabase({ replSet: true });
    app = buildApp();
  });

  afterEach(resetDatabase);

  afterAll(async () => {
    await stopDatabase(server);
  });

  describe('registration', () => {
    it('registers a hospital, its owner and membership, and signs the owner in', async () => {
      const client = new Client(app);
      const res = await client.register(hospitalPayload('Alpha'));

      expect(res.status).toBe(201);
      expect(res.body.organization).toMatchObject({ name: 'Alpha General Hospital', shortName: 'Alpha', slug: 'alpha' });
      expect(res.body.role).toBe('owner');
      expect(res.body.user.email).toBe('owner@alpha.example');
      expect(res.body.permissions).toContain('members:manage');
      expect(res.body.csrfToken).toBeTruthy();

      const cookie = res.headers['set-cookie'].join(';');
      expect(cookie).toMatch(/spin_session=/);
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);

      const user = await User.findOne({ email: 'owner@alpha.example' }).select('+passwordHash').lean();
      expect(user.passwordHash).not.toContain(PASSWORD);
      expect(user.passwordHash).toMatch(/^\$2[aby]\$/);
      expect(await Membership.countDocuments({ user: user._id, role: 'owner' })).toBe(1);

      const me = await client.me();
      expect(me.status).toBe(200);
      expect(me.body.organization.slug).toBe('alpha');

      // A verification email was queued with a single-use token.
      expect(tokenFromEmail(lastEmailTo('owner@alpha.example'))).toBeTruthy();
    });

    it('validates required fields on the backend', async () => {
      const res = await request(app).post('/api/auth/register').send({ name: 'X', password: 'short' });
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toMatchObject({
        name: expect.any(String),
        shortName: expect.any(String),
        country: expect.any(String),
        adminEmail: expect.any(String),
        password: expect.any(String),
      });
      expect(await Organization.countDocuments()).toBe(0);
      expect(await User.countDocuments()).toBe(0);
    });

    it('rejects mismatched password confirmation', async () => {
      const res = await request(app).post('/api/auth/register').send(hospitalPayload('Alpha', { passwordConfirm: 'Different-pass-99' }));
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors.passwordConfirm).toBeTruthy();
    });

    it('rejects a duplicate hospital and a duplicate admin email without leaving partial records', async () => {
      await registerHospital(app, 'Alpha');

      const sameHospital = await request(app).post('/api/auth/register')
        .send(hospitalPayload('Alpha', { adminEmail: 'someone-else@alpha.example', shortName: 'Alpha Two' }));
      expect(sameHospital.status).toBe(409);

      const sameEmail = await request(app).post('/api/auth/register')
        .send(hospitalPayload('Beta', { adminEmail: 'owner@alpha.example' }));
      expect(sameEmail.status).toBe(409);

      expect(await Organization.countDocuments()).toBe(1);
      expect(await User.countDocuments()).toBe(1);
      expect(await Membership.countDocuments()).toBe(1);
    });

    it('lets only one of several concurrent identical registrations succeed', async () => {
      const payload = hospitalPayload('Gamma');
      const results = await Promise.all([1, 2, 3, 4].map(() => request(app).post('/api/auth/register').send(payload)));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      statuses.filter((s) => s !== 201).forEach((s) => expect(s).toBe(409));

      expect(await Organization.countDocuments()).toBe(1);
      expect(await User.countDocuments()).toBe(1);
      expect(await Membership.countDocuments()).toBe(1);
    });

    it('gives each new hospital an empty workspace (no access to existing data)', async () => {
      const { client } = await registerHospital(app, 'Alpha');
      const interns = await client.get('/api/interns');
      const units = await client.get('/api/units');
      expect(interns.status).toBe(200);
      expect(interns.body).toEqual([]);
      expect(units.status).toBe(200);
      expect(Array.isArray(units.body) ? units.body : units.body.units || []).toEqual([]);
    });
  });

  describe('login, session and logout', () => {
    it('logs in the registered administrator and restores the session on refresh', async () => {
      await registerHospital(app, 'Alpha');

      const client = new Client(app);
      const login = await client.login('OWNER@alpha.example ');
      expect(login.status).toBe(200);
      expect(login.body.organization.slug).toBe('alpha');
      expect(login.body.role).toBe('owner');

      // "Page refresh": a new request with only the cookie restores the session.
      const refreshed = await client.me();
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.user.email).toBe('owner@alpha.example');
      expect((await User.findOne({ email: 'owner@alpha.example' })).lastLoginAt).toBeTruthy();
    });

    it('rejects invalid credentials with the same generic error for unknown emails', async () => {
      await registerHospital(app, 'Alpha');

      const wrongPassword = await request(app).post('/api/auth/login').send({ email: 'owner@alpha.example', password: 'Wrong-password-1' });
      const unknownEmail = await request(app).post('/api/auth/login').send({ email: 'nobody@alpha.example', password: 'Wrong-password-1' });

      expect(wrongPassword.status).toBe(401);
      expect(unknownEmail.status).toBe(401);
      expect(wrongPassword.body).toEqual(unknownEmail.body);
      expect(wrongPassword.headers['set-cookie']).toBeUndefined();
    });

    it('rejects protected API calls without a session', async () => {
      const res = await request(app).get('/api/interns');
      expect(res.status).toBe(401);
      const me = await request(app).get('/api/auth/me');
      expect(me.status).toBe(401);
    });

    it('logout invalidates the session server-side, even if the cookie is replayed', async () => {
      const { client } = await registerHospital(app, 'Alpha');

      const stolenCookie = (await request(app).post('/api/auth/login')
        .send({ email: 'owner@alpha.example', password: PASSWORD })).headers['set-cookie'];

      const logout = await client.post('/api/auth/logout');
      expect(logout.status).toBe(200);
      expect((await client.get('/api/auth/me')).status).toBe(401);
      expect((await client.get('/api/interns')).status).toBe(401);

      // A separate session is unaffected by another session's logout...
      expect((await request(app).get('/api/auth/me').set('Cookie', stolenCookie)).status).toBe(200);
      // ...but once it logs out too, replaying its cookie fails.
      const csrf = (await request(app).get('/api/auth/me').set('Cookie', stolenCookie)).body.csrfToken;
      await request(app).post('/api/auth/logout').set('Cookie', stolenCookie).set('X-CSRF-Token', csrf);
      expect((await request(app).get('/api/auth/me').set('Cookie', stolenCookie)).status).toBe(401);
    });

    it('rejects state-changing requests without the CSRF token', async () => {
      const { client } = await registerHospital(app, 'Alpha');
      const unit = await client.agent.post('/api/units').send({ name: 'Cardiology', durationDays: 20 });
      expect(unit.status).toBe(403);
      expect(unit.body.error).toMatch(/CSRF/);

      const withToken = await client.post('/api/units', { name: 'Cardiology', durationDays: 20 });
      expect(withToken.status).toBe(201);
    });

    it('rate-limits repeated failed logins', async () => {
      await registerHospital(app, 'Alpha');
      const attempts = [];
      for (let i = 0; i < 12; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        attempts.push((await request(app).post('/api/auth/login').send({ email: 'owner@alpha.example', password: 'Wrong-password-1' })).status);
      }
      expect(attempts.slice(0, 10).every((s) => s === 401)).toBe(true);
      expect(attempts.slice(10)).toEqual([429, 429]);
    });
  });

  describe('password reset', () => {
    it('resets the password with a single-use token and revokes existing sessions', async () => {
      const { client } = await registerHospital(app, 'Alpha');

      const forgot = await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      const unknown = await request(app).post('/api/auth/forgot-password').send({ email: 'nobody@alpha.example' });
      expect(forgot.status).toBe(200);
      expect(unknown.body).toEqual(forgot.body);

      await settleBackgroundWork(); // the reset email is sent after the response
      const token = tokenFromEmail(lastEmailTo('owner@alpha.example'));
      expect(token).toBeTruthy();
      // Only the hash is stored.
      expect(await AuthToken.countDocuments({ tokenHash: token })).toBe(0);

      const newPassword = 'Brand-new-pass-77';
      const reset = await request(app).post('/api/auth/reset-password').send({ token, password: newPassword, passwordConfirm: newPassword });
      expect(reset.status).toBe(200);

      // Existing sessions were revoked.
      expect((await client.get('/api/auth/me')).status).toBe(401);

      // Token cannot be reused.
      const reuse = await request(app).post('/api/auth/reset-password').send({ token, password: 'Another-pass-88', passwordConfirm: 'Another-pass-88' });
      expect(reuse.status).toBe(400);

      expect((await new Client(app).login('owner@alpha.example', PASSWORD)).status).toBe(401);
      expect((await new Client(app).login('owner@alpha.example', newPassword)).status).toBe(200);
    });

    it('rejects expired reset tokens', async () => {
      await registerHospital(app, 'Alpha');
      await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      await settleBackgroundWork();
      const token = tokenFromEmail(lastEmailTo('owner@alpha.example'));

      await AuthToken.updateMany({ type: 'password_reset' }, { expiresAt: new Date(Date.now() - 1000) });

      const res = await request(app).post('/api/auth/reset-password').send({ token, password: 'Brand-new-pass-77', passwordConfirm: 'Brand-new-pass-77' });
      expect(res.status).toBe(400);
      expect((await new Client(app).login('owner@alpha.example', PASSWORD)).status).toBe(200);
    });

    it('invalidates an older reset token when a newer one is issued', async () => {
      await registerHospital(app, 'Alpha');
      await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      await settleBackgroundWork();
      const first = tokenFromEmail(lastEmailTo('owner@alpha.example'));
      await request(app).post('/api/auth/forgot-password').send({ email: 'owner@alpha.example' });
      await settleBackgroundWork();

      const res = await request(app).post('/api/auth/reset-password').send({ token: first, password: 'Brand-new-pass-77', passwordConfirm: 'Brand-new-pass-77' });
      expect(res.status).toBe(400);
    });
  });

  describe('email verification', () => {
    it('verifies the email once with the emailed token', async () => {
      await registerHospital(app, 'Alpha', undefined, { verify: false });
      const token = tokenFromEmail(lastEmailTo('owner@alpha.example'));

      expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(200);
      expect((await User.findOne({ email: 'owner@alpha.example' })).emailVerified).toBe(true);
      expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(400);
    });
  });

  describe('deactivation', () => {
    it('cuts off a deactivated user immediately, including existing sessions', async () => {
      const { client } = await registerHospital(app, 'Alpha');
      expect((await client.get('/api/interns')).status).toBe(200);

      await User.updateOne({ email: 'owner@alpha.example' }, { isActive: false });

      expect((await client.get('/api/interns')).status).toBe(401);
      expect((await client.get('/api/auth/me')).status).toBe(401);
      expect((await new Client(app).login('owner@alpha.example')).status).toBe(401);
    });

    it('lets an owner deactivate a staff membership, which revokes that member\'s access', async () => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      const invite = await owner.post('/api/organizations/current/invitations', { email: 'staff@alpha.example', role: 'admin' });
      expect(invite.status).toBe(201);

      const token = tokenFromEmail(lastEmailTo('staff@alpha.example'));
      const staff = new Client(app);
      const accept = staff.remember(await staff.agent.post('/api/invitations/accept')
        .send({ token, fullName: 'Staff Member', password: 'Staff-pass-123', passwordConfirm: 'Staff-pass-123' }));
      expect(accept.status).toBe(200);
      expect((await staff.get('/api/interns')).status).toBe(200);

      const members = await owner.get('/api/organizations/current/members');
      const staffMembership = members.body.members.find((m) => m.email === 'staff@alpha.example');
      const deactivate = await owner.patch(`/api/organizations/current/members/${staffMembership.membershipId}`, { status: 'deactivated' });
      expect(deactivate.status).toBe(200);

      expect([401, 403]).toContain((await staff.get('/api/interns')).status);
      const relogin = await new Client(app).login('staff@alpha.example', 'Staff-pass-123');
      // Credentials are valid but the account has no active workspace.
      expect(relogin.body.organization).toBeNull();
      const relogged = new Client(app);
      await relogged.login('staff@alpha.example', 'Staff-pass-123');
      expect((await relogged.get('/api/interns')).status).toBe(403);
    });
  });

  describe('invitations and roles', () => {
    it('invites staff with a single-use, expiring token and assigns the invited role', async () => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      const invite = await owner.post('/api/organizations/current/invitations', { email: 'viewer@alpha.example', role: 'viewer' });
      expect(invite.status).toBe(201);
      const token = tokenFromEmail(lastEmailTo('viewer@alpha.example'));
      // The link goes only to the invitee's inbox, never back to the inviter.
      expect(invite.body.inviteLink).toBeUndefined();
      expect(JSON.stringify(invite.body)).not.toContain(token);

      const lookup = await request(app).post('/api/invitations/lookup').send({ token });
      expect(lookup.status).toBe(200);
      expect(lookup.body).toMatchObject({ email: 'viewer@alpha.example', role: 'viewer', accountExists: false });

      const viewer = new Client(app);
      const accepted = viewer.remember(await viewer.agent.post('/api/invitations/accept')
        .send({ token, fullName: 'View Only', password: 'Viewer-pass-123', passwordConfirm: 'Viewer-pass-123' }));
      expect(accepted.status).toBe(200);
      expect(accepted.body.role).toBe('viewer');
      expect(accepted.body.organization.slug).toBe('alpha');

      // Viewer can read but not write.
      expect((await viewer.get('/api/interns')).status).toBe(200);
      expect((await viewer.post('/api/units', { name: 'Cardiology', durationDays: 20 })).status).toBe(403);
      expect((await viewer.get('/api/organizations/current/members')).status).toBe(403);

      // Single use.
      const again = await request(app).post('/api/invitations/accept')
        .send({ token, fullName: 'Someone', password: 'Viewer-pass-123', passwordConfirm: 'Viewer-pass-123' });
      expect(again.status).toBe(400);
    });

    it('rejects expired invitations', async () => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      await owner.post('/api/organizations/current/invitations', { email: 'late@alpha.example', role: 'viewer' });
      const token = tokenFromEmail(lastEmailTo('late@alpha.example'));
      await mongoose.model('Invitation').updateMany({}, { expiresAt: new Date(Date.now() - 1000) });

      const res = await request(app).post('/api/invitations/accept')
        .send({ token, fullName: 'Late', password: 'Viewer-pass-123', passwordConfirm: 'Viewer-pass-123' });
      expect(res.status).toBe(400);
      expect(await User.countDocuments({ email: 'late@alpha.example' })).toBe(0);
    });

    it('requires an existing account to sign in before accepting, then adds a second membership', async () => {
      await registerHospital(app, 'Beta');
      const { client: alphaOwner } = await registerHospital(app, 'Alpha');

      await alphaOwner.post('/api/organizations/current/invitations', { email: 'owner@beta.example', role: 'rotation_manager' });
      const token = tokenFromEmail(lastEmailTo('owner@beta.example'));

      const anonymous = await request(app).post('/api/invitations/accept').send({ token, fullName: 'Hijack', password: 'Hijack-pass-123', passwordConfirm: 'Hijack-pass-123' });
      expect(anonymous.status).toBe(409);
      expect(anonymous.body.code).toBe('SIGN_IN_REQUIRED');

      const betaOwner = new Client(app);
      await betaOwner.login('owner@beta.example');
      const accepted = betaOwner.remember(await betaOwner.post('/api/invitations/accept', { token }));
      expect(accepted.status).toBe(200);
      expect(accepted.body.organization.slug).toBe('alpha');
      expect(accepted.body.role).toBe('rotation_manager');
      expect(accepted.body.memberships.map((m) => m.role).sort()).toEqual(['owner', 'rotation_manager']);

      // Password of the existing account was not changed by the attempted hijack.
      expect((await new Client(app).login('owner@beta.example')).status).toBe(200);
    });

    it('prevents admins from granting roles at or above their own and from changing themselves', async () => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      await owner.post('/api/organizations/current/invitations', { email: 'admin@alpha.example', role: 'admin' });
      const admin = new Client(app);
      admin.remember(await admin.agent.post('/api/invitations/accept').send({
        token: tokenFromEmail(lastEmailTo('admin@alpha.example')),
        fullName: 'Admin',
        password: 'Admin-pass-123',
        passwordConfirm: 'Admin-pass-123',
      }));

      expect((await admin.post('/api/organizations/current/invitations', { email: 'x@alpha.example', role: 'owner' })).status).toBe(403);
      expect((await admin.post('/api/organizations/current/invitations', { email: 'x@alpha.example', role: 'admin' })).status).toBe(403);
      expect((await admin.post('/api/organizations/current/invitations', { email: 'x@alpha.example', role: 'rotation_manager' })).status).toBe(201);

      const members = (await owner.get('/api/organizations/current/members')).body.members;
      const self = members.find((m) => m.email === 'admin@alpha.example');
      const ownerMember = members.find((m) => m.email === 'owner@alpha.example');
      expect((await admin.patch(`/api/organizations/current/members/${self.membershipId}`, { role: 'owner' })).status).toBe(403);
      expect((await admin.patch(`/api/organizations/current/members/${ownerMember.membershipId}`, { status: 'deactivated' })).status).toBe(403);
      // Admin cannot edit organization settings (owner only).
      expect((await admin.patch('/api/organizations/current', { name: 'Renamed' })).status).toBe(403);
    });

    it('lets an owner demote another owner but never change their own role', async () => {
      const { client: owner } = await registerHospital(app, 'Alpha');
      await owner.post('/api/organizations/current/invitations', { email: 'owner2@alpha.example', role: 'owner' });
      const second = new Client(app);
      second.remember(await second.agent.post('/api/invitations/accept').send({
        token: tokenFromEmail(lastEmailTo('owner2@alpha.example')),
        fullName: 'Second Owner',
        password: 'Owner2-pass-123',
        passwordConfirm: 'Owner2-pass-123',
      }));
      const members = (await owner.get('/api/organizations/current/members')).body.members;
      const second2 = members.find((m) => m.email === 'owner2@alpha.example');
      expect((await owner.patch(`/api/organizations/current/members/${second2.membershipId}`, { role: 'admin' })).status).toBe(200);

      const first = members.find((m) => m.email === 'owner@alpha.example');
      const res = await owner.patch(`/api/organizations/current/members/${first.membershipId}`, { role: 'admin' });
      expect(res.status).toBe(403);
    });
  });

  describe('organization branding', () => {
    it('lets the owner update hospital details and logo, and serves the logo', async () => {
      const { client } = await registerHospital(app, 'Alpha');
      const patch = await client.patch('/api/organizations/current', {
        name: 'Alpha Teaching Hospital',
        settings: { dashboardTitle: 'Physio Rotations' },
        slug: 'hijacked',
        status: 'suspended',
      });
      expect(patch.status).toBe(200);
      expect(patch.body.organization).toMatchObject({ name: 'Alpha Teaching Hospital', slug: 'alpha', status: 'active' });
      expect(patch.body.organization.settings.dashboardTitle).toBe('Physio Rotations');

      const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4d60000000049454e44ae426082', 'hex');
      const upload = await client.agent.put('/api/organizations/current/logo')
        .set('X-CSRF-Token', client.csrf)
        .attach('logo', png, { filename: 'logo.png', contentType: 'image/png' });
      expect(upload.status).toBe(200);
      expect(upload.body.organization.logoUrl).toMatch(/\/api\/public\/organizations\/.+\/logo/);

      const logo = await request(app).get(upload.body.organization.logoUrl);
      expect(logo.status).toBe(200);
      expect(logo.headers['content-type']).toBe('image/png');

      const svg = await client.agent.put('/api/organizations/current/logo')
        .set('X-CSRF-Token', client.csrf)
        .attach('logo', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), { filename: 'x.png', contentType: 'image/png' });
      expect(svg.status).toBe(400);
    });
  });
});
