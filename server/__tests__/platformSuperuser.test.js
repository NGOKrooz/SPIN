const { EventEmitter } = require('events');
const request = require('supertest');

const User = require('../models/User');
const Organization = require('../models/Organization');
const AuditLog = require('../models/AuditLog');
const PlatformInvitation = require('../models/PlatformInvitation');
const Session = require('../models/Session');
const Membership = require('../models/Membership');
const mailer = require('../auth/mailer');
const { recordRequest } = require('../auth/audit');
const {
  PASSWORD,
  startDatabase,
  stopDatabase,
  resetDatabase,
  buildApp,
  Client,
  hospitalPayload,
  registerHospital,
  lastEmailTo,
  settleBackgroundWork,
} = require('../test-support/authHelpers');

// Stage 2: Platform Superusers open any hospital workspace with owner-equivalent
// rights, every write is attributed, hospitals can be suspended, and new
// superusers join only by invitation from an existing one.
const today = () => new Date().toISOString().slice(0, 10);
const MANUAL = { ACCOUNT_VERIFICATION_MODE: 'manual_approval', SPIN_ENVIRONMENT: 'staging' };
const NEW_PASSWORD = 'Brand-new-pass-77';

function platformTokenFrom(message) {
  const match = message && message.text.match(/accept-platform-invite\?token=([A-Za-z0-9_\-%]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

jest.setTimeout(30000);

describe('Platform Superusers', () => {
  let server;
  let app;

  beforeAll(async () => {
    server = await startDatabase({ replSet: true });
    app = buildApp();
  });

  afterAll(async () => {
    await stopDatabase(server);
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  afterEach(() => {
    delete process.env.ACCOUNT_VERIFICATION_MODE;
    delete process.env.SPIN_ENVIRONMENT;
  });

  // A superuser who also owns a hospital of their own ("Admin"), like the founder.
  async function superuser(label = 'Admin') {
    const { payload } = await registerHospital(app, label);
    await User.updateOne({ email: payload.adminEmail }, { platformRole: 'platform_admin', approvalStatus: 'approved' });
    const client = new Client(app);
    const login = await client.login(payload.adminEmail);
    return { client, login, email: payload.adminEmail, user: await User.findOne({ email: payload.adminEmail }) };
  }

  async function hospitalWithIntern(label) {
    const reg = await registerHospital(app, label);
    const client = new Client(app);
    await client.login(reg.payload.adminEmail);
    expect((await client.post('/api/units', { name: `${label} Neuro`, durationDays: 20 })).status).toBe(201);
    const intern = await client.post('/api/interns', { name: `${label} Secret Intern`, gender: 'Female', batch: 'A', startDate: today() });
    expect(intern.status).toBe(201);
    const org = await Organization.findOne({ shortName: label });
    return { client, org, orgId: String(org._id), internId: String(intern.body.id || intern.body._id), email: reg.payload.adminEmail };
  }

  describe('sign-in payload', () => {
    it('marks superusers, who keep their own hospital as the active workspace', async () => {
      const { login } = await superuser();
      expect(login.status).toBe(200);
      expect(login.body).toMatchObject({ isPlatformSuperuser: true, accessMode: 'membership', role: 'owner' });
      expect(login.body.user.isPlatformAdmin).toBe(true);
    });

    it('ordinary hospital users are not superusers and are unchanged', async () => {
      const { email } = await hospitalWithIntern('Alpha');
      const login = await new Client(app).login(email);
      expect(login.body).toMatchObject({ isPlatformSuperuser: false, accessMode: 'membership', role: 'owner' });
      expect(login.body.user.isPlatformAdmin).toBe(false);
    });
  });

  describe('opening another hospital', () => {
    it('gives owner-equivalent access to that hospital only, and records every write', async () => {
      const { client: admin, user } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');

      const opened = await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`);
      expect(opened.status).toBe(200);
      expect(opened.body).toMatchObject({ accessMode: 'platform', role: 'owner' });
      expect(opened.body.organization.id).toBe(alpha.orgId);
      expect(opened.body.permissions).toEqual(expect.arrayContaining(['organization:manage', 'members:manage', 'interns:write', 'settings:write']));
      const openEntry = await AuditLog.findOne({ action: 'platform.workspace_opened' }).lean();
      expect(String(openEntry.actor)).toBe(String(user._id));
      expect(String(openEntry.organization)).toBe(alpha.orgId);
      expect(openEntry.metadata.accessMode).toBe('platform');

      // The normal hospital routes now serve Alpha, and only Alpha.
      const interns = await admin.get('/api/interns');
      expect(JSON.stringify(interns.body)).toContain('Alpha Secret Intern');
      expect(JSON.stringify(interns.body)).not.toContain('Bravo Secret Intern');
      expect((await admin.get(`/api/interns/${bravo.internId}`)).status).toBe(404);
      expect((await admin.get('/api/organizations/current')).body).toMatchObject({ role: 'owner', accessMode: 'platform' });

      // Manage interns, staff and the hospital profile.
      expect((await admin.post('/api/interns', { name: 'Added By Superuser', gender: 'Male', batch: 'B', startDate: today() })).status).toBe(201);
      expect((await admin.post('/api/organizations/current/invitations', { email: 'new.staff@alpha.example', role: 'viewer' })).status).toBe(201);
      expect((await admin.patch('/api/organizations/current', { department: 'Medicine' })).status).toBe(200);
      expect((await admin.get('/api/organizations/current/members')).status).toBe(200);
      await settleBackgroundWork();

      // Alpha's own owner sees the new intern; Bravo is untouched.
      expect(JSON.stringify((await alpha.client.get('/api/interns')).body)).toContain('Added By Superuser');
      expect(JSON.stringify((await bravo.client.get('/api/interns')).body)).not.toContain('Added By Superuser');

      // Every write is attributed to the individual superuser, with hospital,
      // method, route, status and access mode: exactly one record per change.
      const writes = (await AuditLog.find({ actor: user._id, organization: alpha.org._id, request: { $ne: null } }).lean())
        .filter((w) => !w.request.route.startsWith('/api/platform/'));
      expect(writes.map((w) => `${w.request.method} ${w.request.route} ${w.request.status}`).sort()).toEqual([
        'PATCH /api/organizations/current 200',
        'POST /api/interns 201',
        'POST /api/organizations/current/invitations 201',
      ]);
      for (const w of writes) expect(w.metadata).toMatchObject({ accessMode: 'platform' });
      // Specific events are merged into the request's record, not duplicated.
      expect(writes.map((w) => w.action).sort()).toEqual(['organization.invitation_created', 'organization.updated', 'workspace.write']);
      expect(await AuditLog.countDocuments({ action: 'organization.invitation_created' })).toBe(1);
      expect(JSON.stringify(writes)).not.toContain('Added By Superuser');
    });

    it('the hospital owner can see superuser actions; another hospital cannot', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`);
      await admin.post('/api/units', { name: 'Superuser Unit', durationDays: 10 });
      await settleBackgroundWork();

      const log = await alpha.client.get('/api/organizations/current/audit-log?platformOnly=true');
      expect(log.status).toBe(200);
      const actions = log.body.map((e) => e.action);
      expect(actions).toEqual(expect.arrayContaining(['platform.workspace_opened', 'workspace.write']));
      expect(log.body.every((e) => e.viaPlatform)).toBe(true);
      const write = log.body.find((e) => e.action === 'workspace.write');
      expect(write).toMatchObject({ method: 'POST', route: '/api/units', status: 201, actor: { email: 'owner@admin.example' } });

      const bravoLog = await bravo.client.get('/api/organizations/current/audit-log');
      expect(JSON.stringify(bravoLog.body)).not.toContain('owner@admin.example');
    });

    it('a superuser can return to their own hospital without signing out', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`);
      const own = await Organization.findOne({ shortName: 'Admin' });
      const back = await admin.post('/api/auth/switch-organization', { organizationId: String(own._id) });
      expect(back.status).toBe(200);
      expect(back.body).toMatchObject({ accessMode: 'membership', role: 'owner' });
      expect(back.body.organization.id).toBe(String(own._id));
    });

    it('loses platform access as soon as the platform role is removed', async () => {
      const { client: admin, user } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`);
      expect((await admin.get('/api/interns')).status).toBe(200);
      await User.updateOne({ _id: user._id }, { platformRole: null });
      expect((await admin.get('/api/interns')).status).toBe(403);
      expect((await admin.me()).body).toMatchObject({ organization: null, isPlatformSuperuser: false });
    });
  });

  describe('ordinary hospital users', () => {
    it('cannot open, switch to or read another hospital, or use the platform API', async () => {
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');
      const { client } = alpha;

      const open = await client.post(`/api/platform/hospitals/${bravo.orgId}/open`);
      expect(open.status).toBe(403);
      expect(open.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
      expect((await client.post('/api/auth/switch-organization', { organizationId: bravo.orgId })).status).toBe(403);
      expect((await client.get(`/api/interns/${bravo.internId}`)).status).toBe(404);
      for (const path of ['/api/platform/overview', '/api/platform/hospitals', `/api/platform/hospitals/${bravo.orgId}`, '/api/platform/users', '/api/platform/superusers', '/api/platform/invitations', '/api/platform/audit', '/api/platform/settings']) {
        expect((await client.get(path)).status).toBe(403);
      }
      expect((await client.post(`/api/platform/hospitals/${bravo.orgId}/suspend`)).status).toBe(403);
      expect((await client.post('/api/platform/invitations', { email: 'x@y.example', currentPassword: PASSWORD })).status).toBe(403);
      expect((await Organization.findById(bravo.orgId)).status).toBe('active');
      expect(await PlatformInvitation.countDocuments({})).toBe(0);
      // Their own session still shows only their own hospital.
      expect((await client.me()).body).toMatchObject({ isPlatformSuperuser: false, accessMode: 'membership' });
    });

    it('a client-supplied organization id in a hospital request never widens access', async () => {
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');
      const res = await alpha.client.get(`/api/interns?organizationId=${bravo.orgId}`);
      expect(JSON.stringify(res.body)).not.toContain('Bravo Secret Intern');
    });
  });

  describe('hospital suspension', () => {
    it('closes the workspace to its staff and to superusers, and can be reversed; both audited', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');

      const suspended = await admin.post(`/api/platform/hospitals/${alpha.orgId}/suspend`, { reason: 'Unpaid subscription' });
      expect(suspended.status).toBe(200);
      expect(suspended.body.hospital).toMatchObject({ status: 'suspended', suspensionReason: 'Unpaid subscription', suspendedBy: { email: 'owner@admin.example' } });
      expect((await admin.post(`/api/platform/hospitals/${alpha.orgId}/suspend`)).status).toBe(409);

      const blocked = await alpha.client.get('/api/interns');
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe('ORGANIZATION_SUSPENDED');
      expect((await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`)).body.code).toBe('ORGANIZATION_SUSPENDED');

      expect((await admin.post(`/api/platform/hospitals/${alpha.orgId}/reactivate`)).status).toBe(200);
      expect((await alpha.client.get('/api/interns')).status).toBe(200);

      const entries = await AuditLog.find({ action: /^platform\.hospital_/ }).sort({ createdAt: 1 }).lean();
      expect(entries.map((e) => e.action)).toEqual(['platform.hospital_suspended', 'platform.hospital_reactivated']);
      entries.forEach((e) => expect(String(e.organization)).toBe(alpha.orgId));
      // The owner sees both in their own audit log.
      const log = await alpha.client.get('/api/organizations/current/audit-log?platformOnly=true');
      expect(log.body.map((e) => e.action)).toEqual(expect.arrayContaining(['platform.hospital_suspended', 'platform.hospital_reactivated']));
    });
  });

  describe('platform console API', () => {
    it('overview, hospital list and details give counts and identities, never hospital records', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      await hospitalWithIntern('Bravo');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/suspend`);

      const overview = await admin.get('/api/platform/overview');
      expect(overview.status).toBe(200);
      expect(overview.body.counts).toMatchObject({ hospitals: 3, activeHospitals: 2, suspendedHospitals: 1, users: 3, superusers: 1 });
      expect(overview.body.viewer.email).toBe('owner@admin.example');
      expect(overview.body.recentActivity[0].action).toBe('platform.hospital_suspended');

      const list = await admin.get('/api/platform/hospitals?search=bravo');
      expect(list.body.hospitals).toHaveLength(1);
      expect(list.body.hospitals[0]).toMatchObject({ shortName: 'Bravo', status: 'active', memberCount: 1, owners: [{ email: 'owner@bravo.example' }] });

      const detail = await admin.get(`/api/platform/hospitals/${alpha.orgId}`);
      expect(detail.body.hospital).toMatchObject({ status: 'suspended', records: { interns: 1, units: 1 } });
      expect(detail.body.hospital.members).toHaveLength(1);
      expect(JSON.stringify(detail.body)).not.toMatch(/Secret Intern|Alpha Neuro/);
      expect((await admin.get('/api/platform/hospitals/0123456789abcdef01234567')).status).toBe(404);
      expect((await admin.get('/api/platform/hospitals/not-an-id')).status).toBe(404);
    });

    it('user management: search, deactivate and reactivate ordinary accounts, never superusers or yourself', async () => {
      const { client: admin, user } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const alphaUser = await User.findOne({ email: alpha.email });

      const found = await admin.get('/api/platform/users?search=alpha');
      expect(found.body.users.map((u) => u.email)).toEqual(['owner@alpha.example']);

      expect((await admin.post(`/api/platform/users/${user._id}/deactivate`)).status).toBe(400);
      const second = await superuser('Second');
      expect((await admin.post(`/api/platform/users/${second.user._id}/deactivate`)).body.code).toBe('TARGET_IS_PLATFORM_ADMIN');

      expect((await admin.post(`/api/platform/users/${alphaUser._id}/deactivate`)).status).toBe(200);
      expect((await alpha.client.get('/api/interns')).status).toBe(401);
      expect((await new Client(app).login(alpha.email)).status).toBe(401);
      expect((await admin.post(`/api/platform/users/${alphaUser._id}/reactivate`)).status).toBe(200);
      expect((await new Client(app).login(alpha.email)).status).toBe(200);
      expect(await AuditLog.countDocuments({ action: /^platform\.user_/, target: String(alphaUser._id) })).toBe(2);
    });

    it('audit log can be filtered to platform activity and to one hospital', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`);
      await admin.post('/api/units', { name: 'Audit Unit', durationDays: 10 });
      await settleBackgroundWork();

      const platformOnly = await admin.get('/api/platform/audit?platformOnly=true');
      expect(platformOnly.body.entries.map((e) => e.action)).toEqual(expect.arrayContaining(['platform.workspace_opened', 'workspace.write']));
      const forAlpha = await admin.get(`/api/platform/audit?hospital=${alpha.orgId}&action=workspace.`);
      expect(forAlpha.body.entries.length).toBeGreaterThan(0);
      forAlpha.body.entries.forEach((e) => {
        expect(e.organization.id).toBe(alpha.orgId);
        expect(e.action).toMatch(/^workspace\./);
      });
      expect(JSON.stringify(platformOnly.body)).not.toMatch(/"ip"/);
    });

    it('settings are read-only deployment facts', async () => {
      const { client: admin } = await superuser();
      const settings = await admin.get('/api/platform/settings');
      expect(settings.body).toMatchObject({ accountVerification: 'email', superuserInvitationHours: 48 });
      expect(JSON.stringify(settings.body)).not.toMatch(/MONGO|RESEND_API_KEY|mongodb/i);
    });
  });

  describe('superuser invitations', () => {
    it('require the inviter to re-enter their password', async () => {
      const { client: admin } = await superuser();
      const res = await admin.post('/api/platform/invitations', { email: 'co@founder.example', currentPassword: 'wrong-password-1' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PASSWORD_CONFIRMATION_FAILED');
      expect(await PlatformInvitation.countDocuments({})).toBe(0);
      expect(mailer.getTestOutbox().filter((m) => m.to === 'co@founder.example')).toHaveLength(0);
    });

    it('with email: the link goes only to the inbox; the co-founder joins with equal authority', async () => {
      const { client: admin, user } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const created = await admin.post('/api/platform/invitations', { email: 'Co@Founder.example', currentPassword: PASSWORD });
      expect(created.status).toBe(201);
      expect(created.body.invitation).toMatchObject({ email: 'co@founder.example', delivery: 'email', state: 'pending' });
      expect(created.body.link).toBeUndefined();
      expect(JSON.stringify(created.body)).not.toMatch(/token/i);
      const token = platformTokenFrom(lastEmailTo('co@founder.example'));
      expect(token).toBeTruthy();
      const stored = await PlatformInvitation.findOne({}).lean();
      expect(JSON.stringify(stored)).not.toContain(token);

      const invitee = new Client(app);
      const lookup = await invitee.post('/api/platform-invitations/lookup', { token });
      expect(lookup.body).toMatchObject({ email: 'co@founder.example', invitedBy: 'Admin Owner', accountExists: false });

      const accepted = invitee.remember(await invitee.post('/api/platform-invitations/accept', {
        token, fullName: 'Co Founder', password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD,
      }));
      expect(accepted.status).toBe(200);
      expect(accepted.body).toMatchObject({ isPlatformSuperuser: true, organization: null });
      expect(accepted.body.user).toMatchObject({ isPlatformAdmin: true, emailVerified: true, approvalStatus: 'approved' });
      expect((await invitee.post('/api/platform-invitations/accept', { token, fullName: 'X Y', password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD })).status).toBe(400);

      // Independent sign-in, and the same powers as the founder.
      const coFounder = new Client(app);
      expect((await coFounder.login('co@founder.example', NEW_PASSWORD)).body.isPlatformSuperuser).toBe(true);
      expect((await coFounder.post(`/api/platform/hospitals/${alpha.orgId}/open`)).body.accessMode).toBe('platform');
      expect((await coFounder.get('/api/platform/superusers')).body.superusers).toHaveLength(2);
      // Neither can lock the other out.
      expect((await coFounder.post(`/api/platform/users/${user._id}/deactivate`)).body.code).toBe('TARGET_IS_PLATFORM_ADMIN');

      const actions = (await AuditLog.find({ action: /^platform\.superuser_/ }).lean()).map((e) => e.action);
      expect(actions).toEqual(expect.arrayContaining(['platform.superuser_invited', 'platform.superuser_invitation_accepted']));
    });

    it('without email (staging): the link is returned once to the inviter and never stored readably', async () => {
      const { client: admin } = await superuser();
      Object.assign(process.env, MANUAL);
      const previous = process.env.NODE_ENV;
      let created;
      try {
        process.env.NODE_ENV = 'production';
        created = await admin.post('/api/platform/invitations', { email: 'co@founder.example', currentPassword: PASSWORD });
      } finally {
        process.env.NODE_ENV = previous;
      }
      expect(created.status).toBe(201);
      expect(created.body.invitation.delivery).toBe('manual');
      expect(created.body.link).toMatch(/\/accept-platform-invite\?token=/);
      expect(mailer.getTestOutbox().filter((m) => m.to === 'co@founder.example')).toHaveLength(0);
      const token = decodeURIComponent(created.body.link.split('token=')[1]);
      expect(JSON.stringify(await PlatformInvitation.findOne({}).lean())).not.toContain(token);
      expect(JSON.stringify((await admin.get('/api/platform/invitations')).body)).not.toContain(token);

      const invitee = new Client(app);
      await invitee.me();
      const accepted = await invitee.post('/api/platform-invitations/accept', { token, fullName: 'Co Founder', password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD });
      expect(accepted.status).toBe(200);
      // A link handed over in person does not prove the inbox.
      expect(accepted.body.user).toMatchObject({ isPlatformAdmin: true, emailVerified: false, approvalStatus: 'approved' });
      expect(accepted.body).toMatchObject({ access: 'ok', isPlatformSuperuser: true });
    });

    it('revoked and expired invitations fail; concurrent accepts succeed only once', async () => {
      const { client: admin } = await superuser();
      await admin.post('/api/platform/invitations', { email: 'one@founder.example', currentPassword: PASSWORD });
      const first = platformTokenFrom(lastEmailTo('one@founder.example'));
      const id = (await PlatformInvitation.findOne({ email: 'one@founder.example' }))._id;
      expect((await admin.delete(`/api/platform/invitations/${id}`)).status).toBe(200);
      expect((await new Client(app).post('/api/platform-invitations/lookup', { token: first })).status).toBe(404);

      await admin.post('/api/platform/invitations', { email: 'two@founder.example', currentPassword: PASSWORD });
      const expiring = platformTokenFrom(lastEmailTo('two@founder.example'));
      await PlatformInvitation.updateOne({ email: 'two@founder.example' }, { expiresAt: new Date(Date.now() - 1000) });
      expect((await new Client(app).post('/api/platform-invitations/accept', { token: expiring, fullName: 'Two', password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD })).status).toBe(400);

      await admin.post('/api/platform/invitations', { email: 'three@founder.example', currentPassword: PASSWORD });
      const racing = platformTokenFrom(lastEmailTo('three@founder.example'));
      const attempts = await Promise.all([1, 2, 3].map(() => new Client(app).post('/api/platform-invitations/accept', {
        token: racing, fullName: 'Three', password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD,
      })));
      expect(attempts.filter((r) => r.status === 200)).toHaveLength(1);
      expect(await User.countDocuments({ email: 'three@founder.example', platformRole: 'platform_admin' })).toBe(1);
    });

    it('an existing account must be signed in as itself to accept', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      await admin.post('/api/platform/invitations', { email: alpha.email, currentPassword: PASSWORD });
      const token = platformTokenFrom(lastEmailTo(alpha.email));

      const stranger = new Client(app);
      expect((await stranger.post('/api/platform-invitations/accept', { token })).body.code).toBe('SIGN_IN_REQUIRED');
      expect((await admin.post('/api/platform-invitations/accept', { token })).body.code).toBe('SIGN_IN_REQUIRED');
      expect((await User.findOne({ email: alpha.email })).platformRole).toBeNull();

      const oldCsrf = alpha.client.csrf;
      const accepted = await alpha.client.post('/api/platform-invitations/accept', { token });
      expect(accepted.status).toBe(200);
      expect(accepted.body).toMatchObject({ isPlatformSuperuser: true, accessMode: 'membership' });
      // A fresh session was issued for the new privileges; the old one is revoked.
      expect(accepted.body.csrfToken).not.toBe(oldCsrf);
      expect((await Session.findOne({ csrfToken: oldCsrf })).revokedAt).toBeTruthy();
    });

    it('cannot invite someone who is already a superuser; nothing public creates one', async () => {
      const { client: admin } = await superuser();
      const second = await superuser('Second');
      expect((await admin.post('/api/platform/invitations', { email: second.email, currentPassword: PASSWORD })).body.code).toBe('ALREADY_SUPERUSER');
      const anon = request(app);
      expect((await anon.post('/api/platform-invitations/accept').send({ token: 'made-up', fullName: 'Eve', password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD })).status).toBe(400);
      expect(await User.countDocuments({ platformRole: 'platform_admin' })).toBe(2);
    });
  });
  describe('review hardening', () => {
    const internBody = (name) => ({ name, gender: 'Male', batch: 'B', startDate: today() });
    const internNames = async (client) => JSON.stringify((await client.get('/api/interns')).body);

    it('refuses a change that cannot be recorded, and changes nothing', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`);
      const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
      const down = jest.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('audit store down'));
      const res = await admin.post('/api/interns', internBody('Unrecorded Intern'));
      down.mockRestore();
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('AUDIT_UNAVAILABLE');
      expect(await internNames(alpha.client)).not.toContain('Unrecorded Intern');

      const downAgain = jest.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('audit store down'));
      expect((await admin.post(`/api/platform/hospitals/${alpha.orgId}/suspend`)).status).toBe(503);
      downAgain.mockRestore();
      quiet.mockRestore();
      expect((await Organization.findById(alpha.orgId)).status).toBe('active');
    });

    it('records the request before it runs and marks it client_disconnected if the client disconnects', async () => {
      const { user } = await superuser();
      const req = { method: 'POST', originalUrl: '/api/interns?token=never-stored', user, ip: '127.0.0.1', accessMode: 'platform' };
      const res = new EventEmitter();
      res.writableFinished = false;
      let ran = false;
      await recordRequest('workspace.write')(req, res, () => { ran = true; });
      expect(ran).toBe(true);
      const before = await AuditLog.findById(req.requestAudit.id).lean();
      expect(before.request).toEqual({ method: 'POST', route: '/api/interns', status: 'pending' });
      expect(JSON.stringify(before)).not.toContain('never-stored');
      res.emit('close');
      await settleBackgroundWork();
      expect((await AuditLog.findById(req.requestAudit.id).lean()).request.status).toBe('client_disconnected');
    });

    it('console actions leave one record each, refused ones included, filed under the hospital', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      expect((await admin.post(`/api/platform/hospitals/${alpha.orgId}/suspend`, { reason: 'Review' })).status).toBe(200);
      expect((await admin.post(`/api/platform/hospitals/${alpha.orgId}/suspend`)).status).toBe(409);
      await settleBackgroundWork();
      const entries = await AuditLog.find({ 'request.route': `/api/platform/hospitals/${alpha.orgId}/suspend` }).sort({ createdAt: 1 }).lean();
      expect(entries.map((e) => [e.action, e.request.status, String(e.organization)])).toEqual([
        ['platform.hospital_suspended', 200, alpha.orgId],
        ['platform.request', 409, alpha.orgId],
      ]);
      entries.forEach((e) => expect(e.metadata.accessMode).toBe('platform'));
    });

    it('a superuser grant that cannot be recorded is not made, and the invitation stays usable', async () => {
      const { client: admin } = await superuser();
      await admin.post('/api/platform/invitations', { email: 'co@founder.example', currentPassword: PASSWORD });
      const token = platformTokenFrom(lastEmailTo('co@founder.example'));
      const body = { token, fullName: 'Co Founder', password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD };
      const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
      const down = jest.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('audit store down'));
      const refused = await new Client(app).post('/api/platform-invitations/accept', body);
      down.mockRestore();
      quiet.mockRestore();
      expect(refused.status).toBe(503);
      expect(await User.countDocuments({ email: 'co@founder.example' })).toBe(0);
      expect((await new Client(app).post('/api/platform-invitations/lookup', { token })).status).toBe(200);
      expect((await new Client(app).post('/api/platform-invitations/accept', body)).status).toBe(200);
      expect(await AuditLog.countDocuments({ action: 'platform.superuser_invitation_accepted' })).toBe(1);
    });

    it('forged hospital ids in headers, query and body never move a request to another hospital', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`);
      // Naming another hospital in the header is refused outright.
      const byHeader = await admin.agent.post('/api/interns')
        .set('X-CSRF-Token', admin.csrf)
        .set('X-Organization-Id', bravo.orgId)
        .send(internBody('Header Intern'));
      expect(byHeader.status).toBe(409);
      expect(byHeader.body.code).toBe('WORKSPACE_CHANGED');
      // Query and body ids are ignored: the request stays in the open hospital.
      const forged = await admin.agent.post(`/api/interns?organizationId=${bravo.orgId}`)
        .set('X-CSRF-Token', admin.csrf)
        .send({ ...internBody('Forged Intern'), organizationId: bravo.orgId, organization: bravo.orgId });
      expect(forged.status).toBe(201);
      expect(await internNames(alpha.client)).not.toContain('Header Intern');
      expect(await internNames(bravo.client)).not.toContain('Header Intern');
      expect(await internNames(alpha.client)).toContain('Forged Intern');
      expect(await internNames(bravo.client)).not.toContain('Forged Intern');
      expect((await admin.delete(`/api/interns/${bravo.internId}`)).status).toBe(404);
      expect((await admin.put(`/api/interns/${bravo.internId}`, internBody('Hijacked'))).status).toBe(404);
      expect(await internNames(bravo.client)).toContain('Bravo Secret Intern');
      // An ordinary owner forging the same is equally confined.
      expect((await alpha.client.agent.post('/api/units').set('X-CSRF-Token', alpha.client.csrf).set('X-Organization-Id', bravo.orgId)
        .send({ name: 'Forged Unit', durationDays: 5, organizationId: bravo.orgId })).status).toBe(409);
      await alpha.client.post('/api/units', { name: 'Forged Unit', durationDays: 5, organizationId: bravo.orgId, organization: bravo.orgId });
      expect(JSON.stringify((await bravo.client.get('/api/units')).body)).not.toContain('Forged Unit');
    });

    it('no request field turns an ordinary account into a superuser or changes a hospital status', async () => {
      const eve = await new Client(app).register({ ...hospitalPayload('Eve'), platformRole: 'platform_admin', isPlatformAdmin: true, approvalStatus: 'approved' });
      expect(eve.status).toBe(201);
      expect((await User.findOne({ email: 'owner@eve.example' })).platformRole).toBeNull();
      expect(eve.body.isPlatformSuperuser).toBe(false);

      const alpha = await hospitalWithIntern('Alpha');
      await alpha.client.patch('/api/organizations/current', { status: 'suspended', suspendedAt: new Date(), platformRole: 'platform_admin' });
      expect((await Organization.findById(alpha.orgId)).status).toBe('active');
      expect((await User.findOne({ email: alpha.email })).platformRole).toBeNull();
      expect((await alpha.client.post('/api/organizations/current/invitations', { email: 'x@alpha.example', role: 'platform_admin' })).status).toBe(400);
      expect((await alpha.client.post('/api/platform-invitations/accept', { token: 'guess' })).status).toBe(400);
      expect(await User.countDocuments({ platformRole: 'platform_admin' })).toBe(0);
    });

    it("tells a suspended hospital's staff why they cannot open it, and no one else", async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/suspend`, { reason: 'Unpaid subscription' });

      const me = await alpha.client.me();
      expect(me.body.organization).toBeNull();
      expect(me.body.suspendedOrganization).toEqual({ name: 'Alpha General Hospital', reason: 'Unpaid subscription' });
      const fresh = await new Client(app).login(alpha.email);
      expect(fresh.body.suspendedOrganization).toEqual({ name: 'Alpha General Hospital', reason: 'Unpaid subscription' });
      expect(fresh.body.memberships[0]).toMatchObject({ name: 'Alpha General Hospital', status: 'suspended' });
      expect((await fresh.status)).toBe(200);
      expect((await bravo.client.me()).body.suspendedOrganization).toBeNull();
    });

    it('pages through hospitals and users instead of truncating them', async () => {
      const { client: admin } = await superuser();
      await hospitalWithIntern('Alpha');
      await hospitalWithIntern('Bravo');
      const first = await admin.get('/api/platform/hospitals?pageSize=2&page=1');
      const second = await admin.get('/api/platform/hospitals?pageSize=2&page=2');
      expect(first.body).toMatchObject({ total: 3, page: 1, pageSize: 2 });
      expect(first.body.hospitals).toHaveLength(2);
      expect(second.body.hospitals).toHaveLength(1);
      const ids = [...first.body.hospitals, ...second.body.hospitals].map((h) => h.id);
      expect(new Set(ids).size).toBe(3);
      expect((await admin.get('/api/platform/users?pageSize=1&page=3')).body).toMatchObject({ total: 3, page: 3 });
      expect((await admin.get('/api/platform/users?pageSize=5000')).body.pageSize).toBe(100);
    });

    it('a tab still showing one hospital cannot write into another opened since', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');
      await admin.post(`/api/platform/hospitals/${alpha.orgId}/open`);
      const asAlphaTab = (name) => admin.agent.post('/api/interns').set('X-CSRF-Token', admin.csrf)
        .set('X-Organization-Id', alpha.orgId).send(internBody(name));
      expect((await asAlphaTab('Alpha Tab Intern')).status).toBe(201);

      // Another tab opens Bravo; the Alpha tab's next write is refused.
      await admin.post(`/api/platform/hospitals/${bravo.orgId}/open`);
      const stale = await asAlphaTab('Stale Tab Intern');
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('WORKSPACE_CHANGED');
      expect(await internNames(bravo.client)).not.toContain('Stale Tab Intern');
      expect(await internNames(alpha.client)).not.toContain('Stale Tab Intern');
      // Reads are refused too, so a stale page never shows one hospital under another's name.
      expect((await admin.agent.get('/api/interns').set('X-Organization-Id', alpha.orgId)).status).toBe(409);
    });

    it("account actions by a superuser are filed under each of the person's hospitals", async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');
      const alphaUser = await User.findOne({ email: alpha.email });
      expect((await admin.post(`/api/platform/users/${alphaUser._id}/deactivate`)).status).toBe(200);
      expect((await admin.post(`/api/platform/users/${alphaUser._id}/reactivate`)).status).toBe(200);
      await settleBackgroundWork();

      // One record per action, under Alpha, carrying the request outcome.
      const records = await AuditLog.find({ action: /^platform\.user_/ }).lean();
      expect(records).toHaveLength(2);
      expect(records.every((r) => String(r.organization) === alpha.orgId && r.request.status === 200)).toBe(true);

      const owner = new Client(app);
      await owner.login(alpha.email);
      const log = await owner.get('/api/organizations/current/audit-log?platformOnly=true');
      expect(log.body.map((e) => e.action)).toEqual(expect.arrayContaining(['platform.user_deactivated', 'platform.user_reactivated']));
      const bravoLog = await bravo.client.get('/api/organizations/current/audit-log');
      expect(bravoLog.body.map((e) => e.action)).not.toContain('platform.user_deactivated');
    });

    it('superuser invitations are emailed only through a real provider', async () => {
      const { client: admin } = await superuser();
      const previous = process.env.NODE_ENV;
      const results = [];
      try {
        for (const env of ['development', undefined]) {
          if (env) process.env.NODE_ENV = env; else delete process.env.NODE_ENV;
          results.push(await admin.post('/api/platform/invitations', { email: `co${results.length}@founder.example`, currentPassword: PASSWORD }));
        }
      } finally {
        process.env.NODE_ENV = previous;
      }
      for (const created of results) {
        expect(created.status).toBe(201);
        expect(created.body.invitation.delivery).toBe('manual');
        expect(created.body.link).toMatch(/accept-platform-invite\?token=/);
      }
    });

    it("accepting ends every earlier session of the account, not just the browser's own", async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      const otherDevice = new Client(app);
      await otherDevice.login(alpha.email);
      expect((await otherDevice.get('/api/interns')).status).toBe(200);
      await admin.post('/api/platform/invitations', { email: alpha.email, currentPassword: PASSWORD });
      const token = platformTokenFrom(lastEmailTo(alpha.email));
      const accepted = alpha.client.remember(await alpha.client.post('/api/platform-invitations/accept', { token }));
      expect(accepted.status).toBe(200);
      expect((await otherDevice.get('/api/interns')).status).toBe(401);
      expect((await alpha.client.get('/api/interns')).status).toBe(200);
    });

    it('if the grant cannot be saved, the invitation is released and the record says so', async () => {
      const { client: admin } = await superuser();
      const alpha = await hospitalWithIntern('Alpha');
      await admin.post('/api/platform/invitations', { email: alpha.email, currentPassword: PASSWORD });
      const token = platformTokenFrom(lastEmailTo(alpha.email));
      const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
      const broken = jest.spyOn(User.prototype, 'save').mockRejectedValueOnce(new Error('write failed'));
      const failed = await alpha.client.post('/api/platform-invitations/accept', { token });
      broken.mockRestore();
      quiet.mockRestore();
      expect(failed.status).toBe(500);
      expect((await User.findOne({ email: alpha.email })).platformRole).toBeNull();
      expect((await PlatformInvitation.findOne({})).acceptedAt).toBeNull();
      expect((await AuditLog.findOne({ action: 'platform.superuser_invitation_accepted' })).metadata.outcome).toBe('failed_not_granted');
      // Still usable.
      expect((await alpha.client.post('/api/platform-invitations/accept', { token })).status).toBe(200);
    });

    it("a hospital ending someone's membership ends only that hospital's sessions", async () => {
      const alpha = await hospitalWithIntern('Alpha');
      const bravo = await hospitalWithIntern('Bravo');
      const alphaUser = await User.findOne({ email: alpha.email });
      const membership = await Membership.create({ user: alphaUser._id, organization: bravo.org._id, role: 'viewer' });
      const inBravo = new Client(app);
      await inBravo.login(alpha.email);
      expect((await inBravo.post('/api/auth/switch-organization', { organizationId: bravo.orgId })).status).toBe(200);

      expect((await bravo.client.patch(`/api/organizations/current/members/${membership._id}`, { status: 'deactivated' })).status).toBe(200);
      expect((await inBravo.get('/api/interns')).status).toBe(401);
      expect((await alpha.client.get('/api/interns')).status).toBe(200);
    });

    it("the owner's platform-activity filter matches only platform.* actions and platform access", async () => {
      const alpha = await hospitalWithIntern('Alpha');
      await AuditLog.insertMany([
        { action: 'platform.hospital_suspended', organization: alpha.org._id },
        { action: 'workspace.write', organization: alpha.org._id, metadata: { accessMode: 'platform' } },
        { action: 'platformer_lookalike', organization: alpha.org._id },
      ]);
      const log = await alpha.client.get('/api/organizations/current/audit-log?platformOnly=true');
      const actions = log.body.map((e) => e.action);
      expect(actions).toEqual(expect.arrayContaining(['platform.hospital_suspended', 'workspace.write']));
      expect(actions).not.toContain('platformer_lookalike');
    });

    it("the owner's audit log pages back instead of stopping at 200 entries", async () => {
      const alpha = await hospitalWithIntern('Alpha');
      const base = Date.now() - 1000000;
      await AuditLog.insertMany(Array.from({ length: 250 }, (_, i) => ({
        action: 'workspace.write', organization: alpha.org._id, createdAt: new Date(base + i * 1000),
      })));
      const first = await alpha.client.get('/api/organizations/current/audit-log');
      expect(first.body).toHaveLength(200);
      const older = await alpha.client.get(`/api/organizations/current/audit-log?before=${encodeURIComponent(first.body[199].createdAt)}`);
      const ids = new Set([...first.body, ...older.body].map((e) => e.id));
      expect(ids.size).toBe(first.body.length + older.body.length);
      expect(ids.size).toBe(await AuditLog.countDocuments({ organization: alpha.org._id }));
    });

    it('console and invitation responses are never cached', async () => {
      const { client: admin } = await superuser();
      expect((await admin.get('/api/platform/overview')).headers['cache-control']).toBe('no-store');
      expect((await request(app).post('/api/platform-invitations/lookup').send({ token: 'x' })).headers['cache-control']).toBe('no-store');
    });
  });
});
