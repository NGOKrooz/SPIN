const mongoose = require('mongoose');
const { startOfDay, addDays } = require('date-fns');

const Intern = require('../models/Intern');
const Rotation = require('../models/Rotation');
const Unit = require('../models/Unit');
const { runWithTenant } = require('../tenancy/tenantContext');
const {
  startDatabase,
  stopDatabase,
  resetDatabase,
  buildApp,
  registerHospital,
} = require('../test-support/authHelpers');

jest.setTimeout(180000);

const { ObjectId } = mongoose.Types;
const today = () => startOfDay(new Date());

// Reads behind the dashboard, Recent Updates, the Movement Queue and the intern pages.
const READS = (internId) => [
  '/api/dashboard', '/api/dashboard/stats', '/api/activity/recent', '/api/rotations/current',
  '/api/interns', `/api/interns/${internId}`, `/api/interns/${internId}/movement-preview`,
  `/api/interns/${internId}/schedule`, `/api/interns/${internId}/eligible-reassign-units`,
];

async function readRounds(client, internId, rounds) {
  for (let round = 0; round < rounds; round += 1) {
    for (const path of READS(internId)) {
      // eslint-disable-next-line no-await-in-loop
      const res = await client.get(path);
      expect([200, 404]).toContain(res.status);
    }
  }
}

const activeRotation = (orgId, internId) => runWithTenant(orgId, () => Rotation.findOne({ intern: internId, status: 'active' }).lean());
const internDoc = (orgId, internId) => runWithTenant(orgId, () => Intern.findById(internId).lean());

// Intern whose active 7-day rotation was planned for `planned` days (7 + manual
// extension) and ended `overdue` days ago, with a staged next unit (pending).
async function seedOverdueIntern(orgId, { name = 'Overdue Intern', manual = 0, overdue = 10, storedExtensionDays } = {}) {
  return runWithTenant(orgId, async () => {
    const [a, b, c] = await Unit.create([
      { name: `${name} A`, order: 1, durationDays: 7 },
      { name: `${name} B`, order: 2, durationDays: 7 },
      { name: `${name} C`, order: 3, durationDays: 7 },
    ]);
    const planned = 7 + manual;
    const endDate = addDays(today(), -overdue);
    const startDate = addDays(endDate, -(planned - 1));
    const intern = await Intern.create({ name, gender: 'Female', batch: 'A', status: 'pending', startDate, currentUnit: a._id });
    const rotation = await Rotation.create({
      intern: intern._id, unit: a._id, startDate, endDate, baseDuration: 7, duration: planned,
      extensionDays: storedExtensionDays !== undefined ? storedExtensionDays : manual, status: 'active',
    });
    await Rotation.create({ intern: intern._id, unit: b._id, startDate: addDays(endDate, 1), endDate: addDays(endDate, 7), baseDuration: 7, duration: 7, status: 'awaiting_confirmation' });
    // As the create-intern path does: the first rotation is recorded in rotationHistory.
    await Intern.updateOne({ _id: intern._id }, { rotationHistory: [rotation._id] });
    return { internId: String(intern._id), rotationId: String(rotation._id), units: [a, b, c].map((u) => String(u._id)) };
  });
}

describe('overdue and manual extension days', () => {
  let server;
  let app;

  beforeAll(async () => {
    server = await startDatabase();
    app = buildApp();
  });

  afterEach(resetDatabase);

  afterAll(async () => {
    await stopDatabase(server);
  });

  async function hospital(label = 'Alpha') {
    const { client, session } = await registerHospital(app, label);
    return { client, orgId: session.organization.id };
  }

  it('an intern 10 days overdue stays at 10 after the reads that used to inflate it (10 -> 85 scenario)', async () => {
    const { client, orgId } = await hospital();
    const { internId } = await seedOverdueIntern(orgId, { overdue: 10 });

    await readRounds(client, internId, 3);

    const rotation = await activeRotation(orgId, internId);
    expect(rotation.extensionDays).toBe(10);
    expect(rotation.manualExtensionDays).toBe(0);
    expect(rotation.autoExtensionDays).toBe(10);
    const intern = await internDoc(orgId, internId);
    expect(intern.extensionDays).toBe(10);
    expect(intern.status).toBe('pending');
  });

  it('five consecutive dashboard / Movement Queue reads leave every extension figure unchanged', async () => {
    const { client, orgId } = await hospital();
    const { internId } = await seedOverdueIntern(orgId, { overdue: 4 });
    await client.get('/api/interns');
    const rotationBefore = await activeRotation(orgId, internId);
    const internBefore = await internDoc(orgId, internId);

    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      for (const path of ['/api/dashboard', '/api/interns', '/api/activity/recent']) await client.get(path);
    }

    const rotationAfter = await activeRotation(orgId, internId);
    const internAfter = await internDoc(orgId, internId);
    for (const field of ['extensionDays', 'manualExtensionDays', 'autoExtensionDays', 'duration', 'endDate', 'startDate']) {
      expect(rotationAfter[field]).toEqual(rotationBefore[field]);
    }
    for (const field of ['extensionDays', 'manualExtensionDays', 'autoExtensionDays', 'totalExtensionDays']) {
      expect(internAfter[field]).toEqual(internBefore[field]);
    }
  });

  it('a manual extension made through Extend stays intact across repeated reads', async () => {
    const { client, orgId } = await hospital();
    const internId = await runWithTenant(orgId, async () => {
      const units = await Unit.create([{ name: 'A', order: 1, durationDays: 7 }, { name: 'B', order: 2, durationDays: 7 }]);
      const intern = await Intern.create({ name: 'Extended', gender: 'Male', batch: 'B', status: 'active', startDate: addDays(today(), -3), currentUnit: units[0]._id });
      await Rotation.create({ intern: intern._id, unit: units[0]._id, startDate: addDays(today(), -3), endDate: addDays(today(), 3), baseDuration: 7, duration: 7, status: 'active' });
      return String(intern._id);
    });

    const extend = await client.post(`/api/interns/${internId}/extend`, { days: 5, reason: 'Sick leave' });
    expect(extend.status).toBe(200);
    const afterExtend = await activeRotation(orgId, internId);
    expect(afterExtend.extensionDays).toBe(5);
    expect(startOfDay(afterExtend.endDate).getTime()).toBe(addDays(today(), 8).getTime());

    await readRounds(client, internId, 3);

    const rotation = await activeRotation(orgId, internId);
    expect(rotation.extensionDays).toBe(5);
    expect(rotation.endDate).toEqual(afterExtend.endDate);
    expect(rotation.duration).toBe(12);
  });

  it('counts manual and automatic days together, without double counting', async () => {
    const { client, orgId } = await hospital();
    const { internId } = await seedOverdueIntern(orgId, { manual: 5, overdue: 4 });

    await readRounds(client, internId, 3);

    const rotation = await activeRotation(orgId, internId);
    expect(rotation.manualExtensionDays).toBe(5);
    expect(rotation.autoExtensionDays).toBe(4);
    expect(rotation.extensionDays).toBe(9);
    // Agrees with the date-based totals the intern list and intern dashboard display.
    const list = await client.get('/api/interns');
    expect(list.body.find((i) => String(i.id || i._id) === internId).totalExtensionDays).toBe(9);
    const view = await client.get(`/api/interns/${internId}`);
    expect(view.body.totalExtensionDays).toBe(9);
  });

  it('Accept banks the overdue days exactly once, and repeated Accepts add nothing', async () => {
    const { client, orgId } = await hospital();
    const { internId, rotationId } = await seedOverdueIntern(orgId, { overdue: 10 });
    await readRounds(client, internId, 2);

    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);
    let intern = await internDoc(orgId, internId);
    expect(intern.totalExtensionDays).toBe(10);
    const completed = await runWithTenant(orgId, () => Rotation.findById(rotationId).lean());
    expect(completed.status).toBe('completed');
    expect(completed).toMatchObject({ extensionDays: 10, manualExtensionDays: 0, autoExtensionDays: 10 });

    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(409);
    }
    await readRounds(client, internId, 2);
    intern = await internDoc(orgId, internId);
    expect(intern.totalExtensionDays).toBe(10);
    expect(await runWithTenant(orgId, () => Rotation.findById(rotationId).lean())).toEqual(completed);
  });

  it('reads after an Extend never overwrite the banked total from earlier rotations', async () => {
    const { client, orgId } = await hospital();
    const { internId } = await seedOverdueIntern(orgId, { overdue: 10 });
    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);
    expect((await internDoc(orgId, internId)).totalExtensionDays).toBe(10);

    // Extend adds its days to the bank (existing Extend behaviour).
    expect((await client.post(`/api/interns/${internId}/extend`, { days: 3, reason: 'Exam leave' })).status).toBe(200);
    expect((await internDoc(orgId, internId)).totalExtensionDays).toBe(13);

    await readRounds(client, internId, 3);

    const intern = await internDoc(orgId, internId);
    expect(intern.totalExtensionDays).toBe(13);
    expect(intern.manualExtensionDays).toBe(3);
    expect((await activeRotation(orgId, internId)).extensionDays).toBe(3);
  });

  it('Reassign banks manual + automatic days once and keeps the split on the completed rotation', async () => {
    const { client, orgId } = await hospital();
    const { internId, rotationId, units } = await seedOverdueIntern(orgId, { manual: 5, overdue: 4 });
    await readRounds(client, internId, 2);

    const res = await client.post(`/api/rotations/${internId}/reassign-next`, { newUnitId: units[2] });
    expect(res.status).toBe(200);

    expect((await internDoc(orgId, internId)).totalExtensionDays).toBe(9);
    const completed = await runWithTenant(orgId, () => Rotation.findById(rotationId).lean());
    expect(completed).toMatchObject({ status: 'completed', extensionDays: 9, manualExtensionDays: 5, autoExtensionDays: 4 });
    const now = await activeRotation(orgId, internId);
    expect(String(now.unit)).toBe(units[2]);
    expect(now.extensionDays).toBe(0);
  });

  it('one hospital cannot affect another hospital\'s extension records', async () => {
    const alpha = await hospital('Alpha');
    const beta = await hospital('Beta');
    const a = await seedOverdueIntern(alpha.orgId, { name: 'Alpha Intern', overdue: 6 });
    const b = await seedOverdueIntern(beta.orgId, { name: 'Beta Intern', manual: 2, overdue: 3 });
    await readRounds(beta.client, b.internId, 1);
    const betaBefore = await activeRotation(beta.orgId, b.internId);

    await readRounds(alpha.client, a.internId, 3);
    expect((await alpha.client.post(`/api/interns/${b.internId}/extend`, { days: 30, reason: 'x' })).status).toBe(404);
    expect((await alpha.client.post(`/api/interns/${b.internId}/remove-extension`, { days: 1 })).status).toBe(404);
    expect((await alpha.client.post(`/api/rotations/${b.internId}/accept-movement`)).status).toBe(404);
    expect((await alpha.client.post(`/api/rotations/${a.internId}/accept-movement`)).status).toBe(200);

    expect(await activeRotation(beta.orgId, b.internId)).toEqual(betaBefore);
    expect(betaBefore).toMatchObject({ extensionDays: 5, manualExtensionDays: 2, autoExtensionDays: 3 });
    expect((await internDoc(beta.orgId, b.internId)).totalExtensionDays).toBe(0);
  });

  it('the read-only audit separates inflated totals from ambiguous historical extensions without changing data', async () => {
    const { auditExtensionDays } = require('../scripts/auditExtensionDays');
    const { orgId } = await hospital();
    const db = mongoose.connection.db;
    const org = new ObjectId(orgId);
    const unitId = new ObjectId();
    await db.collection('units').insertOne({ _id: unitId, organizationId: org, name: 'A', order: 1, durationDays: 7 });
    const [inflated, excess, genuine, folded, history] = [new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId()];
    const [excessIntern, genuineIntern, foldedIntern] = [new ObjectId(), new ObjectId(), new ObjectId()];
    const day = (n) => addDays(today(), n);
    await db.collection('rotations').insertMany([
      // 10 days overdue, stored total inflated to 85.
      { _id: inflated, organizationId: org, intern: new ObjectId(), unit: unitId, startDate: day(-16), endDate: day(-10), baseDuration: 7, extensionDays: 85, status: 'active' },
      // Dates imply 20 manual days but the log (one 5-day Extend while on schedule) explains only 5.
      { _id: excess, organizationId: org, intern: excessIntern, unit: unitId, startDate: day(-5), endDate: day(21), baseDuration: 7, extensionDays: 20, status: 'active' },
      // Dates imply 5 manual days and exactly 5 were logged.
      { _id: genuine, organizationId: org, intern: genuineIntern, unit: unitId, startDate: day(-5), endDate: day(6), baseDuration: 7, extensionDays: 5, status: 'active' },
      // Extend of 5 made 3 days overdue: old route legitimately folded the 3 days in (planned 7 + 3 + 5).
      { _id: folded, organizationId: org, intern: foldedIntern, unit: unitId, startDate: day(-12), endDate: day(2), baseDuration: 7, extensionDays: 8, status: 'active' },
      // Completed 7-day rotation whose stored total says 40.
      { _id: history, organizationId: org, intern: new ObjectId(), unit: unitId, startDate: day(-40), endDate: day(-34), baseDuration: 7, extensionDays: 40, status: 'completed' },
    ]);
    await db.collection('extensionreasons').insertMany([
      { organizationId: org, intern: excessIntern, daysAdded: 5, createdAt: day(-2) },
      { organizationId: org, intern: genuineIntern, daysAdded: 5, createdAt: day(-2) },
      { organizationId: org, intern: foldedIntern, daysAdded: 5, createdAt: day(-3) },
    ]);
    const before = await db.collection('rotations').find({ organizationId: org }).sort({ _id: 1 }).toArray();

    const report = (await auditExtensionDays(db))[orgId];

    expect(report.activeStoredInflated.map((x) => x.rotationId)).toEqual([String(inflated)]);
    expect(report.activeStoredInflated[0]).toMatchObject({ stored: 85, derived: 10 });
    expect(report.manualExceedsLog.map((x) => x.rotationId)).toEqual([String(excess)]);
    expect(report.manualExceedsLog[0]).toMatchObject({ plannedLength: 27, expectedFromLog: 12, excessDays: 15 });
    expect(report.manualMatchesLog.map((x) => x.rotationId).sort()).toEqual([String(genuine), String(folded)].sort());
    expect(report.completedStoredAboveDates.map((x) => x.rotationId)).toEqual([String(history)]);
    expect(await db.collection('rotations').find({ organizationId: org }).sort({ _id: 1 }).toArray()).toEqual(before);
  });

  it('records created before the fix (no split fields, no baseDuration, inflated total) are read safely', async () => {
    const { client, orgId } = await hospital();
    const ids = await runWithTenant(orgId, async () => {
      const [a, b] = await Unit.create([{ name: 'A', order: 1, durationDays: 7 }, { name: 'B', order: 2, durationDays: 7 }]);
      const intern = await Intern.create({ name: 'Legacy', gender: 'Male', batch: 'A', status: 'pending', startDate: addDays(today(), -16), currentUnit: a._id });
      return { intern: intern._id, a: a._id, b: b._id };
    });
    // Raw insert exactly as old code stored it: no manual/auto fields, no baseDuration,
    // and an extensionDays value already inflated by earlier reads.
    const db = mongoose.connection.db;
    const org = new ObjectId(orgId);
    const startDate = addDays(today(), -16);
    const endDate = addDays(today(), -10);
    await db.collection('rotations').insertMany([
      { organizationId: org, intern: ids.intern, unit: ids.a, startDate, endDate, duration: 7, extensionDays: 85, status: 'active', workflowState: 'pending_confirmation', createdAt: new Date() },
      { organizationId: org, intern: ids.intern, unit: ids.b, startDate: addDays(endDate, 1), endDate: addDays(endDate, 7), duration: 7, extensionDays: 0, status: 'awaiting_confirmation', createdAt: new Date() },
    ]);

    await readRounds(client, String(ids.intern), 2);

    const rotation = await activeRotation(orgId, String(ids.intern));
    // Planned dates (7 days) match the unit's base duration: no manual extension;
    // 10 days past the planned end. Dates themselves are never rewritten.
    expect(rotation).toMatchObject({ manualExtensionDays: 0, autoExtensionDays: 10, extensionDays: 10 });
    expect(rotation.startDate).toEqual(startDate);
    expect(rotation.endDate).toEqual(endDate);
    expect(rotation.baseDuration).toBeUndefined();
  });
});
