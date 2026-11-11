const path = require('path');
const { spawnSync } = require('child_process');

const {
  CONFIRM_KEY,
  describeMongoUri,
  checkDatabaseTarget,
  assertDatabaseTargetAllowed,
} = require('../config/databaseSafety');

// Fake remote targets use the reserved .invalid TLD, so nothing can resolve them.
const FAKE_ATLAS = 'mongodb+srv://spinuser:secret-pass-123@cluster0.spin-test.invalid/spinDB?retryWrites=true';
const FAKE_REMOTE = 'mongodb://spinuser:secret-pass-123@db.spin-test.invalid:27017/spinDB';

describe('database target safety', () => {
  it('always allows local databases', () => {
    ['mongodb://127.0.0.1:27017/spin_dev', 'mongodb://localhost/spin', 'mongodb://[::1]:27017/x',
      'mongodb://127.0.0.1:27027/spin_e2e?replicaSet=rs0&directConnection=true'].forEach((uri) => {
      expect(checkDatabaseTarget(uri, { env: {} })).toMatchObject({ allowed: true, target: 'local' });
    });
  });

  it('refuses remote and Atlas databases without explicit confirmation', () => {
    [FAKE_ATLAS, FAKE_REMOTE, 'mongodb://127.0.0.1:27017,db.spin-test.invalid:27017/x'].forEach((uri) => {
      const result = checkDatabaseTarget(uri, { env: {} });
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain(CONFIRM_KEY);
    });
  });

  it('allows a remote database only when confirmed in the real environment', () => {
    const env = { [CONFIRM_KEY]: 'true' };
    expect(checkDatabaseTarget(FAKE_ATLAS, { env, preexistingKeys: new Set([CONFIRM_KEY]) }).allowed).toBe(true);
    // Same value but it only came from a .env file -> refused.
    const fromFile = checkDatabaseTarget(FAKE_ATLAS, { env, preexistingKeys: new Set() });
    expect(fromFile.allowed).toBe(false);
    expect(fromFile.reason).toMatch(/\.env file/);
    expect(checkDatabaseTarget(FAKE_ATLAS, { env: { [CONFIRM_KEY]: 'yes' }, preexistingKeys: new Set([CONFIRM_KEY]) }).allowed).toBe(false);
  });

  it('never exposes credentials or the connection string in messages', () => {
    const { reason } = checkDatabaseTarget(FAKE_ATLAS, { env: {} });
    expect(reason).not.toMatch(/secret-pass|spinuser|spin-test\.invalid|spinDB/);
    expect(describeMongoUri(FAKE_ATLAS)).toEqual({ valid: true, scheme: 'mongodb+srv', hosts: ['cluster0.spin-test.invalid'], isLocal: false });
    expect(() => assertDatabaseTargetAllowed(FAKE_ATLAS, { env: {} })).toThrow(/Refusing to connect/);
    expect(() => assertDatabaseTargetAllowed('not-a-uri', { env: {} })).toThrow(/not a valid/);
  });
});

describe('server startup database guard', () => {
  const serverDir = path.join(__dirname, '..');

  function start(env) {
    const childEnv = { ...process.env, NODE_ENV: 'development', PORT: '0', ...env };
    delete childEnv[CONFIRM_KEY];
    Object.assign(childEnv, env);
    return spawnSync(process.execPath, ['index.js'], { cwd: serverDir, env: childEnv, encoding: 'utf8', timeout: 60000 });
  }

  it('refuses to start against a remote database that was not confirmed', () => {
    const result = start({ MONGO_URI: FAKE_ATLAS });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).toBe(1);
    expect(output).toContain('Refusing to connect');
    expect(output).not.toContain('Attempting MongoDB connection');
    expect(output).not.toMatch(/secret-pass|spinuser/);
  });

  it('does not accept the confirmation from anything but the real environment', () => {
    const result = start({ MONGO_URI: FAKE_REMOTE, [CONFIRM_KEY]: 'false' });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('Refusing to connect');
  });

  it('gets past the guard when the remote database is explicitly confirmed', () => {
    // The fake .invalid host cannot be resolved, so the connection itself still fails.
    const result = start({ MONGO_URI: FAKE_ATLAS, [CONFIRM_KEY]: 'true' });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain('Attempting MongoDB connection');
    expect(output).not.toContain('Refusing to connect');
    expect(output).not.toMatch(/secret-pass/);
  });
});
