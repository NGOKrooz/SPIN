const mongoose = require('mongoose');
const request = require('supertest');

const Intern = require('../models/Intern');
const Unit = require('../models/Unit');
const Rotation = require('../models/Rotation');
const Membership = require('../models/Membership');
const Invitation = require('../models/Invitation');
const { runWithTenant, runWithoutTenantScope, TenantContextError } = require('../tenancy/tenantContext');
const {
  startDatabase,
  stopDatabase,
  resetDatabase,
  buildApp,
  registerHospital,
  lastEmailTo,
  tokenFromEmail,
  Client,
} = require('../test-support/authHelpers');

jest.setTimeout(180000);

const idOf = (body) => String(body.id || body._id || (body.unit && (body.unit.id || body.unit._id)));

async function setUpHospital(app, label, internName) {
  const { client, session } = await registerHospital(app, label);
  const unitA = await client.post('/api/units', { name: 'Cardiology', durationDays: 20 });
  const unitB = await client.post('/api/units', { name: 'Neurology', durationDays: 20 });
  expect(unitA.status).toBe(201);
  expect(unitB.status).toBe(201);
  const intern = await client.post('/api/interns', {
    name: internName,
    gender: 'Female',
    batch: 'A',
    startDate: new Date().toISOString().slice(0, 10),
  });
  expect(intern.status).toBe(201);
  const internId = idOf(intern.body);
  const rotation = await runWithoutTenantScope('test lookup', () => Rotation.findOne({ intern: internId }).lean());
  return {
    client,
    orgId: session.organization.id,
    unitIds: [idOf(unitA.body), idOf(unitB.body)],
    internId,
    rotationId: String(rotation._id),
  };
}

describe('multi-hospital data isolation', () => {
  let server;
  let app;
  let A;
  let B;

  beforeAll(async () => {
    server = await startDatabase();
    app = buildApp();
  });

  beforeEach(async () => {
    A = await setUpHospital(app, 'Alpha', 'Alice Alpha');
    B = await setUpHospital(app, 'Bravo', 'Bola Bravo');
  });

  afterEach(resetDatabase);

  afterAll(async () => {
    await stopDatabase(server);
  });

  it('each hospital sees only its own interns', async () => {
    const aList = await A.client.get('/api/interns');
    const bList = await B.client.get('/api/interns');
    expect(aList.body.map((i) => i.name)).toEqual(['Alice Alpha']);
    expect(bList.body.map((i) => i.name)).toEqual(['Bola Bravo']);
  });

  it('hospital A cannot read, update or delete hospital B\'s intern by id', async () => {
    expect((await A.client.get(`/api/interns/${B.internId}`)).status).toBe(404);
    for (const sub of ['schedule', 'movement-preview', 'eligible-reassign-units']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await A.client.get(`/api/interns/${B.internId}/${sub}`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('Bola');
    }

    const update = await A.client.put(`/api/interns/${B.internId}`, {
      name: 'Hijacked', gender: 'Male', batch: 'B', startDate: '2026-01-01',
    });
    expect(update.status).toBe(404);

    const del = await A.client.delete(`/api/interns/${B.internId}`);
    expect(del.status).toBe(404);

    for (const action of ['extend', 'remove-extension', 'reassign']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await A.client.post(`/api/interns/${B.internId}/${action}`, { days: 5, unitId: A.unitIds[1], reason: 'x' });
      expect(res.status).toBe(404);
    }

    const stored = await runWithTenant(B.orgId, () => Intern.findById(B.internId).lean());
    expect(stored.name).toBe('Bola Bravo');
    expect(stored.manualExtensionDays || 0).toBe(0);
  });

  it('hospital A cannot read or modify hospital B\'s rotations', async () => {
    // (The unfiltered GET /api/rotations list has a pre-existing populate bug and
    // returns 500 regardless of tenancy; the current/upcoming feeds are used here.)
    const current = await A.client.get('/api/rotations/current');
    expect(current.status).toBe(200);
    expect(JSON.stringify(current.body)).toContain(A.rotationId);
    expect(JSON.stringify(current.body)).not.toContain(B.rotationId);
    expect(JSON.stringify(current.body)).not.toContain('Bola');

    const upcoming = await A.client.get('/api/rotations/upcoming');
    expect(upcoming.status).toBe(200);
    expect(JSON.stringify(upcoming.body)).not.toContain(B.rotationId);

    const schedule = await A.client.get(`/api/interns/${A.internId}/schedule`);
    expect(schedule.status).toBe(200);
    expect(JSON.stringify(schedule.body)).not.toContain(B.rotationId);

    expect((await A.client.put(`/api/rotations/${B.rotationId}`, { endDate: '2030-01-01' })).status).toBe(404);
    expect((await A.client.delete(`/api/rotations/${B.rotationId}`)).status).toBe(404);

    // Movement confirmation endpoints cannot act on another hospital's intern.
    expect((await A.client.post(`/api/rotations/${B.internId}/accept-movement`)).status).not.toBe(200);
    expect((await A.client.post(`/api/rotations/${B.internId}/reassign-next`, { newUnitId: B.unitIds[1] })).status).not.toBe(200);

    // Creating a rotation that references another hospital's intern or unit is rejected.
    const crossCreate = await A.client.post('/api/rotations', {
      internId: B.internId, unitId: A.unitIds[0], startDate: '2026-01-01', endDate: '2026-01-20',
    });
    expect(crossCreate.status).toBe(404);
    const crossUnit = await A.client.post('/api/rotations', {
      internId: A.internId, unitId: B.unitIds[0], startDate: '2026-01-01', endDate: '2026-01-20',
    });
    expect(crossUnit.status).toBe(404);
    expect((await A.client.put(`/api/rotations/${A.rotationId}`, { unit: B.unitIds[0] })).status).toBe(404);

    const stored = await runWithTenant(B.orgId, () => Rotation.findById(B.rotationId).lean());
    expect(stored).toBeTruthy();
    expect(String(stored.endDate)).not.toContain('2030');
  });

  it('hospital A cannot read or modify hospital B\'s units', async () => {
    const aUnits = await A.client.get('/api/units');
    const aIds = aUnits.body.map((u) => String(u.id || u._id));
    expect(aIds.sort()).toEqual([...A.unitIds].sort());

    expect((await A.client.get(`/api/units/${B.unitIds[0]}`)).status).toBe(404);
    expect((await A.client.put(`/api/units/${B.unitIds[0]}`, { name: 'Hijacked', durationDays: 5 })).status).toBe(404);
    expect((await A.client.delete(`/api/units/${B.unitIds[0]}`)).status).toBe(404);
    expect([...(await A.client.get(`/api/units/${B.unitIds[0]}/completed-interns`)).body.interns || []]).toEqual([]);

    // Bulk reorder with foreign ids does not touch hospital B's units.
    await A.client.put('/api/units/reorder', B.unitIds.map((id, i) => ({ id, orderIndex: 50 + i })));
    const bUnits = await runWithTenant(B.orgId, () => Unit.find({}).lean());
    expect(bUnits.map((u) => u.name).sort()).toEqual(['Cardiology', 'Neurology']);
    bUnits.forEach((u) => expect(u.order).toBeLessThan(50));

    // Same unit names are allowed in different hospitals (per-organization uniqueness).
    expect(bUnits.map((u) => u.name)).toContain('Cardiology');
  });

  it('hospital A cannot see hospital B\'s activity logs, dashboard statistics or history', async () => {
    const activity = await A.client.get('/api/activity/recent?limit=100');
    expect(activity.status).toBe(200);
    expect(JSON.stringify(activity.body)).not.toContain('Bola');
    expect(JSON.stringify(activity.body)).toContain('Alice');

    const dashboard = await A.client.get('/api/dashboard');
    expect(dashboard.status).toBe(200);
    expect(dashboard.body.totalInterns).toBe(1);
    expect(dashboard.body.totalUnits).toBe(2);
    expect(JSON.stringify(dashboard.body)).not.toContain('Bola');

    const stats = await A.client.get('/api/dashboard/stats');
    expect(stats.body.data.totalInterns).toBe(1);

    const spun = await A.client.get('/api/spun');
    expect(JSON.stringify(spun.body)).not.toContain('Bola');

    // Clearing activity in A leaves B's activity intact.
    expect((await A.client.delete('/api/activity/clear')).status).toBe(200);
    const bActivity = await B.client.get('/api/activity/recent?limit=100');
    expect(JSON.stringify(bActivity.body)).toContain('Bola');
  });

  it('hospital A cannot touch hospital B\'s patients', async () => {
    const bPatient = await B.client.post('/api/patients', { name: 'Patient Bravo', unitId: B.unitIds[0] });
    expect(bPatient.status).toBe(201);
    const patientId = idOf(bPatient.body);

    const aPatients = await A.client.get('/api/patients');
    expect(JSON.stringify(aPatients.body)).not.toContain('Patient Bravo');
    expect((await A.client.put(`/api/patients/${patientId}`, { name: 'Hijacked' })).status).toBe(404);
    expect((await A.client.post(`/api/patients/${patientId}/reassign`, { unitId: A.unitIds[0] })).status).toBe(404);
    expect((await A.client.delete(`/api/patients/${patientId}`)).status).toBe(404);
    // Creating a patient in another hospital's unit is rejected.
    expect((await A.client.post('/api/patients', { name: 'Sneaky', unitId: B.unitIds[0] })).status).toBe(404);
  });

  it('a client-supplied organizationId never changes the organization scope', async () => {
    const created = await A.client.post('/api/interns', {
      name: 'Smuggled Intern',
      gender: 'Male',
      batch: 'B',
      startDate: new Date().toISOString().slice(0, 10),
      organizationId: B.orgId,
    });
    expect(created.status).toBe(201);
    const stored = await runWithoutTenantScope('test lookup', () => Intern.findOne({ name: 'Smuggled Intern' }).lean());
    expect(String(stored.organizationId)).toBe(A.orgId);

    const filtered = await A.client.get(`/api/interns?organizationId=${B.orgId}`);
    expect(filtered.body.map((i) => i.name)).not.toContain('Bola Bravo');

    const switched = await A.client.post('/api/auth/switch-organization', { organizationId: B.orgId });
    expect(switched.status).toBe(403);

    const orgPatch = await A.client.patch('/api/organizations/current', { _id: B.orgId, organizationId: B.orgId, name: 'Alpha Renamed' });
    expect(orgPatch.status).toBe(200);
    expect(orgPatch.body.organization.id).toBe(A.orgId);

    const bMe = await B.client.me();
    expect(bMe.body.organization.name).toBe('Bravo General Hospital');
  });

  it('rejects cross-organization invitations and membership tampering', async () => {
    // Inviting while naming hospital B in the body still invites into hospital A only.
    const invite = await A.client.post('/api/organizations/current/invitations', {
      email: 'staff@elsewhere.example', role: 'admin', organization: B.orgId, organizationId: B.orgId,
    });
    expect(invite.status).toBe(201);
    const stored = await Invitation.findOne({ email: 'staff@elsewhere.example' }).lean();
    expect(String(stored.organization)).toBe(A.orgId);

    const staff = new Client(app);
    const accepted = staff.remember(await staff.agent.post('/api/invitations/accept').send({
      token: tokenFromEmail(lastEmailTo('staff@elsewhere.example')),
      fullName: 'Staff', password: 'Staff-pass-123', passwordConfirm: 'Staff-pass-123',
    }));
    expect(accepted.body.organization.id).toBe(A.orgId);
    expect(accepted.body.memberships).toHaveLength(1);

    // Hospital A cannot manage hospital B's memberships or invitations.
    const bOwnerMembership = await Membership.findOne({ organization: B.orgId }).lean();
    const patch = await A.client.patch(`/api/organizations/current/members/${bOwnerMembership._id}`, { role: 'viewer' });
    expect(patch.status).toBe(404);
    expect((await Membership.findById(bOwnerMembership._id).lean()).role).toBe('owner');

    await B.client.post('/api/organizations/current/invitations', { email: 'b-staff@bravo.example', role: 'viewer' });
    const bInvite = await Invitation.findOne({ email: 'b-staff@bravo.example' }).lean();
    expect((await A.client.delete(`/api/organizations/current/invitations/${bInvite._id}`)).status).toBe(404);

    const bMembers = await A.client.get('/api/organizations/current/members');
    expect(JSON.stringify(bMembers.body)).not.toContain('bravo.example');
  });

  it('rejects privilege escalation through ordinary API requests', async () => {
    await A.client.post('/api/organizations/current/invitations', { email: 'mgr@alpha.example', role: 'rotation_manager' });
    const mgr = new Client(app);
    mgr.remember(await mgr.agent.post('/api/invitations/accept').send({
      token: tokenFromEmail(lastEmailTo('mgr@alpha.example')),
      fullName: 'Manager', password: 'Manager-pass-123', passwordConfirm: 'Manager-pass-123',
    }));

    expect((await mgr.post('/api/organizations/current/invitations', { email: 'x@alpha.example', role: 'viewer' })).status).toBe(403);
    expect((await mgr.get('/api/organizations/current/members')).status).toBe(403);
    expect((await mgr.patch('/api/organizations/current', { name: 'Mine now' })).status).toBe(403);
    expect((await mgr.post('/api/interns', { name: 'X Y', gender: 'Male', batch: 'A', startDate: '2026-01-01' })).status).toBe(403);
    expect((await mgr.delete('/api/activity/clear')).status).toBe(403);
    // Rotation managers can confirm movements (permission check passes; intern state decides the outcome).
    expect((await mgr.post(`/api/rotations/${A.internId}/accept-movement`)).status).not.toBe(403);

    // There is no API path to the platform administrator flag.
    const me = await mgr.me();
    expect(me.body.user.isPlatformAdmin).toBe(false);
  });
});

describe('tenant plugin guarantees', () => {
  let server;
  const orgA = new mongoose.Types.ObjectId();
  const orgB = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    server = await startDatabase();
  });

  afterEach(resetDatabase);

  afterAll(async () => {
    await stopDatabase(server);
  });

  it('refuses tenant queries that run without an organization context', async () => {
    await expect(Intern.find({})).rejects.toBeInstanceOf(TenantContextError);
    await expect(Unit.create({ name: 'X', order: 1 })).rejects.toBeInstanceOf(TenantContextError);
    await expect(Rotation.aggregate([{ $match: {} }])).rejects.toBeInstanceOf(TenantContextError);
    await expect(Intern.estimatedDocumentCount()).rejects.toBeInstanceOf(TenantContextError);
  });

  it('scopes reads, updates, deletes, aggregates and bulk writes to the active organization', async () => {
    const aUnit = await runWithTenant(orgA, () => Unit.create({ name: 'Shared Name', order: 1 }));
    const bUnit = await runWithTenant(orgB, () => Unit.create({ name: 'Shared Name', order: 1 }));

    await runWithTenant(orgA, async () => {
      expect(await Unit.findById(bUnit._id)).toBeNull();
      expect(await Unit.countDocuments()).toBe(1);
      expect((await Unit.updateMany({}, { $set: { order: 9, organizationId: orgB } })).modifiedCount).toBe(1);
      expect((await Unit.deleteOne({ _id: bUnit._id })).deletedCount).toBe(0);
      expect(await Unit.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }])).toEqual([{ _id: null, n: 1 }]);
      await Unit.bulkWrite([{ updateOne: { filter: { _id: bUnit._id }, update: { $set: { order: 99 } } } }]);
      await expect(Unit.aggregate([{ $lookup: { from: 'interns', localField: '_id', foreignField: 'currentUnit', as: 'x' } }]))
        .rejects.toBeInstanceOf(TenantContextError);
      await expect(Unit.insertMany([{ name: 'Foreign', order: 2, organizationId: orgB }])).rejects.toBeInstanceOf(TenantContextError);
    });

    const [a, b] = await runWithoutTenantScope('test verification', () => Promise.all([
      Unit.findById(aUnit._id).lean(),
      Unit.findById(bUnit._id).lean(),
    ]));
    expect(String(a.organizationId)).toBe(String(orgA)); // update could not move it
    expect(a.order).toBe(9);
    expect(b.order).toBe(1);
  });

  it('populate only resolves references inside the same organization', async () => {
    const bUnit = await runWithTenant(orgB, () => Unit.create({ name: 'Foreign Unit', order: 1 }));
    const intern = await runWithTenant(orgA, () => Intern.create({
      name: 'Pointer', gender: 'Male', batch: 'A', startDate: new Date(), currentUnit: bUnit._id,
    }));
    const populated = await runWithTenant(orgA, () => Intern.findById(intern._id).populate('currentUnit'));
    expect(populated.currentUnit).toBeNull();
  });

  it('unauthenticated requests never reach tenant data', async () => {
    const app = buildApp();
    for (const path of ['/api/interns', '/api/units', '/api/rotations', '/api/activity/recent', '/api/dashboard', '/api/settings/system', '/api/patients', '/api/spun']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await request(app).get(path)).status).toBe(401);
    }
  });
});
