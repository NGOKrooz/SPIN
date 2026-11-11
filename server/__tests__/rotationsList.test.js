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

const today = () => startOfDay(new Date());

// Data the Rotations page reads: GET /api/rotations (all-rotations table with
// batch / unit / status filters) and GET /api/rotations/current.
describe('Rotations page data', () => {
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

  async function hospitalWithRotations(label) {
    const { client, session } = await registerHospital(app, label);
    const orgId = session.organization.id;
    const ids = await runWithTenant(orgId, async () => {
      const [cardio, neuro] = await Unit.create([{ name: `${label} Cardio`, order: 1, durationDays: 7 }, { name: `${label} Neuro`, order: 2, durationDays: 7 }]);
      const ada = await Intern.create({ name: `${label} Ada`, gender: 'Female', batch: 'A', status: 'active', startDate: addDays(today(), -10), currentUnit: neuro._id });
      const ben = await Intern.create({ name: `${label} Ben`, gender: 'Male', batch: 'B', status: 'pending', startDate: addDays(today(), -10), currentUnit: cardio._id });
      const done = await Rotation.create({ intern: ada._id, unit: cardio._id, startDate: addDays(today(), -10), endDate: addDays(today(), -4), baseDuration: 7, duration: 7, status: 'completed' });
      const active = await Rotation.create({ intern: ada._id, unit: neuro._id, startDate: addDays(today(), -3), endDate: addDays(today(), 3), baseDuration: 7, duration: 7, status: 'active' });
      const pending = await Rotation.create({ intern: ben._id, unit: cardio._id, startDate: addDays(today(), -10), endDate: addDays(today(), -4), baseDuration: 7, duration: 7, status: 'active', workflowState: 'pending_confirmation' });
      const staged = await Rotation.create({ intern: ben._id, unit: neuro._id, startDate: addDays(today(), -3), endDate: addDays(today(), 3), baseDuration: 7, duration: 7, status: 'awaiting_confirmation' });
      return {
        cardio: String(cardio._id), neuro: String(neuro._id),
        done: String(done._id), active: String(active._id), pending: String(pending._id), staged: String(staged._id),
      };
    });
    return { client, orgId, ...ids };
  }

  const ids = (body) => body.map((r) => r.id).sort();

  it('lists every rotation with the fields the Rotations page displays', async () => {
    const h = await hospitalWithRotations('Alpha');
    const res = await h.client.get('/api/rotations');

    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([h.done, h.active, h.pending, h.staged].sort());
    const active = res.body.find((r) => r.id === h.active);
    expect(active).toMatchObject({
      intern_name: 'Alpha Ada', intern_batch: 'A', unit_name: 'Alpha Neuro', unit_id: h.neuro, status: 'active',
      is_manual_assignment: false,
    });
    expect(new Date(active.start_date).getTime()).toBe(addDays(today(), -3).getTime());
    expect(new Date(active.end_date).getTime()).toBe(addDays(today(), 3).getTime());
  });

  it('applies the batch, unit and status filters the page sends', async () => {
    const h = await hospitalWithRotations('Alpha');
    const get = async (query) => {
      const res = await h.client.get(`/api/rotations?${query}`);
      expect(res.status).toBe(200);
      return ids(res.body);
    };

    expect(await get('batch=A')).toEqual([h.done, h.active].sort());
    expect(await get(`unit_id=${h.cardio}`)).toEqual([h.done, h.pending].sort());
    expect(await get('status=Active')).toEqual([h.active]);
    expect(await get('status=Pending')).toEqual([h.pending]);
    expect(await get('status=Completed')).toEqual([h.done]);
    expect(await get(`batch=B&unit_id=${h.neuro}`)).toEqual([h.staged]);
    expect((await h.client.get('/api/rotations?unit_id=not-an-id')).status).toBe(400);
  });

  it('never lists another hospital\'s rotations, even with its unit id', async () => {
    const alpha = await hospitalWithRotations('Alpha');
    const beta = await hospitalWithRotations('Beta');

    const all = await alpha.client.get('/api/rotations');
    expect(JSON.stringify(all.body)).not.toContain('Beta');
    const foreignUnit = await alpha.client.get(`/api/rotations?unit_id=${beta.cardio}`);
    expect(foreignUnit.status).toBe(200);
    expect(foreignUnit.body).toEqual([]);
  });

  it('current rotations carry names and unit coverage keyed by real unit names, active placements only', async () => {
    const h = await hospitalWithRotations('Alpha');
    const res = await h.client.get('/api/rotations/current');

    expect(res.status).toBe(200);
    expect(res.body.rotations.map((r) => r.id).sort()).toEqual([h.active, h.pending].sort());
    expect(res.body.rotations.map((r) => r.intern_name).sort()).toEqual(['Alpha Ada', 'Alpha Ben']);
    expect(Object.keys(res.body.unit_coverage).sort()).toEqual(['Alpha Cardio', 'Alpha Neuro']);
    expect(res.body.unit_coverage['Alpha Neuro'].batch_a.map((i) => i.name)).toEqual(['Alpha Ada']);
    expect(res.body.unit_coverage['Alpha Cardio'].batch_b.map((i) => i.name)).toEqual(['Alpha Ben']);
  });
});
