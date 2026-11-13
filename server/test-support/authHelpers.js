const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer, MongoMemoryReplSet } = require('mongodb-memory-server');

const { createApp } = require('../app');
const { loginLimiter, sensitiveLimiter } = require('../auth/rateLimit');
const mailer = require('../auth/mailer');
const { settleBackgroundWork } = require('../auth/background');

const PASSWORD = 'Correct-horse-42';

async function startDatabase({ replSet = false } = {}) {
  const server = replSet
    ? await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
    : await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  return server;
}

async function stopDatabase(server) {
  await mongoose.disconnect();
  if (server) await server.stop();
}

async function resetDatabase() {
  // Let work started after a response (e.g. password-reset emails) finish first.
  await settleBackgroundWork();
  const collections = await mongoose.connection.db.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
  loginLimiter.reset();
  sensitiveLimiter.reset();
  mailer.clearTestOutbox();
}

function buildApp() {
  return createApp({ serveClient: false });
}

function hospitalPayload(label, overrides = {}) {
  return {
    name: `${label} General Hospital`,
    shortName: label,
    country: 'Nigeria',
    state: 'Enugu',
    city: `${label} City`,
    contactEmail: `admin@${label.toLowerCase().replace(/\s+/g, '')}.example`,
    adminName: `${label} Owner`,
    adminEmail: `owner@${label.toLowerCase().replace(/\s+/g, '')}.example`,
    password: PASSWORD,
    passwordConfirm: PASSWORD,
    ...overrides,
  };
}

// A cookie-carrying client that also sends the session's CSRF token.
class Client {
  constructor(app) {
    this.agent = request.agent(app);
    this.csrf = null;
  }

  remember(res) {
    if (res.body && res.body.csrfToken) this.csrf = res.body.csrfToken;
    return res;
  }

  get(url) {
    return this.agent.get(url);
  }

  send(method, url, body) {
    let req = this.agent[method](url);
    if (this.csrf) req = req.set('X-CSRF-Token', this.csrf);
    return body === undefined ? req : req.send(body);
  }

  post(url, body) { return this.send('post', url, body); }

  put(url, body) { return this.send('put', url, body); }

  patch(url, body) { return this.send('patch', url, body); }

  delete(url, body) { return this.send('delete', url, body); }

  async register(payload) {
    return this.remember(await this.agent.post('/api/auth/register').send(payload));
  }

  async login(email, password = PASSWORD) {
    return this.remember(await this.agent.post('/api/auth/login').send({ email, password }));
  }

  async me() {
    return this.remember(await this.agent.get('/api/auth/me'));
  }
}

function lastEmailTo(address) {
  const messages = mailer.getTestOutbox().filter((m) => m.to === address);
  return messages[messages.length - 1] || null;
}

function tokenFromEmail(message) {
  const match = message && message.text.match(/token=([A-Za-z0-9_\-%]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

// Registers a hospital and, like a real owner, confirms the emailed
// verification link so the workspace is usable ({ verify: false } skips that).
async function registerHospital(app, label, overrides, { verify = true } = {}) {
  const client = new Client(app);
  const payload = hospitalPayload(label, overrides);
  const res = await client.register(payload);
  if (res.status !== 201) {
    throw new Error(`Registration of ${label} failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  if (verify) {
    const token = tokenFromEmail(lastEmailTo(payload.adminEmail.toLowerCase()));
    const verified = await request(app).post('/api/auth/verify-email').send({ token });
    if (verified.status !== 200) {
      throw new Error(`Verification of ${label} failed: ${verified.status} ${JSON.stringify(verified.body)}`);
    }
  }
  return { client, payload, session: res.body };
}

module.exports = {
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
};
