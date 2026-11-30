const path = require('path');
const mongoose = require('mongoose');
const { spawnSync } = require('child_process');

const User = require('../models/User');
const Membership = require('../models/Membership');
const AuthToken = require('../models/AuthToken');
const AuditLog = require('../models/AuditLog');
const Session = require('../models/Session');
const { hashToken } = require('../auth/credentials');
const {
  PASSWORD,
  startDatabase,
  stopDatabase,
  resetDatabase,
  buildApp,
  Client,
  registerHospital,
} = require('../test-support/authHelpers');

jest.setTimeout(240000);

// Founder account access recovery (scripts/platformAccount.js), on the staging
// manual-approval configuration where no email can be sent.
const SERVER_DIR = path.join(__dirname, '..');
const MANUAL = { ACCOUNT_VERIFICATION_MODE: 'manual_approval', SPIN_ENVIRONMENT: 'staging' };
const APP_URL = 'https://spin-staging.example';
const NEW_PASSWORD = 'Founder-New-Pass-2026';

describe('founder account access (scripts/platformAccount.js)', () => {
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
    await resetDatabase();
  });

  afterAll(async () => {
    await stopDatabase(server);
  });

  const dbUri = (name = 'test') => server.getUri().replace(/\/(\?|$)/, `/${name}$1`);
  const run = (args, env = { MONGO_URI: dbUri(), APP_URL }) => spawnSync(process.execPath, ['scripts/platformAccount.js', ...args], {
    cwd: SERVER_DIR,
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...env },
    encoding: 'utf8',
    timeout: 60000,
  });
  const tokenFrom = (stdout) => {
    const match = String(stdout).match(/\/reset-password\?token=([A-Za-z0-9_%-]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  };
  const resetWith = (token, password = NEW_PASSWORD) => new Client(app).agent
    .post('/api/auth/reset-password').send({ token, password, passwordConfirm: password });

  // The founder as it exists on staging today: registered hospital owner,
  // granted platform_admin and approved by grantPlatformAdmin.js.
  async function existingFounder() {
    const reg = await registerHospital(app, 'Founder', undefined, { verify: false });
    await User.updateOne({ email: 'owner@founder.example' }, {
      platformRole: 'platform_admin', approvalStatus: 'approved', approvalDecidedAt: new Date(),
    });
    return reg;
  }

  describe('refuses unsafe or incomplete use', () => {
    it('needs MONGO_URI and APP_URL from the shell, a valid command, and never takes a password', () => {
      expect(run(['password-link', '--email', 'a@b.example'], { APP_URL }).stderr).toMatch(/Set MONGO_URI in this shell/);
      expect(run(['password-link', '--email', 'a@b.example'], { MONGO_URI: dbUri() }).stderr).toMatch(/Set APP_URL/);
      expect(run(['password-link', '--email', 'a@b.example'], { MONGO_URI: dbUri(), APP_URL: 'http://spin.example' }).stderr).toMatch(/https/);
      expect(run(['make-admin', '--email', 'a@b.example']).stderr).toMatch(/Usage/);
      expect(run(['password-link', '--email', 'not-an-email']).stderr).toMatch(/Usage/);
      const withPassword = run(['password-link', '--email', 'a@b.example', '--password', 'Secret-Pass-123']);
      expect(withPassword.status).toBe(1);
      expect(withPassword.stderr).toMatch(/never accepted on the command line/);
      expect(`${withPassword.stdout}${withPassword.stderr}`).not.toContain('Secret-Pass-123');
    });

    it('only recovers platform administrator accounts', async () => {
      await registerHospital(app, 'Alpha', undefined, { verify: false });
      const res = run(['password-link', '--email', 'owner@alpha.example']);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/not a platform administrator/);
      expect(await AuthToken.countDocuments({ type: 'password_reset' })).toBe(0);
      expect(run(['password-link', '--email', 'nobody@nowhere.example']).status).toBe(1);
    });

    it('refuses the old single-hospital database before writing anything', async () => {
      const legacy = mongoose.connection.getClient().db('legacy_unth');
      await legacy.collection('interns').insertOne({ name: 'Legacy Intern' });
      await legacy.collection('users').insertOne({ email: 'owner@founder.example', platformRole: 'platform_admin' });
      const res = run(['password-link', '--email', 'owner@founder.example'], { MONGO_URI: dbUri('legacy_unth'), APP_URL });
      expect(res.status).toBe(1);
      expect(`${res.stdout}${res.stderr}`).toMatch(/belong to no hospital/);
      expect(tokenFrom(res.stdout)).toBeNull();
      expect(await legacy.collection('authtokens').countDocuments({})).toBe(0);
      expect(await legacy.collection('auditlogs').countDocuments({})).toBe(0);
      await legacy.dropDatabase();
    });

    it('with --database, refuses a connection string naming any other database', async () => {
      await existingFounder();
      const wrong = run(['password-link', '--email', 'owner@founder.example', '--database', 'spin_staging']);
      expect(wrong.status).toBe(1);
      expect(wrong.stderr).toMatch(/does not name the database "spin_staging"/);
      expect(await AuthToken.countDocuments({})).toBe(0);
      const right = run(['password-link', '--email', 'owner@founder.example', '--database', 'test']);
      expect(right.status).toBe(0);
      expect(tokenFrom(right.stdout)).toBeTruthy();
    });
  });

  describe('password-link for the existing founder', () => {
    it('keeps the role and approval, sets a new password, and ends every old session', async () => {
      const { client: oldSession } = await existingFounder();
      expect((await oldSession.get('/api/platform/registrations')).status).toBe(200);
      const before = await User.findOne({ email: 'owner@founder.example' }).select('+passwordHash');

      const res = run(['password-link', '--email', 'owner@founder.example']);
      expect(res.status).toBe(0);
      const output = `${res.stdout}${res.stderr}`;
      expect(output).not.toMatch(/passwordHash|\$2[aby]\$|mongodb:\/\//);
      expect(res.stdout).toMatch(/expires in 30 minutes, works once/);
      const token = tokenFrom(res.stdout);
      expect(token).toBeTruthy();
      expect(res.stdout).toContain(`${APP_URL}/reset-password?token=`);

      // Only the hash is stored; it expires in 30 minutes.
      const stored = await AuthToken.findOne({ type: 'password_reset', usedAt: null });
      expect(stored.tokenHash).toBe(hashToken(token));
      expect(JSON.stringify(stored)).not.toContain(token);
      const minutes = (stored.expiresAt - Date.now()) / 60000;
      expect(minutes).toBeGreaterThan(28);
      expect(minutes).toBeLessThanOrEqual(30);
      expect(await AuditLog.countDocuments({ action: 'platform.password_link_issued', target: String(before._id) })).toBe(1);
      expect(JSON.stringify(await AuditLog.find({}).lean())).not.toContain(token);

      // Issuing a link changes nothing about the account by itself.
      const untouched = await User.findById(before._id).select('+passwordHash');
      expect(untouched.passwordHash).toBe(before.passwordHash);
      expect((await oldSession.get('/api/platform/registrations')).status).toBe(200);

      // Setting the password: strength rules apply, then old sessions end.
      expect((await resetWith(token, 'short')).status).toBe(400);
      expect((await resetWith(token)).status).toBe(200);
      expect((await oldSession.get('/api/auth/me')).status).toBe(401);
      expect(await Session.countDocuments({ user: before._id, revokedAt: null })).toBe(0);

      const after = await User.findById(before._id).select('+passwordHash');
      expect(after.passwordHash).not.toBe(before.passwordHash);
      expect(after.passwordHash).toMatch(/^\$2[aby]\$/);
      expect(after).toMatchObject({ platformRole: 'platform_admin', approvalStatus: 'approved', isActive: true });
      expect(after.emailVerified).toBe(before.emailVerified);
      expect(await Membership.countDocuments({ user: before._id })).toBe(1);

      // The old password no longer works; the new one does, with console access.
      expect((await new Client(app).login('owner@founder.example', PASSWORD)).status).toBe(401);
      const founder = new Client(app);
      const login = await founder.login('owner@founder.example', NEW_PASSWORD);
      expect(login.status).toBe(200);
      expect(login.body).toMatchObject({ access: 'ok', user: { isPlatformAdmin: true } });
      expect((await founder.get('/api/platform/registrations')).status).toBe(200);
    });

    it('a link works once, a newer link replaces an older one, and expired links fail', async () => {
      await existingFounder();
      const first = tokenFrom(run(['password-link', '--email', 'owner@founder.example']).stdout);
      const second = tokenFrom(run(['password-link', '--email', 'owner@founder.example']).stdout);
      expect(first).not.toBe(second);
      expect((await resetWith(first)).status).toBe(400);
      expect((await resetWith(second)).status).toBe(200);
      expect((await resetWith(second, 'Another-Pass-2026')).status).toBe(400);

      const third = tokenFrom(run(['password-link', '--email', 'owner@founder.example']).stdout);
      await AuthToken.updateOne({ tokenHash: hashToken(third) }, { expiresAt: new Date(Date.now() - 1000) });
      expect((await resetWith(third, 'Another-Pass-2026')).status).toBe(400);
      expect((await new Client(app).login('owner@founder.example', NEW_PASSWORD)).status).toBe(200);
    });
  });

  describe('one-time founder bootstrap', () => {
    it('creates a founder with no hospital who signs in and reaches the platform console', async () => {
      const res = run(['bootstrap', '--email', 'Founder@Spin.example', '--name', 'Ada Founder']);
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/Created founder@spin\.example as the first platform administrator/);
      const user = await User.findOne({ email: 'founder@spin.example' });
      expect(user).toMatchObject({ fullName: 'Ada Founder', platformRole: 'platform_admin', approvalStatus: 'approved', emailVerified: false });
      expect(await Membership.countDocuments({ user: user._id })).toBe(0);
      expect(await AuditLog.countDocuments({ action: 'platform.founder_bootstrapped', target: String(user._id) })).toBe(1);

      // Nobody can sign in until the founder sets a password through the link.
      expect((await new Client(app).login('founder@spin.example', PASSWORD)).status).toBe(401);
      expect((await resetWith(tokenFrom(res.stdout))).status).toBe(200);
      const founder = new Client(app);
      const login = await founder.login('founder@spin.example', NEW_PASSWORD);
      expect(login.status).toBe(200);
      expect(login.body).toMatchObject({ access: 'ok', organization: null, memberships: [], user: { isPlatformAdmin: true } });
      expect((await founder.get('/api/platform/registrations')).status).toBe(200);
      // No hospital data without a hospital.
      expect((await founder.get('/api/interns')).status).toBe(403);
    });

    it('is refused once a platform administrator exists, and changes nothing', async () => {
      await existingFounder();
      await registerHospital(app, 'Bravo', undefined, { verify: false });
      const res = run(['bootstrap', '--email', 'owner@bravo.example', '--name', 'Second Person']);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/already exists, so the one-time bootstrap is closed/);
      expect((await User.findOne({ email: 'owner@bravo.example' })).platformRole).toBeNull();
      expect(await User.countDocuments({ platformRole: 'platform_admin' })).toBe(1);
      expect(await AuthToken.countDocuments({ type: 'password_reset' })).toBe(0);
    });

    it('promotes an existing account when no administrator exists yet', async () => {
      const { client } = await registerHospital(app, 'Founder', undefined, { verify: false });
      const res = run(['bootstrap', '--email', 'owner@founder.example', '--name', 'Founder Owner']);
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/existing account, approved/);
      expect(await User.findOne({ email: 'owner@founder.example' })).toMatchObject({ platformRole: 'platform_admin', approvalStatus: 'approved' });
      // The existing password keeps working until the founder chooses to use the link.
      expect((await client.get('/api/platform/registrations')).status).toBe(200);
    });
  });

  describe('ordinary users', () => {
    it('cannot use the platform API, and nothing in the API grants platform rights', async () => {
      await existingFounder();
      const { client: owner } = await registerHospital(app, 'Alpha', undefined, { verify: false });
      expect((await owner.get('/api/platform/registrations')).body.code).toBe('PLATFORM_ADMIN_REQUIRED');
      // Attempts to set the role through ordinary profile/registration payloads are ignored.
      await owner.post('/api/auth/change-password', { currentPassword: PASSWORD, password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD, platformRole: 'platform_admin' });
      expect((await User.findOne({ email: 'owner@alpha.example' })).platformRole).toBeNull();
    });
  });
});
