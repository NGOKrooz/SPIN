const mongoose = require('mongoose');
const { startOfDay, addDays } = require('date-fns');

const Intern = require('../models/Intern');
const Rotation = require('../models/Rotation');
const Unit = require('../models/Unit');
const ExtensionReason = require('../models/ExtensionReason');
const { runWithTenant } = require('../tenancy/tenantContext');
const {
  startDatabase,
  stopDatabase,
  resetDatabase,
  buildApp,
  registerHospital,
} = require('../test-support/authHelpers');

jest.setTimeout(180000);

const today = () => startOfDay(new Date());
const READS = (id) => ['/api/interns', `/api/interns/${id}`, `/api/interns/${id}/movement-preview`, '/api/dashboard', '/api/activity/recent'];

// Accounting rule under test:
//  - manual extension days are banked once, when Extend approves them
//  - everything else in a rotation's extension (automatic overdue days, and any
//    manual days that never went through Extend) is banked once at completion
//  - Remove-extension reverses manual days only, and un-banks only banked days
describe('extension accounting (banked totals)', () => {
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

  async function setup(label = 'Alpha') {
    const { client, session } = await registerHospital(app, label);
    const orgId = session.organization.id;
    const ids = await runWithTenant(orgId, async () => {
      const units = await Unit.create([
        { name: `${label} A`, order: 1, durationDays: 7 },
        { name: `${label} B`, order: 2, durationDays: 7 },
        { name: `${label} C`, order: 3, durationDays: 7 },
      ]);
      // In progress: day 4 of a 7-day rotation.
      const intern = await Intern.create({ name: `${label} Intern`, gender: 'Female', batch: 'A', status: 'active', startDate: addDays(today(), -3), currentUnit: units[0]._id });
      const rotation = await Rotation.create({ intern: intern._id, unit: units[0]._id, startDate: addDays(today(), -3), endDate: addDays(today(), 3), baseDuration: 7, duration: 7, status: 'active' });
      await Intern.updateOne({ _id: intern._id }, { rotationHistory: [rotation._id] });
      return { internId: String(intern._id), rotationId: String(rotation._id), units: units.map((u) => String(u._id)) };
    });
    return { client, orgId, ...ids };
  }

  const bank = async (orgId, internId) => (await runWithTenant(orgId, () => Intern.findById(internId).lean())).totalExtensionDays;
  const rotationOf = (orgId, rotationId) => runWithTenant(orgId, () => Rotation.findById(rotationId).lean());

  // Simulates `days` passing: moves the rotation (and its Extend log) into the past.
  async function timePasses(orgId, internId, rotationId, days) {
    await runWithTenant(orgId, async () => {
      const r = await Rotation.findById(rotationId);
      r.startDate = addDays(r.startDate, -days);
      r.endDate = addDays(r.endDate, -days);
      await r.save();
      const reasons = await ExtensionReason.find({ intern: internId });
      for (const reason of reasons) {
        reason.createdAt = addDays(reason.createdAt, -days);
        // eslint-disable-next-line no-await-in-loop
        await reason.save();
      }
    });
  }

  async function reads(client, internId, rounds = 2) {
    for (let i = 0; i < rounds; i += 1) {
      for (const path of READS(internId)) {
        // eslint-disable-next-line no-await-in-loop
        await client.get(path);
      }
    }
  }

  it('Extend banks the approved days once; reads and repeated reads add nothing', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    expect((await client.post(`/api/interns/${internId}/extend`, { days: 5, reason: 'Leave' })).status).toBe(200);

    expect(await bank(orgId, internId)).toBe(5);
    expect(await rotationOf(orgId, rotationId)).toMatchObject({ bankedExtensionDays: 5, duration: 12 });

    await reads(client, internId, 3);
    expect(await bank(orgId, internId)).toBe(5);
    expect(await rotationOf(orgId, rotationId)).toMatchObject({ bankedExtensionDays: 5, extensionDays: 5, duration: 12 });
    expect(await runWithTenant(orgId, () => Intern.findById(internId).lean())).toMatchObject({ manualExtensionDays: 5, autoExtensionDays: 0 });
  });

  it('Accept after an Extend banks only the overdue days, so manual days are counted once', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    await client.post(`/api/interns/${internId}/extend`, { days: 5, reason: 'Leave' });
    // Extended end is today + 8; moving 17 days back leaves it 9 days overdue.
    await timePasses(orgId, internId, rotationId, 17);
    await reads(client, internId);

    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);

    expect(await bank(orgId, internId)).toBe(14); // 5 banked by Extend + 9 overdue, not 5 + 14
    expect(await rotationOf(orgId, rotationId)).toMatchObject({
      status: 'completed', manualExtensionDays: 5, autoExtensionDays: 9, extensionDays: 14, bankedExtensionDays: 14,
    });

    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(409);
    }
    await reads(client, internId);
    expect(await bank(orgId, internId)).toBe(14);
  });

  it('Reassign after an Extend applies the same rule', async () => {
    const { client, orgId, internId, rotationId, units } = await setup();
    await client.post(`/api/interns/${internId}/extend`, { days: 5, reason: 'Leave' });
    await timePasses(orgId, internId, rotationId, 17);
    await reads(client, internId);

    expect((await client.post(`/api/rotations/${internId}/reassign-next`, { newUnitId: units[2] })).status).toBe(200);

    expect(await bank(orgId, internId)).toBe(14);
    expect(await rotationOf(orgId, rotationId)).toMatchObject({ manualExtensionDays: 5, autoExtensionDays: 9, bankedExtensionDays: 14 });
  });

  it('an Extend while overdue banks the entered days; folded overdue days are banked at completion, once', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    await timePasses(orgId, internId, rotationId, 13); // 10 days overdue
    await reads(client, internId);

    // Existing Extend behaviour: the new end date is base + current total + 5,
    // which turns the 10 overdue days into planned (manual) time.
    expect((await client.post(`/api/interns/${internId}/extend`, { days: 5, reason: 'Leave' })).status).toBe(200);
    expect(await bank(orgId, internId)).toBe(5);
    expect(await rotationOf(orgId, rotationId)).toMatchObject({ duration: 22, bankedExtensionDays: 5 });

    await timePasses(orgId, internId, rotationId, 8); // now 3 days past the new end
    await reads(client, internId);
    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);

    // 15 manual (5 approved + 10 folded) + 3 automatic = 18, banked exactly once overall.
    expect(await rotationOf(orgId, rotationId)).toMatchObject({ manualExtensionDays: 15, autoExtensionDays: 3, extensionDays: 18, bankedExtensionDays: 18 });
    expect(await bank(orgId, internId)).toBe(18);
  });

  it('Remove-extension reverses manual days and un-banks them', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    await client.post(`/api/interns/${internId}/extend`, { days: 5, reason: 'Leave' });
    const before = await rotationOf(orgId, rotationId);

    expect((await client.post(`/api/interns/${internId}/remove-extension`, { days: 2, reason: 'Returned early' })).status).toBe(200);

    const after = await rotationOf(orgId, rotationId);
    expect(after).toMatchObject({ manualExtensionDays: 3, extensionDays: 3, duration: 10, bankedExtensionDays: 3 });
    expect(startOfDay(after.endDate).getTime()).toBe(addDays(startOfDay(before.endDate), -2).getTime());
    expect(await bank(orgId, internId)).toBe(3);

    await reads(client, internId);
    expect(await bank(orgId, internId)).toBe(3);
    expect((await rotationOf(orgId, rotationId)).extensionDays).toBe(3);
  });

  it('Remove-extension on an overdue rotation never removes the automatic overdue days', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    await client.post(`/api/interns/${internId}/extend`, { days: 5, reason: 'Leave' });
    await timePasses(orgId, internId, rotationId, 12); // extended end today + 8 -> 4 days past it
    await reads(client, internId);
    expect(await rotationOf(orgId, rotationId)).toMatchObject({ manualExtensionDays: 5, autoExtensionDays: 4, extensionDays: 9 });

    // Asking to remove more than the manual extension removes only the manual days.
    expect((await client.post(`/api/interns/${internId}/remove-extension`, { days: 20 })).status).toBe(200);
    const after = await rotationOf(orgId, rotationId);
    // The intern is still physically 9 days beyond the base duration: now all automatic.
    expect(after).toMatchObject({ manualExtensionDays: 0, autoExtensionDays: 9, extensionDays: 9, bankedExtensionDays: 0, duration: 7 });
    expect(await bank(orgId, internId)).toBe(0);

    await reads(client, internId);
    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);
    expect(await bank(orgId, internId)).toBe(9);
  });

  it('a partial Remove on an overdue rotation keeps the total and banks the rest at completion', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    await client.post(`/api/interns/${internId}/extend`, { days: 5, reason: 'Leave' });
    await timePasses(orgId, internId, rotationId, 12); // manual 5, automatic 4
    await reads(client, internId);

    expect((await client.post(`/api/interns/${internId}/remove-extension`, { days: 2 })).status).toBe(200);
    expect(await rotationOf(orgId, rotationId)).toMatchObject({ manualExtensionDays: 3, autoExtensionDays: 6, extensionDays: 9, bankedExtensionDays: 3 });
    expect(await bank(orgId, internId)).toBe(3);

    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);
    expect(await bank(orgId, internId)).toBe(9);
  });

  it('repeated Removes never take the bank below zero or remove automatic days', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    await client.post(`/api/interns/${internId}/extend`, { days: 2, reason: 'Leave' });
    for (let i = 0; i < 4; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await client.post(`/api/interns/${internId}/remove-extension`, { days: 1 })).status).toBe(200);
    }
    expect(await bank(orgId, internId)).toBe(0);
    expect(await rotationOf(orgId, rotationId)).toMatchObject({ manualExtensionDays: 0, extensionDays: 0, duration: 7, bankedExtensionDays: 0 });
  });

  it('older rotations without a banked counter use the Extend log as evidence', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    // As the old code left it: 5 days extended and banked via Extend (logged),
    // no bankedExtensionDays on the rotation, 4 days now overdue.
    await runWithTenant(orgId, async () => {
      await Rotation.updateOne({ _id: rotationId }, {
        startDate: addDays(today(), -15), endDate: addDays(today(), -4), duration: 12, extensionDays: 5,
      });
      await Intern.updateOne({ _id: internId }, { totalExtensionDays: 5 });
      await ExtensionReason.create({ intern: internId, daysAdded: 5, reason: 'Old extend', createdAt: addDays(today(), -10) });
    });
    expect((await rotationOf(orgId, rotationId)).bankedExtensionDays).toBeUndefined();
    await reads(client, internId);

    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);
    expect(await bank(orgId, internId)).toBe(9); // 5 (old Extend) + 4 overdue, not 5 + 9
    expect((await rotationOf(orgId, rotationId)).bankedExtensionDays).toBe(9);
  });

  it('older rotations with manual days but no Extend log bank them at completion (nothing was banked before)', async () => {
    const { client, orgId, internId, rotationId } = await setup();
    await runWithTenant(orgId, () => Rotation.updateOne({ _id: rotationId }, {
      startDate: addDays(today(), -15), endDate: addDays(today(), -4), duration: 12, extensionDays: 5,
    }));
    await reads(client, internId);
    expect((await client.post(`/api/rotations/${internId}/accept-movement`)).status).toBe(200);
    expect(await bank(orgId, internId)).toBe(9);
  });

  it('one hospital\'s Extend log and bank never affect another hospital', async () => {
    const alpha = await setup('Alpha');
    const beta = await setup('Beta');
    await alpha.client.post(`/api/interns/${alpha.internId}/extend`, { days: 6, reason: 'Alpha leave' });
    expect((await alpha.client.post(`/api/interns/${beta.internId}/extend`, { days: 6, reason: 'x' })).status).toBe(404);
    expect((await alpha.client.post(`/api/interns/${beta.internId}/remove-extension`, { days: 1 })).status).toBe(404);

    // Beta's rotation has no banked counter; its evidence must come from Beta's log only.
    await timePasses(beta.orgId, beta.internId, beta.rotationId, 10);
    await reads(beta.client, beta.internId);
    expect((await beta.client.post(`/api/rotations/${beta.internId}/accept-movement`)).status).toBe(200);

    expect(await bank(alpha.orgId, alpha.internId)).toBe(6);
    expect(await bank(beta.orgId, beta.internId)).toBe(7); // Beta's 7 overdue days only, none of Alpha's 6
  });
});
