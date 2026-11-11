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
const isoDaysAgo = (n) => addDays(today(), -n).toISOString().slice(0, 10);

// Feed reads made by the dashboard and Recent Updates: must be pure reads.
const FEED_PATHS = [
  '/api/activity/recent?limit=50', '/api/activity', '/api/activities',
  '/api/dashboard', '/api/dashboard/stats', '/api/dashboard/recent',
  '/api/rotations/current', '/api/rotations/upcoming', '/api/spun',
];

// Intern reads behind the Movement Queue and intern dashboards. These run the
// engine's pending-detection bookkeeping, which must never move anyone.
const INTERN_PATHS = (internId) => [
  '/api/interns', `/api/interns/${internId}`, `/api/interns/${internId}/movement-preview`,
  `/api/interns/${internId}/schedule`, `/api/interns/${internId}/eligible-reassign-units`,
];

// The parts of rotation/intern state that define where an intern is.
async function movementState(orgId) {
  const { rotations, interns } = await snapshot(orgId);
  return {
    rotations: rotations.map((r) => ({
      id: String(r._id), intern: String(r.intern), unit: String(r.unit), status: r.status,
      workflowState: r.workflowState || null, startDate: r.startDate, endDate: r.endDate,
    })),
    interns: interns.map((i) => ({ id: String(i._id), status: i.status, currentUnit: String(i.currentUnit) })),
  };
}

async function addUnits(client, names, durationDays = 7) {
  const ids = {};
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    const res = await client.post('/api/units', { name, durationDays });
    expect(res.status).toBe(201);
    ids[name] = String(res.body.unit._id || res.body.unit.id);
  }
  return ids;
}

// A 7-day first rotation that started 10 days ago is overdue on creation.
async function addOverdueIntern(client, name) {
  const res = await client.post('/api/interns', { name, gender: 'Female', batch: 'A', startDate: isoDaysAgo(10) });
  expect(res.status).toBe(201);
  return String(res.body.id || res.body._id);
}

// Raw database state for one hospital (bypasses the app and its hooks).
async function snapshot(orgId) {
  const db = mongoose.connection.db;
  const filter = { organizationId: new ObjectId(orgId) };
  const rotations = await db.collection('rotations').find(filter).sort({ _id: 1 }).toArray();
  const interns = (await db.collection('interns').find(filter).sort({ _id: 1 }).toArray())
    .map(({ updatedAt, ...rest }) => rest);
  return { rotations, interns };
}

async function rotationsOf(orgId, internId) {
  return runWithTenant(orgId, () => Rotation.find({ intern: internId }).sort({ startDate: 1, createdAt: 1 }).lean());
}

async function internOf(orgId, internId) {
  return runWithTenant(orgId, () => Intern.findById(internId).lean());
}

const byStatus = (rotations, status) => rotations.filter((r) => r.status === status);

describe('movement confirmation workflow', () => {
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

  async function hospitalWithOverdueIntern(label = 'Alpha') {
    const { client, session } = await registerHospital(app, label);
    const units = await addUnits(client, ['Cardio', 'Neuro', 'Ortho']);
    const internId = await addOverdueIntern(client, `${label} Overdue`);
    return { client, orgId: session.organization.id, units, internId, ownerName: session.user.fullName };
  }

  it('keeps an overdue intern with remaining units pending, with the next unit only staged', async () => {
    const { client, orgId, internId } = await hospitalWithOverdueIntern();

    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const list = await client.get('/api/interns');
      expect(list.status).toBe(200);
      expect(list.body.find((x) => String(x.id || x._id) === internId).status).toBe('pending');
    }

    const rotations = await rotationsOf(orgId, internId);
    expect(byStatus(rotations, 'active')).toHaveLength(1);
    expect(byStatus(rotations, 'active')[0].workflowState).toBe('pending_confirmation');
    expect(startOfDay(byStatus(rotations, 'active')[0].endDate) < today()).toBe(true);
    expect(byStatus(rotations, 'awaiting_confirmation')).toHaveLength(1);
    expect(byStatus(rotations, 'completed')).toHaveLength(0);
  });

  it('reading the activity feed before anything else does not complete or start rotations', async () => {
    const { client, orgId, internId } = await hospitalWithOverdueIntern();
    const before = await snapshot(orgId);

    const feed = await client.get('/api/activity/recent?limit=50');
    expect(feed.status).toBe(200);

    expect(await snapshot(orgId)).toEqual(before);
    expect((await internOf(orgId, internId)).status).toBe('pending');
  });

  it('dashboard, activity and rotation feed reads never change any rotation or intern record', async () => {
    const { client, orgId } = await hospitalWithOverdueIntern();
    await client.get('/api/interns');
    const before = await snapshot(orgId);

    for (let round = 0; round < 3; round += 1) {
      for (const path of FEED_PATHS) {
        // eslint-disable-next-line no-await-in-loop
        expect((await client.get(path)).status).toBe(200);
      }
    }

    expect(await snapshot(orgId)).toEqual(before);
  });

  it('repeated Movement Queue and intern reads never move an intern or change rotation status', async () => {
    const { client, orgId, internId } = await hospitalWithOverdueIntern();
    await client.get('/api/interns');
    const before = await movementState(orgId);

    for (let round = 0; round < 3; round += 1) {
      for (const path of [...FEED_PATHS, ...INTERN_PATHS(internId)]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await client.get(path)).status).toBe(200);
      }
    }

    expect(await movementState(orgId)).toEqual(before);
  });

  // Formerly an expected failure: every intern read re-added the overdue days.
  // Fixed by deriving the manual/automatic split from the rotation's dates
  // (see extensionInflation.test.js for the detailed cases).
  it('repeated intern reads do not inflate overdue extension counters', async () => {
    const { client, orgId, internId } = await hospitalWithOverdueIntern();
    await client.get('/api/interns');
    const before = await snapshot(orgId);
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await client.get(`/api/interns/${internId}`);
    }
    expect(await snapshot(orgId)).toEqual(before);
  });

  it('does not start a queued upcoming rotation by date while the current one awaits confirmation', async () => {
    const { client, orgId } = await registerHospital(app, 'Alpha').then(({ client: c, session }) => ({ client: c, orgId: session.organization.id }));
    const { internId, upcomingId } = await runWithTenant(orgId, async () => {
      const [cardio, neuro] = await Unit.create([{ name: 'Cardio', order: 1, durationDays: 7 }, { name: 'Neuro', order: 2, durationDays: 7 }]);
      const intern = await Intern.create({ name: 'Queued Upcoming', gender: 'Male', batch: 'B', status: 'active', startDate: addDays(today(), -10), currentUnit: cardio._id });
      await Rotation.create({ intern: intern._id, unit: cardio._id, startDate: addDays(today(), -10), endDate: addDays(today(), -4), duration: 7, baseDuration: 7, status: 'active' });
      // Planned next rotation whose dates already cover today.
      const upcoming = await Rotation.create({ intern: intern._id, unit: neuro._id, startDate: addDays(today(), -3), endDate: addDays(today(), 3), duration: 7, baseDuration: 7, status: 'upcoming' });
      return { internId: String(intern._id), upcomingId: String(upcoming._id) };
    });

    for (let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await client.get('/api/interns');
      // eslint-disable-next-line no-await-in-loop
      await client.get('/api/activity/recent');
    }

    const rotations = await rotationsOf(orgId, internId);
    expect(rotations.find((r) => String(r._id) === upcomingId).status).toBe('upcoming');
    expect(byStatus(rotations, 'active')).toHaveLength(1);
    expect((await internOf(orgId, internId)).status).toBe('pending');
  });

  it('accept completes the current rotation, activates the staged unit and records the administrator', async () => {
    const { client, orgId, internId, ownerName } = await hospitalWithOverdueIntern();
    const before = await rotationsOf(orgId, internId);
    const current = byStatus(before, 'active')[0];
    const staged = byStatus(before, 'awaiting_confirmation')[0];

    const res = await client.post(`/api/rotations/${internId}/accept-movement`);
    expect(res.status).toBe(200);

    const after = await rotationsOf(orgId, internId);
    const nowActive = byStatus(after, 'active');
    expect(nowActive).toHaveLength(1);
    expect(String(nowActive[0]._id)).toBe(String(staged._id));
    expect(String(nowActive[0].unit)).toBe(String(staged.unit));
    expect(startOfDay(nowActive[0].startDate).getTime()).toBe(today().getTime());
    expect(after.find((r) => String(r._id) === String(current._id)).status).toBe('completed');
    expect(byStatus(after, 'awaiting_confirmation')).toHaveLength(0);

    const intern = await internOf(orgId, internId);
    expect(intern.status).toBe('active');
    expect(String(intern.currentUnit)).toBe(String(staged.unit));

    const feed = await client.get('/api/activity/recent?limit=50');
    const entry = feed.body.find((a) => a.type === 'movement_accepted');
    expect(entry).toBeTruthy();
    expect(entry.message).toContain(`accepted by ${ownerName}`);
    expect(entry.metadata).toMatchObject({ internId, actorName: ownerName });
  });

  it('reassign validates eligibility, activates the chosen unit and records the administrator', async () => {
    const { client, orgId, internId, units, ownerName } = await hospitalWithOverdueIntern();
    const before = await rotationsOf(orgId, internId);
    const current = byStatus(before, 'active')[0];
    const staged = byStatus(before, 'awaiting_confirmation')[0];
    const chosen = Object.values(units).find((id) => id !== String(current.unit) && id !== String(staged.unit));

    const ineligible = await client.post(`/api/rotations/${internId}/reassign-next`, { newUnitId: String(current.unit) });
    expect(ineligible.status).toBe(400);
    expect(await rotationsOf(orgId, internId)).toEqual(before);

    const res = await client.post(`/api/rotations/${internId}/reassign-next`, { newUnitId: chosen });
    expect(res.status).toBe(200);

    const after = await rotationsOf(orgId, internId);
    const nowActive = byStatus(after, 'active');
    expect(nowActive).toHaveLength(1);
    expect(String(nowActive[0].unit)).toBe(chosen);
    expect(after.find((r) => String(r._id) === String(current._id)).status).toBe('completed');
    expect(byStatus(after, 'awaiting_confirmation')).toHaveLength(0);
    expect(after).toHaveLength(before.length);

    const intern = await internOf(orgId, internId);
    expect(intern.status).toBe('active');
    expect(String(intern.currentUnit)).toBe(chosen);

    const feed = await client.get('/api/activity/recent?limit=50');
    const entry = feed.body.find((a) => a.type === 'unit_reassigned');
    expect(entry.message).toContain(`by ${ownerName}`);
    expect(entry.metadata).toMatchObject({ internId, actorName: ownerName });
  });

  it('repeated or concurrent acceptance never creates a second active rotation', async () => {
    const { client, orgId, internId } = await hospitalWithOverdueIntern();
    const overdueDays = byStatus(await rotationsOf(orgId, internId), 'active')[0].extensionDays;

    const results = await Promise.all([1, 2, 3].map(() => client.post(`/api/rotations/${internId}/accept-movement`)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    statuses.filter((s) => s !== 200).forEach((s) => expect(s).toBe(409));

    const again = await client.post(`/api/rotations/${internId}/accept-movement`);
    expect(again.status).toBe(409);

    const rotations = await rotationsOf(orgId, internId);
    expect(byStatus(rotations, 'active')).toHaveLength(1);
    expect(byStatus(rotations, 'completed')).toHaveLength(1);
    expect((await internOf(orgId, internId)).totalExtensionDays).toBe(overdueDays);
  });

  it('preserves earlier rotation history when a movement is accepted', async () => {
    const { client, session } = await registerHospital(app, 'Alpha');
    const orgId = session.organization.id;
    const { internId, historyId } = await runWithTenant(orgId, async () => {
      const [a, b, c] = await Unit.create([{ name: 'A', order: 1, durationDays: 7 }, { name: 'B', order: 2, durationDays: 7 }, { name: 'C', order: 3, durationDays: 7 }]);
      const intern = await Intern.create({ name: 'History', gender: 'Male', batch: 'A', status: 'pending', startDate: addDays(today(), -20), currentUnit: b._id });
      const done = await Rotation.create({ intern: intern._id, unit: a._id, startDate: addDays(today(), -20), endDate: addDays(today(), -14), duration: 7, baseDuration: 7, status: 'completed', extensionDays: 2 });
      await Rotation.create({ intern: intern._id, unit: b._id, startDate: addDays(today(), -13), endDate: addDays(today(), -7), duration: 7, baseDuration: 7, status: 'active', workflowState: 'pending_confirmation' });
      await Rotation.create({ intern: intern._id, unit: c._id, startDate: addDays(today(), -6), endDate: today(), duration: 7, baseDuration: 7, status: 'awaiting_confirmation' });
      return { internId: String(intern._id), historyId: String(done._id) };
    });
    const historyBefore = (await rotationsOf(orgId, internId)).find((r) => String(r._id) === historyId);

    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);

    const historyAfter = (await rotationsOf(orgId, internId)).find((r) => String(r._id) === historyId);
    expect(historyAfter).toEqual(historyBefore);
  });

  it('assigns no further rotations to an intern who has completed every unit', async () => {
    const { client, session } = await registerHospital(app, 'Alpha');
    const orgId = session.organization.id;
    const { doneId, lastId } = await runWithTenant(orgId, async () => {
      const [a, b] = await Unit.create([{ name: 'A', order: 1, durationDays: 7 }, { name: 'B', order: 2, durationDays: 7 }]);
      const done = await Intern.create({ name: 'All Done', gender: 'Male', batch: 'A', status: 'completed', startDate: addDays(today(), -30), currentUnit: null });
      await Rotation.create({ intern: done._id, unit: a._id, startDate: addDays(today(), -30), endDate: addDays(today(), -24), duration: 7, status: 'completed' });
      await Rotation.create({ intern: done._id, unit: b._id, startDate: addDays(today(), -23), endDate: addDays(today(), -17), duration: 7, status: 'completed' });
      // Overdue in the last remaining unit: nothing left to stage.
      const last = await Intern.create({ name: 'Last Unit', gender: 'Female', batch: 'B', status: 'active', startDate: addDays(today(), -20), currentUnit: b._id });
      await Rotation.create({ intern: last._id, unit: a._id, startDate: addDays(today(), -20), endDate: addDays(today(), -14), duration: 7, status: 'completed' });
      await Rotation.create({ intern: last._id, unit: b._id, startDate: addDays(today(), -13), endDate: addDays(today(), -7), duration: 7, status: 'active' });
      return { doneId: String(done._id), lastId: String(last._id) };
    });

    for (const path of ['/api/interns', '/api/activity/recent', `/api/interns/${doneId}`, `/api/interns/${lastId}/schedule`]) {
      // eslint-disable-next-line no-await-in-loop
      await client.get(path);
    }

    const done = await rotationsOf(orgId, doneId);
    expect(done).toHaveLength(2);
    expect(byStatus(done, 'completed')).toHaveLength(2);
    expect((await internOf(orgId, doneId)).status).toBe('completed');

    const last = await rotationsOf(orgId, lastId);
    expect(last).toHaveLength(2);
    expect(byStatus(last, 'awaiting_confirmation')).toHaveLength(0);
    expect((await client.post(`/api/rotations/${lastId}/accept-movement`)).status).toBe(409);
    expect(await rotationsOf(orgId, lastId)).toHaveLength(2);
  });

  it('hospital Alpha cannot see, accept or reassign hospital Beta\'s movements', async () => {
    const alpha = await hospitalWithOverdueIntern('Alpha');
    const beta = await hospitalWithOverdueIntern('Beta');
    await beta.client.get('/api/interns');
    const betaBefore = await snapshot(beta.orgId);

    const queue = await alpha.client.get('/api/interns');
    expect(queue.body.map((i) => i.name)).toEqual(['Alpha Overdue']);

    const accept = await alpha.client.post(`/api/rotations/${beta.internId}/accept-movement`);
    expect(accept.status).toBe(404);
    const reassign = await alpha.client.post(`/api/rotations/${beta.internId}/reassign-next`, { newUnitId: Object.values(beta.units)[2] });
    expect(reassign.status).toBe(404);
    const crossUnit = await alpha.client.post(`/api/rotations/${alpha.internId}/reassign-next`, { newUnitId: Object.values(beta.units)[2] });
    expect(crossUnit.status).toBe(400);

    expect(await snapshot(beta.orgId)).toEqual(betaBefore);
    expect((await internOf(beta.orgId, beta.internId)).status).toBe('pending');
  });
});
