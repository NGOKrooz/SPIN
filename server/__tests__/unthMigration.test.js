const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const mongoose = require('mongoose');

const {
  planMigration,
  createVerifiedBackup,
  verifyBackup,
  restoreBackup,
  applyMigration,
  rollbackMigration,
  TENANT_COLLECTIONS,
} = require('../tenancy/migration');
const {
  startDatabase,
  stopDatabase,
  resetDatabase,
  buildApp,
  registerHospital,
  Client,
} = require('../test-support/authHelpers');

jest.setTimeout(240000);

const { ObjectId } = mongoose.Types;
const UNTH = {
  name: 'University of Nigeria Teaching Hospital',
  shortName: 'UNTH Ituku Ozalla',
  country: 'Nigeria',
  state: 'Enugu',
  city: 'Ituku-Ozalla',
  department: 'Physiotherapy Department',
  contactEmail: 'physio@unth.example',
};

// Writes data exactly as the pre-multi-tenant deployment stored it: raw
// documents without organizationId, plus the legacy global unique indexes.
async function seedLegacyUnth(db) {
  const ids = Object.fromEntries(['oncology', 'psychiatry', 'respiratory', 'icu', 'emergency', 'cara', 'dina', 'eze',
    'caraActive', 'caraNext', 'dinaActive', 'dinaCompleted', 'dinaNext', 'ezeDone1', 'ezeDone2', 'dangling']
    .map((k) => [k, new ObjectId()]));
  const created = new Date('2024-01-01T08:00:00Z');

  await db.collection('units').createIndex({ name: 1 }, { unique: true });
  await db.collection('settings').createIndex({ key: 1 }, { unique: true });

  await db.collection('units').insertMany([
    ['oncology', 'Oncology', 1], ['psychiatry', 'Psychiatry', 2], ['respiratory', 'Respiratory', 3],
    ['icu', 'ICU', 4], ['emergency', 'Emergency', 5],
  ].map(([key, name, order]) => ({
    _id: ids[key], name, order, durationDays: 7, capacity: 4, patientCount: 0, description: null, createdAt: created, updatedAt: created,
  })));

  const intern = (key, name, batch, status, currentUnit, history) => ({
    _id: ids[key], name, gender: 'Female', batch, phone: '080', status, startDate: new Date('2024-01-01'),
    currentUnit, rotationHistory: history, manualExtensionDays: 0, autoExtensionDays: 0, extensionDays: 0,
    totalExtensionDays: 0, createdAt: created, updatedAt: created,
  });
  await db.collection('interns').insertMany([
    intern('cara', 'Cara Legacy', 'B', 'pending', ids.oncology, [ids.caraActive, ids.caraNext]),
    intern('dina', 'Dina Legacy', 'A', 'pending', ids.respiratory, [ids.dinaActive, ids.dinaCompleted, ids.dinaNext]),
    intern('eze', 'Eze Legacy', 'A', 'completed', null, [ids.ezeDone1, ids.ezeDone2]),
  ]);

  const rotation = (key, internKey, unitKey, start, end, status, extra = {}) => ({
    _id: ids[key], intern: ids[internKey], unit: ids[unitKey], startDate: new Date(start), endDate: new Date(end),
    baseDuration: 7, duration: 7, extensionDays: 0, status, workflowState: null, createdAt: created, ...extra,
  });
  await db.collection('rotations').insertMany([
    rotation('caraActive', 'cara', 'oncology', '2024-01-01', '2024-01-08', 'active', { workflowState: 'pending_confirmation' }),
    rotation('caraNext', 'cara', 'psychiatry', '2024-01-09', '2024-01-15', 'awaiting_confirmation'),
    rotation('dinaActive', 'dina', 'respiratory', '2024-01-01', '2024-01-08', 'active', { workflowState: 'pending_confirmation' }),
    rotation('dinaCompleted', 'dina', 'icu', '2024-01-09', '2024-01-15', 'completed'),
    rotation('dinaNext', 'dina', 'emergency', '2024-01-16', '2024-01-22', 'awaiting_confirmation'),
    rotation('ezeDone1', 'eze', 'oncology', '2023-06-01', '2023-06-07', 'completed'),
    rotation('ezeDone2', 'eze', 'icu', '2023-06-08', '2023-06-14', 'completed', { extensionDays: 2, duration: 9 }),
    // A legacy record whose unit was deleted long ago: reported, never "repaired".
    { ...rotation('dangling', 'eze', 'icu', '2023-05-01', '2023-05-07', 'completed'), unit: new ObjectId() },
  ]);

  // Same shape logActivityEvent() writes.
  const log = (type, message, internKey) => {
    const metadata = { internId: String(ids[internKey]) };
    return {
      type, entityId: metadata.internId, action: type, metadata, details: metadata, message,
      intern: ids[internKey], timestamp: created, createdAt: created,
    };
  };
  await db.collection('activitylogs').insertMany([
    log('movement_accepted', 'Eze Legacy moved from Oncology to ICU', 'eze'),
    log('intern_created', 'Cara Legacy was added', 'cara'),
  ]);
  await db.collection('activities').insertOne({ type: 'unit_created', message: 'Oncology unit created', unitId: ids.oncology, createdAt: created });
  await db.collection('extensionreasons').insertOne({ intern: ids.eze, daysAdded: 2, reason: 'Sick leave', createdAt: created });
  await db.collection('settings').insertMany([
    { key: 'allow_reassignment', value: 'true', updatedAt: created },
    { key: 'auto_log_activity', value: 'true', updatedAt: created },
  ]);
  await db.collection('patients').insertOne({ name: 'Legacy Patient', unit: ids.oncology, active: true, notes: '', admittedAt: created, createdAt: created, updatedAt: created });

  return ids;
}

async function snapshot(db) {
  const out = {};
  for (const name of TENANT_COLLECTIONS) {
    // eslint-disable-next-line no-await-in-loop
    out[name] = await db.collection(name).find({}).sort({ _id: 1 }).toArray();
  }
  return out;
}

function withoutOrg(docs) {
  return docs.map(({ organizationId, ...rest }) => rest);
}

describe('existing UNTH data migration and compatibility', () => {
  let server;
  let db;
  let app;
  let backupRoot;

  beforeAll(async () => {
    server = await startDatabase();
    db = mongoose.connection.db;
    app = buildApp();
  });

  beforeEach(async () => {
    backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spin-migration-'));
    // Start each test from a pre-multi-tenant database: no tenant indexes.
    await mongoose.connection.dropDatabase();
  });

  afterEach(async () => {
    await resetDatabase();
    fs.rmSync(backupRoot, { recursive: true, force: true });
  });

  afterAll(async () => {
    await stopDatabase(server);
  });

  async function migrate() {
    const backup = await createVerifiedBackup(db, backupRoot);
    const result = await applyMigration(db, { slug: 'unth', organization: UNTH, backupDir: backup.dir });
    // The app's own indexes (users, sessions, ...) as they would exist on a deployed server.
    await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes().catch(() => {})));
    return { backup, result };
  }

  function inviteViaCli(email, role = 'owner') {
    const output = execFileSync(process.execPath, [
      path.join(__dirname, '..', 'scripts', 'inviteOrganizationMember.js'),
      '--org', 'unth', '--email', email, '--role', role,
    ], {
      env: { ...process.env, MONGO_URI: `${server.getUri()}${db.databaseName}`, NODE_ENV: 'test', APP_URL: 'http://spin.test' },
      encoding: 'utf8',
    });
    const match = output.match(/accept-invite\?token=([A-Za-z0-9_\-%]+)/);
    return decodeURIComponent(match[1]);
  }

  async function unthOwner(ids) {
    const token = inviteViaCli('head@unth.example');
    const owner = new Client(app);
    const accepted = owner.remember(await owner.agent.post('/api/invitations/accept').send({
      token, fullName: 'Head of Physiotherapy', password: 'Unth-owner-2026', passwordConfirm: 'Unth-owner-2026',
    }));
    expect(accepted.status).toBe(200);
    return { owner, ids, accepted };
  }

  it('dry run is read-only and reports counts, orphans and index changes', async () => {
    await seedLegacyUnth(db);
    const before = await snapshot(db);

    const plan = await planMigration(db, { slug: 'unth' });
    expect(plan.blockers).toEqual([]);
    expect(plan.organizationExists).toBe(false);
    expect(plan.collections.interns).toMatchObject({ total: 3, unowned: 3 });
    expect(plan.collections.rotations).toMatchObject({ total: 8, unowned: 8 });
    expect(plan.collections.units).toMatchObject({ total: 5, unowned: 5 });
    expect(plan.totalUnowned).toBe(3 + 8 + 5 + 2 + 1 + 1 + 2 + 1);
    expect(plan.orphans['rotations.unit']).toBe(1);
    expect(plan.indexChanges.map((c) => c.collection).sort()).toEqual(['settings', 'units']);

    expect(await snapshot(db)).toEqual(before);
    expect(await db.collection('organizations').countDocuments()).toBe(0);
  });

  it('refuses to apply without a verified backup', async () => {
    await seedLegacyUnth(db);
    await expect(applyMigration(db, { slug: 'unth', organization: UNTH })).rejects.toThrow(/backup/);
    expect(await db.collection('interns').countDocuments({ organizationId: { $exists: true } })).toBe(0);
  });

  it('produces a restorable backup', async () => {
    await seedLegacyUnth(db);
    const before = await snapshot(db);
    const backup = await createVerifiedBackup(db, backupRoot);
    expect(verifyBackup(backup.dir).collections.interns.count).toBe(3);

    const restoreDb = mongoose.connection.client.db(`${db.databaseName}_restore_check`);
    await restoreBackup(restoreDb, backup.dir);
    expect(await snapshot(restoreDb)).toEqual(before);
    await restoreDb.dropDatabase();

    // Tampering is detected.
    fs.appendFileSync(path.join(backup.dir, 'interns.json'), ' ');
    expect(() => verifyBackup(backup.dir)).toThrow(/checksum/);
  });

  it('assigns every legacy record to UNTH without changing any other field, and is idempotent', async () => {
    await seedLegacyUnth(db);
    const before = await snapshot(db);

    const { result } = await migrate();
    const orgId = result.organizationId;
    expect(result.assigned).toMatchObject({ interns: 3, rotations: 8, units: 5, activitylogs: 2, settings: 2 });

    const after = await snapshot(db);
    for (const name of TENANT_COLLECTIONS) {
      after[name].forEach((doc) => expect(String(doc.organizationId)).toBe(orgId));
      // Identical documents apart from the new ownership field: ids, dates,
      // statuses, workflow states, history and extension data all preserved.
      expect(withoutOrg(after[name])).toEqual(before[name]);
    }

    const unitIndexes = await db.collection('units').indexes();
    expect(unitIndexes.find((ix) => JSON.stringify(ix.key) === '{"name":1}')).toBeUndefined();
    expect(unitIndexes.find((ix) => JSON.stringify(ix.key) === '{"organizationId":1,"name":1}').unique).toBe(true);

    // Second run: no new organization, no reassignment, no extra records.
    const assignmentRecords = await db.collection('migration_assignments').countDocuments();
    const plan = await planMigration(db, { slug: 'unth' });
    expect(plan.totalUnowned).toBe(0);
    expect(plan.alreadyApplied).toBe(true);
    const again = await applyMigration(db, { slug: 'unth', organization: UNTH, backupDir: (await createVerifiedBackup(db, backupRoot)).dir });
    expect(Object.values(again.assigned).every((n) => n === 0)).toBe(true);
    expect(again.organizationId).toBe(orgId);
    expect(await db.collection('organizations').countDocuments()).toBe(1);
    expect(await db.collection('migration_assignments').countDocuments()).toBe(assignmentRecords);
    expect(withoutOrg((await snapshot(db)).interns)).toEqual(before.interns);
  });

  it('blocks the migration when legacy records reference another organization\'s data', async () => {
    const ids = await seedLegacyUnth(db);
    await db.collection('units').updateOne({ _id: ids.psychiatry }, { $set: { organizationId: new ObjectId() } });
    const plan = await planMigration(db, { slug: 'unth' });
    expect(plan.blockers.length).toBeGreaterThan(0);
    const backup = await createVerifiedBackup(db, backupRoot);
    await expect(applyMigration(db, { slug: 'unth', organization: UNTH, backupDir: backup.dir })).rejects.toThrow(/blocked/);
    expect(await db.collection('organizations').countDocuments()).toBe(0);
  });

  it('UNTH staff sign in through an invitation and see the existing interns, units and history', async () => {
    const ids = await seedLegacyUnth(db);
    await migrate();
    const completedBefore = await db.collection('rotations').find({ status: 'completed' }).sort({ _id: 1 }).toArray();

    const { owner, accepted } = await unthOwner(ids);
    expect(accepted.body.organization).toMatchObject({ slug: 'unth', name: UNTH.name, shortName: UNTH.shortName });
    expect(accepted.body.role).toBe('owner');

    // The account can sign in again later with its own credentials.
    const login = await new Client(app).login('head@unth.example', 'Unth-owner-2026');
    expect(login.status).toBe(200);
    expect(login.body.organization.slug).toBe('unth');

    const interns = await owner.get('/api/interns');
    expect(interns.status).toBe(200);
    expect(interns.body.map((i) => i.name).sort()).toEqual(['Cara Legacy', 'Dina Legacy', 'Eze Legacy']);

    const units = await owner.get('/api/units');
    expect(units.body.map((u) => u.name).sort()).toEqual(['Emergency', 'ICU', 'Oncology', 'Psychiatry', 'Respiratory']);

    const activity = await owner.get('/api/activity/recent?limit=100');
    expect(JSON.stringify(activity.body)).toContain('Eze Legacy moved from Oncology to ICU');

    const settings = await owner.get('/api/settings/system');
    expect(settings.body).toEqual({ allow_reassignment: true, auto_log_activity: true });

    const eze = await owner.get(`/api/interns/${ids.eze}`);
    expect(eze.status).toBe(200);

    // Reading through the app does not alter previously completed history.
    const completedAfter = await db.collection('rotations')
      .find({ _id: { $in: completedBefore.map((r) => r._id) } }).sort({ _id: 1 }).toArray();
    expect(withoutOrg(completedAfter)).toEqual(withoutOrg(completedBefore));
  });

  it('movement acceptance and reassignment keep working on migrated UNTH data', async () => {
    const ids = await seedLegacyUnth(db);
    await migrate();
    const { owner } = await unthOwner(ids);

    const accept = await owner.post(`/api/rotations/${ids.cara}/accept-movement`);
    expect(accept.status).toBe(200);
    const caraActive = await db.collection('rotations').findOne({ _id: ids.caraActive });
    const caraNext = await db.collection('rotations').findOne({ _id: ids.caraNext });
    const cara = await db.collection('interns').findOne({ _id: ids.cara });
    expect(caraActive.status).toBe('completed');
    expect(caraNext.status).toBe('active');
    expect(cara.status).toBe('active');
    expect(String(cara.currentUnit)).toBe(String(ids.psychiatry));

    const rejected = await owner.post(`/api/rotations/${ids.dina}/reassign-next`, { newUnitId: String(ids.icu) });
    expect(rejected.status).toBe(400);
    const reassign = await owner.post(`/api/rotations/${ids.dina}/reassign-next`, { newUnitId: String(ids.emergency) });
    expect(reassign.status).toBe(200);
    // Reassign moves the intern into the chosen unit immediately.
    const dina = await db.collection('interns').findOne({ _id: ids.dina });
    expect(dina.status).toBe('active');
    expect(String(dina.currentUnit)).toBe(String(ids.emergency));
    expect((await db.collection('rotations').findOne({ _id: ids.dinaActive })).status).toBe('completed');
    expect((await db.collection('rotations').findOne({ _id: ids.dinaCompleted })).status).toBe('completed');

    // Movement Queue data source: the moved intern has no pending movement any more.
    const preview = await owner.get(`/api/interns/${ids.dina}/movement-preview`);
    expect(preview.status).toBe(404);
    expect(preview.body.error).toBe('No next rotation available');

    // New activity is recorded inside UNTH's workspace.
    const newLogs = await db.collection('activitylogs').find({ organizationId: { $exists: false } }).toArray();
    expect(newLogs).toEqual([]);
  });

  it('other hospitals cannot access UNTH records, and can reuse UNTH unit names', async () => {
    const ids = await seedLegacyUnth(db);
    await migrate();
    const { client: other } = await registerHospital(app, 'Other');

    const interns = await other.get('/api/interns');
    expect(interns.body).toEqual([]);
    expect((await other.get(`/api/interns/${ids.cara}`)).status).toBe(404);
    expect((await other.get(`/api/units/${ids.oncology}`)).status).toBe(404);
    expect((await other.post(`/api/rotations/${ids.cara}/accept-movement`)).status).not.toBe(200);
    expect(JSON.stringify((await other.get('/api/activity/recent?limit=100')).body)).not.toContain('Legacy');
    expect((await other.get('/api/dashboard')).body.totalInterns).toBe(0);

    // Legacy global unique index was replaced, so names are unique per hospital only.
    expect((await other.post('/api/units', { name: 'Oncology', durationDays: 20 })).status).toBe(201);

    // With another hospital's data present, rollback refuses and points at the backup.
    await expect(rollbackMigration(db, { slug: 'unth' })).rejects.toThrow(/Restore from backup/);
  });

  it('rolls back the ownership assignment when no other hospital has data yet', async () => {
    await seedLegacyUnth(db);
    const before = await snapshot(db);
    await migrate();

    const result = await rollbackMigration(db, { slug: 'unth' });
    expect(result.unassigned.interns).toBe(3);
    expect(await snapshot(db)).toEqual(before);
    const unitIndexes = await db.collection('units').indexes();
    expect(unitIndexes.find((ix) => JSON.stringify(ix.key) === '{"name":1}').unique).toBe(true);
  });
});
