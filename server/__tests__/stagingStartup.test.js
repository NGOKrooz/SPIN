const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const request = require('supertest');
const { MongoClient } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { databaseNameFromUri } = require('../config/databaseSafety');
const { getAllowedOrigins } = require('../config/cors');

jest.setTimeout(180000);

// Staging readiness: the real server (index.js) refuses connection strings
// without a database name and the old single-hospital database - without
// writing anything to it - and starts in production mode on a clean database.
const SERVER_DIR = path.join(__dirname, '..');
const STAGING_URL = 'https://spin-staging.example.onrender.com';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

// Starts index.js; resolves when it listens or exits.
async function startServer(env) {
  const port = await freePort();
  const childEnv = { ...process.env, PORT: String(port), ...env };
  ['CORS_ORIGIN', 'CORS_ALLOWED_ORIGINS', 'FRONTEND_URL', 'CLIENT_URL', 'SPIN_ALLOW_REMOTE_DATABASE', 'REGISTRATION_MODE']
    .forEach((key) => { if (!(key in env)) delete childEnv[key]; });
  const child = spawn(process.execPath, ['index.js'], { cwd: SERVER_DIR, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const outcome = await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (output.includes('SPIN Server running')) { clearInterval(timer); resolve('listening'); }
    }, 100);
    child.on('exit', (code) => { clearInterval(timer); resolve(`exited:${code}`); });
  });
  return { child, outcome, output: () => output, url: `http://127.0.0.1:${port}` };
}

const stop = (srv) => new Promise((resolve) => {
  if (!srv || srv.child.exitCode !== null) return resolve();
  srv.child.once('exit', resolve);
  srv.child.kill();
});

// Collections, their indexes and documents, for before/after comparison.
async function snapshot(client, dbName) {
  const db = client.db(dbName);
  const out = {};
  for (const { name } of (await db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name))) {
    out[name] = {
      indexes: (await db.collection(name).indexes()).map((i) => JSON.stringify(i.key)).sort(),
      docs: await db.collection(name).find({}).sort({ _id: 1 }).toArray(),
    };
  }
  return JSON.stringify(out);
}

describe('staging startup safety (real server/index.js)', () => {
  let mongo;
  let client;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    client = await MongoClient.connect(mongo.getUri());
  });

  afterAll(async () => {
    if (client) await client.close();
    if (mongo) await mongo.stop();
  });

  it('reads the database name from a connection string', () => {
    expect(databaseNameFromUri('mongodb+srv://u:p@cluster0.x.mongodb.net/spin_staging?retryWrites=true')).toBe('spin_staging');
    expect(databaseNameFromUri('mongodb://127.0.0.1:27017/spin_dev')).toBe('spin_dev');
    expect(databaseNameFromUri('mongodb://a:1,b:2/db?replicaSet=rs0')).toBe('db');
    expect(databaseNameFromUri('mongodb+srv://u:p@cluster0.x.mongodb.net/?retryWrites=true')).toBe('');
    expect(databaseNameFromUri('mongodb+srv://u:p@cluster0.x.mongodb.net')).toBe('');
    expect(databaseNameFromUri('not a uri')).toBe('');
  });

  it('refuses a connection string without a database name (MongoDB would use "test")', async () => {
    const srv = await startServer({ NODE_ENV: 'development', MONGO_URI: mongo.getUri() });
    try {
      expect(srv.outcome).toBe('exited:1');
      expect(srv.output()).toMatch(/MONGO_URI must name the database/);
      expect(srv.output()).not.toMatch(/MongoDB Connected/);
      expect((await client.db('test').listCollections().toArray())).toHaveLength(0);
    } finally {
      await stop(srv);
    }
  });

  it('refuses the old single-hospital database and writes nothing to it', async () => {
    const legacy = client.db('legacy_unth');
    await legacy.collection('interns').insertMany([{ name: 'Legacy Intern', batch: 'A' }, { name: 'Second', batch: 'B' }]);
    await legacy.collection('units').insertOne({ name: 'Neurology', duration: 20 });
    await legacy.collection('units').createIndex({ name: 1 }, { unique: true });
    const before = await snapshot(client, 'legacy_unth');

    const srv = await startServer({ NODE_ENV: 'development', MONGO_URI: `${mongo.getUri()}legacy_unth` });
    try {
      expect(srv.outcome).toBe('exited:1');
      expect(srv.output()).toMatch(/old single-hospital SPIN database/);
      expect(srv.output()).not.toMatch(/SPIN Server running/);
    } finally {
      await stop(srv);
    }
    expect(await snapshot(client, 'legacy_unth')).toBe(before);
  });

  it('starts in production on a clean database: health, CORS for APP_URL, collections and indexes', async () => {
    const srv = await startServer({
      NODE_ENV: 'production',
      MONGO_URI: `${mongo.getUri()}spin_staging`,
      APP_URL: STAGING_URL,
      RESEND_API_KEY: 'test-only-not-a-key',
      EMAIL_FROM: 'SPIN <no-reply@spin-staging.example>',
    });
    try {
      expect(srv.outcome).toBe('listening');
      expect(srv.output()).toMatch(/Connected to database: spin_staging/);

      const health = await request(srv.url).get('/api/health');
      expect(health.status).toBe(200);
      expect(health.body.status).toBe('OK');

      // Same-origin POST (browsers send Origin): allowed with only APP_URL configured.
      const own = await request(srv.url).post('/api/auth/login').set('Origin', STAGING_URL)
        .send({ email: 'nobody@spin-staging.example', password: 'Wrong-password-1' });
      expect(own.status).toBe(401);
      const other = await request(srv.url).post('/api/auth/login').set('Origin', 'https://attacker.example')
        .send({ email: 'nobody@spin-staging.example', password: 'Wrong-password-1' });
      expect(other.status).toBe(403);
      const local = await request(srv.url).post('/api/auth/login').set('Origin', 'http://localhost:3000')
        .send({ email: 'nobody@spin-staging.example', password: 'Wrong-password-1' });
      expect(local.status).toBe(403);

      const db = client.db('spin_staging');
      const collections = (await db.listCollections().toArray()).map((c) => c.name);
      expect(collections).toEqual(expect.arrayContaining(['organizations', 'users', 'memberships', 'sessions', 'interns', 'units', 'rotations']));
      const userIndexes = (await db.collection('users').indexes()).map((i) => JSON.stringify(i.key));
      expect(userIndexes).toContain(JSON.stringify({ email: 1 }));
      const unitIndexes = (await db.collection('units').indexes()).map((i) => JSON.stringify(i.key));
      expect(unitIndexes).toContain(JSON.stringify({ organizationId: 1, name: 1 }));
    } finally {
      await stop(srv);
    }
  });

  it('allows the APP_URL origin even when it carries a path, and nothing else by default', () => {
    const saved = { ...process.env };
    try {
      process.env.NODE_ENV = 'production';
      ['CORS_ORIGIN', 'CORS_ALLOWED_ORIGINS', 'FRONTEND_URL', 'CLIENT_URL'].forEach((k) => delete process.env[k]);
      process.env.APP_URL = `${STAGING_URL}/some/path/`;
      expect(getAllowedOrigins()).toContain(STAGING_URL);
      expect(getAllowedOrigins().filter((o) => /localhost|127\.0\.0\.1/.test(o))).toEqual([]);
      process.env.APP_URL = 'not a url';
      expect(getAllowedOrigins()).not.toContain('not a url');
    } finally {
      process.env = saved;
    }
  });
});
