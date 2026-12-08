const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const request = require('supertest');

const User = require('../models/User');
const Membership = require('../models/Membership');
const AuthToken = require('../models/AuthToken');
const AuditLog = require('../models/AuditLog');
const mailer = require('../auth/mailer');
const { checkAuthConfiguration, parseVerificationMode } = require('../config/authConfig');
const {
  PASSWORD,
  startDatabase,
  stopDatabase,
  resetDatabase,
  buildApp,
  hospitalPayload,
  Client,
  registerHospital,
} = require('../test-support/authHelpers');

jest.setTimeout(240000);

// Staging-only manual approval: registrations wait for a platform administrator
// instead of email verification. Production keeps mandatory email verification.
const SERVER_DIR = path.join(__dirname, '..');
const MANUAL = { ACCOUNT_VERIFICATION_MODE: 'manual_approval', SPIN_ENVIRONMENT: 'staging' };

function routeInventory(app) {
  const routes = [];
  const walk = (stack, prefix) => {
    for (const layer of stack) {
      if (layer.route) Object.keys(layer.route.methods).forEach((m) => routes.push([m, prefix + layer.route.path]));
      else if (layer.name === 'router' && layer.handle.stack) {
        walk(layer.handle.stack, prefix + layer.regexp.source.replace('^\\', '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/'));
      }
    }
  };
  walk(app._router.stack, '');
  return routes.filter(([, p]) => p.startsWith('/api/') && !p.includes('*')
    && !/^\/api\/(health|config|auth\/|invitations\/|platform-invitations\/|public\/|platform\/)/.test(p));
}

describe('staging manual approval', () => {
  let server;
  let app;

  beforeAll(async () => {
    server = await startDatabase({ replSet: true });
    app = buildApp();
  });

  beforeEach(() => {
    Object.assign(process.env, MANUAL);
  });

  afterEach(async () => {
    delete process.env.ACCOUNT_VERIFICATION_MODE;
    delete process.env.SPIN_ENVIRONMENT;
    jest.restoreAllMocks();
    await resetDatabase();
  });

  afterAll(async () => {
    await stopDatabase(server);
  });

  // A hospital owner registered under manual approval (no email involved).
  const registerPending = (label) => registerHospital(app, label, undefined, { verify: false });

  // Platform admin as the bootstrap script leaves it: flag set, account approved.
  async function platformAdmin(label = 'Admin') {
    const reg = await registerPending(label);
    await User.updateOne({ email: reg.payload.adminEmail }, { platformRole: 'platform_admin', approvalStatus: 'approved' });
    return reg.client;
  }

  const idOf = async (email) => String((await User.findOne({ email }))._id);

  describe('configuration', () => {
    it('allows manual approval only with SPIN_ENVIRONMENT=staging and never on the production URL', () => {
      expect(parseVerificationMode({})).toEqual({ mode: 'email' });
      expect(parseVerificationMode({ ACCOUNT_VERIFICATION_MODE: 'manual_approval' })).toMatchObject({ mode: 'email', error: expect.stringMatching(/SPIN_ENVIRONMENT=staging/) });
      expect(parseVerificationMode({ ACCOUNT_VERIFICATION_MODE: 'manual_approval', SPIN_ENVIRONMENT: 'production' }).mode).toBe('email');
      expect(parseVerificationMode({ ...MANUAL, APP_URL: 'https://spin-j3qw.onrender.com/' })).toMatchObject({ mode: 'email', error: expect.stringMatching(/production app URL/) });
      expect(parseVerificationMode({ ACCOUNT_VERIFICATION_MODE: 'approve-everyone' })).toMatchObject({ mode: 'email', error: expect.any(String) });
      expect(parseVerificationMode({ ...MANUAL, APP_URL: 'https://spin-staging.onrender.com' })).toEqual({ mode: 'manual_approval' });
    });

    it('production still requires email settings unless manual approval is validly configured for staging', () => {
      const base = { NODE_ENV: 'production', APP_URL: 'https://spin-staging.onrender.com' };
      expect(checkAuthConfiguration(base).join('\n')).toMatch(/RESEND_API_KEY/);
      expect(checkAuthConfiguration({ ...base, ACCOUNT_VERIFICATION_MODE: 'manual_approval' }).join('\n')).toMatch(/SPIN_ENVIRONMENT=staging/);
      expect(checkAuthConfiguration({ ...base, ...MANUAL })).toEqual([]);
      expect(checkAuthConfiguration({ ...base, ...MANUAL, APP_URL: 'http://spin-staging.onrender.com' }).join()).toMatch(/https/);
    });
  });

  describe('registration and pending accounts', () => {
    it('registers without any email: account pending, nothing sent or pretended', async () => {
      const client = new Client(app);
      const res = await client.register(hospitalPayload('Alpha'));
      expect(res.status).toBe(201);
      expect(res.body.emailDelivery).toBe('not_required');
      expect(res.body.access).toBe('pending_approval');
      expect(res.body.user).toMatchObject({ approvalStatus: 'pending', emailVerified: false });
      expect(mailer.getTestOutbox()).toHaveLength(0);
      expect(await AuthToken.countDocuments({})).toBe(0);
      const me = await client.me();
      expect(me.body).toMatchObject({ access: 'pending_approval', verificationMode: 'manual_approval' });
      expect((await client.post('/api/auth/resend-verification')).body.code).toBe('VERIFICATION_NOT_USED');
    });

    it('pending accounts are refused on every hospital and organization route', async () => {
      const { client } = await registerPending('Alpha');
      const FAKE = '0123456789abcdef01234567';
      const inventory = routeInventory(app);
      const leaks = [];
      for (const [method, p] of inventory) {
        const url = p.replace(/:[A-Za-z]+/g, FAKE);
        const res = method === 'get' ? await client.get(url) : await client.send(method, url, {});
        if (!(res.status === 403 && res.body.code === 'ACCOUNT_PENDING_APPROVAL')) leaks.push(`${method} ${p} -> ${res.status}`);
      }
      expect(inventory.length).toBeGreaterThan(40);
      expect(leaks).toEqual([]);
      expect((await client.get('/api/platform/registrations')).body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    });

    it('pending users can sign in and are told they are waiting for approval', async () => {
      await registerPending('Alpha');
      const login = await new Client(app).login('owner@alpha.example');
      expect(login.status).toBe(200);
      expect(login.body.access).toBe('pending_approval');
    });
  });

  describe('platform administrators', () => {
    it('list pending registrations with hospital details, approve one, and the account opens its workspace', async () => {
      const admin = await platformAdmin();
      const { client: owner } = await registerPending('Alpha');

      const list = await admin.get('/api/platform/registrations?status=pending');
      expect(list.status).toBe(200);
      expect(list.body.counts).toMatchObject({ pending: 1, approved: 1, rejected: 0 });
      const reg = list.body.registrations.find((r) => r.email === 'owner@alpha.example');
      expect(reg).toMatchObject({ fullName: 'Alpha Owner', approvalStatus: 'pending' });
      expect(reg.hospitals).toEqual([expect.objectContaining({ name: 'Alpha General Hospital', city: 'Alpha City', role: 'owner' })]);
      expect(JSON.stringify(list.body)).not.toMatch(/passwordHash|tokenHash|csrf/i);

      const id = await idOf('owner@alpha.example');
      const approve = await admin.post(`/api/platform/registrations/${id}/approve`);
      expect(approve.status).toBe(200);
      expect(approve.body.registration).toMatchObject({ approvalStatus: 'approved', decidedBy: { fullName: 'Admin Owner' } });

      // Takes effect immediately for the existing session, and for new sign-ins.
      expect((await owner.get('/api/interns')).status).toBe(200);
      const login = await new Client(app).login('owner@alpha.example');
      expect(login.body.access).toBe('ok');

      const entry = await AuditLog.findOne({ action: 'platform.registration_approved' }).lean();
      expect(String(entry.target)).toBe(id);
      expect(String(entry.actor)).toBe(await idOf('owner@admin.example'));
      expect(entry.metadata).toMatchObject({ email: 'owner@alpha.example', previousStatus: 'pending' });
    });

    it('rejects a registration: sessions ended, workspace closed, decision audited; it can be reconsidered', async () => {
      const admin = await platformAdmin();
      const { client: owner } = await registerPending('Alpha');
      const id = await idOf('owner@alpha.example');

      const reject = await admin.post(`/api/platform/registrations/${id}/reject`, { reason: 'Not a recognised institution' });
      expect(reject.status).toBe(200);
      expect(reject.body.registration).toMatchObject({ approvalStatus: 'rejected', reason: 'Not a recognised institution' });
      expect((await owner.get('/api/auth/me')).status).toBe(401);

      const again = new Client(app);
      const login = await again.login('owner@alpha.example');
      expect(login.body.access).toBe('rejected');
      expect((await again.get('/api/interns')).body.code).toBe('ACCOUNT_REJECTED');
      expect((await admin.post(`/api/platform/registrations/${id}/reject`)).status).toBe(409);
      expect(await AuditLog.countDocuments({ action: 'platform.registration_rejected', target: id })).toBe(1);

      const rejectedList = await admin.get('/api/platform/registrations?status=rejected');
      expect(rejectedList.body.registrations.map((r) => r.email)).toEqual(['owner@alpha.example']);

      expect((await admin.post(`/api/platform/registrations/${id}/approve`)).status).toBe(200);
      expect((await again.get('/api/interns')).status).toBe(200);
    });

    it('the same decision submitted several times at once is applied exactly once', async () => {
      const admin = await platformAdmin();
      await registerPending('Alpha');
      await registerPending('Bravo');
      const alpha = await idOf('owner@alpha.example');
      const bravo = await idOf('owner@bravo.example');
      const approvals = await Promise.all([1, 2, 3, 4].map(() => admin.post(`/api/platform/registrations/${alpha}/approve`)));
      expect(approvals.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
      const rejections = await Promise.all([1, 2, 3].map(() => admin.post(`/api/platform/registrations/${bravo}/reject`)));
      expect(rejections.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(await AuditLog.countDocuments({ action: 'platform.registration_approved', target: alpha })).toBe(1);
      expect(await AuditLog.countDocuments({ action: 'platform.registration_rejected', target: bravo })).toBe(1);
    });

    it('cannot reject themselves or another platform administrator; unknown ids are 404', async () => {
      const admin = await platformAdmin();
      expect((await admin.post(`/api/platform/registrations/${await idOf('owner@admin.example')}/reject`)).status).toBe(400);
      await registerPending('Second');
      await User.updateOne({ email: 'owner@second.example' }, { platformRole: 'platform_admin' });
      expect((await admin.post(`/api/platform/registrations/${await idOf('owner@second.example')}/reject`)).status).toBe(409);
      expect((await admin.post('/api/platform/registrations/0123456789abcdef01234567/approve')).status).toBe(404);
      expect((await admin.post('/api/platform/registrations/not-an-id/approve')).status).toBe(404);
    });

    it('accounts created before manual approval was switched on are listed as pending and can be decided', async () => {
      const admin = await platformAdmin();
      const { client } = await registerPending('Legacy');
      await User.updateOne({ email: 'owner@legacy.example' }, { approvalStatus: null });
      expect((await client.get('/api/interns')).body.code).toBe('ACCOUNT_PENDING_APPROVAL');
      const listed = await admin.get('/api/platform/registrations?status=pending');
      expect(listed.body.manualApproval).toBe(true);
      expect(listed.body.counts.pending).toBe(1);
      expect(listed.body.registrations.map((r) => [r.email, r.approvalStatus])).toEqual([['owner@legacy.example', 'pending']]);
      const id = await idOf('owner@legacy.example');
      expect((await admin.post(`/api/platform/registrations/${id}/approve`)).status).toBe(200);
      expect((await client.get('/api/interns')).status).toBe(200);
      const entry = await AuditLog.findOne({ action: 'platform.registration_approved', target: id });
      expect(entry.metadata.previousStatus).toBe('pending');
    });

    it('outside manual approval no decision can be recorded (it would not affect access)', async () => {
      const admin = await platformAdmin();
      await registerPending('Alpha');
      const id = await idOf('owner@alpha.example');
      delete process.env.ACCOUNT_VERIFICATION_MODE;
      delete process.env.SPIN_ENVIRONMENT;
      await User.updateOne({ email: 'owner@admin.example' }, { emailVerified: true });
      const listed = await admin.get('/api/platform/registrations?status=pending');
      expect(listed.status).toBe(200);
      expect(listed.body.manualApproval).toBe(false);
      for (const action of ['approve', 'reject']) {
        const res = await admin.post(`/api/platform/registrations/${id}/${action}`);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('MANUAL_APPROVAL_DISABLED');
      }
      expect((await User.findById(id)).approvalStatus).toBe('pending');
      expect(await AuditLog.countDocuments({ action: /^platform\.registration_/ })).toBe(0);
    });
  });

  describe('who may use the platform API', () => {
    it('ordinary hospital administrators, signed-out callers and requests without CSRF are refused', async () => {
      const admin = await platformAdmin();
      const { client: owner } = await registerPending('Alpha');
      await registerPending('Bravo');
      const ownerId = await idOf('owner@alpha.example');
      const bravoId = await idOf('owner@bravo.example');
      expect((await admin.post(`/api/platform/registrations/${ownerId}/approve`)).status).toBe(200);

      // An approved hospital owner is not a platform administrator.
      expect((await owner.get('/api/platform/registrations')).status).toBe(403);
      expect((await owner.post(`/api/platform/registrations/${bravoId}/approve`)).body.code).toBe('PLATFORM_ADMIN_REQUIRED');
      expect((await request(app).get('/api/platform/registrations')).status).toBe(401);
      expect((await admin.agent.post(`/api/platform/registrations/${bravoId}/approve`)).status).toBe(403);
      expect((await User.findById(bravoId)).approvalStatus).toBe('pending');
    });

    it('a platform administrator whose own account is not approved cannot use the API', async () => {
      const { client } = await registerPending('Admin');
      await User.updateOne({ email: 'owner@admin.example' }, { platformRole: 'platform_admin' });
      expect((await client.get('/api/platform/registrations')).body.code).toBe('ACCOUNT_PENDING_APPROVAL');
    });
  });

  describe('isolation and rotation behaviour are unchanged', () => {
    it('platform administrators get no access to other hospitals\' data', async () => {
      const admin = await platformAdmin();
      const { client: owner } = await registerPending('Alpha');
      await admin.post(`/api/platform/registrations/${await idOf('owner@alpha.example')}/approve`);
      const unit = await owner.post('/api/units', { name: 'Alpha Neuro', durationDays: 20 });
      expect(unit.status).toBe(201);
      const intern = await owner.post('/api/interns', { name: 'Alpha Secret Intern', gender: 'Female', batch: 'A', startDate: new Date().toISOString().slice(0, 10) });
      expect(intern.status).toBe(201);
      const internId = String(intern.body.id || intern.body._id);

      const adminInterns = await admin.get('/api/interns');
      expect(adminInterns.status).toBe(200);
      expect(JSON.stringify(adminInterns.body)).not.toContain('Alpha Secret Intern');
      expect((await admin.get(`/api/interns/${internId}`)).status).toBe(404);
      for (const status of ['pending', 'approved', 'rejected']) {
        expect(JSON.stringify((await admin.get(`/api/platform/registrations?status=${status}`)).body)).not.toMatch(/Alpha Secret Intern|Alpha Neuro/);
      }
    });

    it('an approved hospital runs its rotation workflow as before', async () => {
      const admin = await platformAdmin();
      const { client: owner } = await registerPending('Alpha');
      await admin.post(`/api/platform/registrations/${await idOf('owner@alpha.example')}/approve`);
      for (const name of ['Neuro', 'Ortho', 'Cardio']) expect((await owner.post('/api/units', { name, durationDays: 20 })).status).toBe(201);
      const created = await owner.post('/api/interns', { name: 'Rotating Intern', gender: 'Male', batch: 'B', startDate: new Date().toISOString().slice(0, 10) });
      expect(created.status).toBe(201);
      const id = String(created.body.id || created.body._id);
      const schedule = await owner.get(`/api/interns/${id}/schedule`);
      expect(schedule.status).toBe(200);
      expect((await owner.get('/api/rotations')).status).toBe(200);
      const listed = await owner.get('/api/interns');
      expect(listed.body.find((i) => i.name === 'Rotating Intern').currentUnit).toBeTruthy();
    });
  });

  describe('email verification mode is unchanged', () => {
    it('without manual approval, registration sends a verification email and approval plays no role', async () => {
      delete process.env.ACCOUNT_VERIFICATION_MODE;
      delete process.env.SPIN_ENVIRONMENT;
      const { client, session } = await registerPending('Alpha');
      expect(session.access).toBe('email_unverified');
      expect(session.user.approvalStatus).toBeNull();
      expect(mailer.getTestOutbox().filter((m) => m.to === 'owner@alpha.example')).toHaveLength(1);
      expect((await client.get('/api/interns')).body.code).toBe('EMAIL_NOT_VERIFIED');
      // An "approved" flag does not bypass email verification in this mode.
      await User.updateOne({ email: 'owner@alpha.example' }, { approvalStatus: 'approved' });
      expect((await client.get('/api/interns')).body.code).toBe('EMAIL_NOT_VERIFIED');
    });
  });

  describe('first platform administrator (scripts/grantPlatformAdmin.js)', () => {
    const run = (args, env = {}) => spawnSync(process.execPath, ['scripts/grantPlatformAdmin.js', ...args], {
      cwd: SERVER_DIR,
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...env },
      encoding: 'utf8',
      timeout: 60000,
    });
    const dbUri = () => server.getUri().replace(/\/(\?|$)/, '/test$1');

    it('bootstraps once, approves the account, audits it, and refuses a second admin unless asked', async () => {
      await registerPending('Founder');
      await registerPending('Second');

      expect(run(['--email', 'owner@founder.example']).stderr).toMatch(/Set MONGO_URI in this shell/);
      expect(run(['--email', 'nobody@nowhere.example'], { MONGO_URI: dbUri() }).stderr).toMatch(/No account with email/);

      const first = run(['--email', 'owner@founder.example'], { MONGO_URI: dbUri() });
      expect(first.status).toBe(0);
      expect(first.stdout).toMatch(/now a platform administrator/);
      expect(`${first.stdout}${first.stderr}`).not.toMatch(/passwordHash|\$2[aby]\$|mongodb:\/\//);
      const founder = await User.findOne({ email: 'owner@founder.example' });
      expect(founder).toMatchObject({ platformRole: 'platform_admin', approvalStatus: 'approved' });
      expect(await AuditLog.countDocuments({ action: 'platform.admin_granted', target: String(founder._id) })).toBe(1);

      const second = run(['--email', 'owner@second.example'], { MONGO_URI: dbUri() });
      expect(second.status).toBe(1);
      expect(second.stderr).toMatch(/already exists/);
      expect((await User.findOne({ email: 'owner@second.example' })).platformRole).toBeNull();
      expect(run(['--email', 'owner@second.example', '--additional'], { MONGO_URI: dbUri() }).status).toBe(0);

      // The bootstrapped admin can review registrations straight away.
      const admin = new Client(app);
      await admin.login('owner@founder.example');
      expect((await admin.get('/api/platform/registrations')).status).toBe(200);
      expect(await Membership.countDocuments({})).toBe(2);
    });
  });
});

describe('production refuses manual approval unless it is explicitly staging (real server/index.js)', () => {
  let mongo;

  beforeAll(async () => {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    mongo = await MongoMemoryServer.create();
  });

  afterAll(async () => {
    if (mongo) await mongo.stop();
  });

  const freePort = () => new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });

  async function start(env) {
    const port = await freePort();
    const childEnv = { ...process.env, PORT: String(port), NODE_ENV: 'production', APP_URL: 'https://spin-staging.example.onrender.com', ...env };
    ['RESEND_API_KEY', 'EMAIL_FROM', 'SPIN_ENVIRONMENT', 'ACCOUNT_VERIFICATION_MODE', 'CORS_ORIGIN']
      .forEach((k) => { if (!(k in env)) delete childEnv[k]; });
    const child = spawn(process.execPath, ['index.js'], { cwd: SERVER_DIR, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const outcome = await new Promise((resolve) => {
      const t = setInterval(() => { if (output.includes('SPIN Server running')) { clearInterval(t); resolve('listening'); } }, 100);
      child.on('exit', (code) => { clearInterval(t); resolve(`exited:${code}`); });
    });
    const stop = () => new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); return child.kill(); });
    return { outcome, output: () => output, url: `http://127.0.0.1:${port}`, stop };
  }

  it('without SPIN_ENVIRONMENT=staging the server will not start in manual-approval mode', async () => {
    const srv = await start({ MONGO_URI: `${mongo.getUri()}spin_prod_check`, ACCOUNT_VERIFICATION_MODE: 'manual_approval' });
    try {
      expect(srv.outcome).toBe('exited:1');
      expect(srv.output()).toMatch(/only allowed when SPIN_ENVIRONMENT=staging/);
    } finally {
      await srv.stop();
    }
  });

  it('without manual approval, production still refuses to start without email settings', async () => {
    const srv = await start({ MONGO_URI: `${mongo.getUri()}spin_prod_check` });
    try {
      expect(srv.outcome).toBe('exited:1');
      expect(srv.output()).toMatch(/RESEND_API_KEY is required/);
    } finally {
      await srv.stop();
    }
  });

  it('staging with manual approval starts without email credentials and registers pending accounts', async () => {
    const srv = await start({ MONGO_URI: `${mongo.getUri()}spin_staging_manual`, ...MANUAL });
    try {
      expect(srv.outcome).toBe('listening');
      expect(srv.output()).toMatch(/MANUAL APPROVAL by a platform administrator/);
      expect((await request(srv.url).get('/api/health')).status).toBe(200);
      const config = await request(srv.url).get('/api/config');
      // The UI must not claim reset or invitation emails were sent.
      expect(config.body).toMatchObject({ accountVerification: 'manual_approval', emailVerificationRequired: false, emailDeliveryAvailable: false });
      const reg = await request(srv.url).post('/api/auth/register').send(hospitalPayload('Staging'));
      expect(reg.status).toBe(201);
      expect(reg.body).toMatchObject({ access: 'pending_approval', emailDelivery: 'not_required' });
      expect(srv.output()).not.toMatch(/\[mailer\]/);
    } finally {
      await srv.stop();
    }
  });
});
