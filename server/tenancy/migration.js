const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EJSON, ObjectId } = require('bson');

// Migration of pre-multi-tenant (single-hospital) data into one organization.
// Operates on the raw driver Db so it never runs through tenant hooks and only
// ever touches the single field it owns: organizationId.
//
// Ownership rule: before this release no document had organizationId, and since
// this release the schema makes organizationId required for every write. A
// document without organizationId can therefore only be legacy data from the
// original single-hospital deployment (UNTH). Anything that contradicts that
// (e.g. a legacy record referencing another organization's record) is reported
// as a blocker and the migration refuses to apply.

const MIGRATION_NAME = 'multi-tenant-v1';

const TENANT_COLLECTIONS = [
  'interns',
  'rotations',
  'units',
  'activities',
  'activitylogs',
  'extensionreasons',
  'patients',
  'spinrecords',
  'settings',
];

// collection -> [{ field, collection }] references to validate
const REFERENCES = {
  interns: [{ field: 'currentUnit', to: 'units' }, { field: 'rotationHistory', to: 'rotations', array: true }],
  rotations: [{ field: 'intern', to: 'interns' }, { field: 'unit', to: 'units' }],
  activities: [{ field: 'internId', to: 'interns' }, { field: 'unitId', to: 'units' }, { field: 'rotationId', to: 'rotations' }],
  activitylogs: [{ field: 'intern', to: 'interns' }],
  extensionreasons: [{ field: 'intern', to: 'interns' }],
  patients: [{ field: 'unit', to: 'units' }],
  spinrecords: [
    { field: 'intern', to: 'interns' }, { field: 'unit', to: 'units' }, { field: 'rotation', to: 'rotations' },
    { field: 'next_unit', to: 'units' }, { field: 'next_rotation', to: 'rotations' },
  ],
};

// Legacy single-tenant unique indexes that must become per-organization.
const LEGACY_UNIQUE_INDEXES = [
  { collection: 'units', key: { name: 1 }, replacement: { organizationId: 1, name: 1 } },
  { collection: 'settings', key: { key: 1 }, replacement: { organizationId: 1, key: 1 } },
];

const UNOWNED = { organizationId: { $exists: false } };

function normalizeText(value) {
  return String(value || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

async function existingCollections(db) {
  const list = await db.listCollections({}, { nameOnly: true }).toArray();
  return new Set(list.map((c) => c.name));
}

function sameKey(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Read-only. Returns a full plan; never writes.
async function planMigration(db, { slug }) {
  const collections = await existingCollections(db);
  const org = collections.has('organizations') ? await db.collection('organizations').findOne({ slug }) : null;
  const otherOrgCount = collections.has('organizations')
    ? await db.collection('organizations').countDocuments(org ? { _id: { $ne: org._id } } : {})
    : 0;

  const plan = {
    database: db.databaseName,
    targetSlug: slug,
    organizationExists: Boolean(org),
    organizationId: org ? String(org._id) : null,
    otherOrganizations: otherOrgCount,
    collections: {},
    orphans: {},
    blockers: [],
    warnings: [],
    indexChanges: [],
    alreadyApplied: false,
  };

  if (collections.has('migrations')) {
    const marker = await db.collection('migrations').findOne({ name: MIGRATION_NAME, slug });
    plan.alreadyApplied = Boolean(marker && marker.appliedAt && !marker.rolledBackAt);
  }

  const ownership = {}; // collection -> Map(idString -> 'unowned' | orgIdString)
  for (const name of TENANT_COLLECTIONS) {
    if (!collections.has(name)) {
      plan.collections[name] = { total: 0, unowned: 0, ownedByTarget: 0, ownedByOthers: 0, missingCollection: true };
      ownership[name] = new Map();
      continue;
    }
    const coll = db.collection(name);
    const docs = await coll.find({}, { projection: { _id: 1, organizationId: 1 } }).toArray();
    const map = new Map();
    let unowned = 0;
    let ownedByTarget = 0;
    let ownedByOthers = 0;
    docs.forEach((d) => {
      if (!d.organizationId) {
        unowned += 1;
        map.set(String(d._id), 'unowned');
      } else {
        map.set(String(d._id), String(d.organizationId));
        if (org && String(d.organizationId) === String(org._id)) ownedByTarget += 1;
        else ownedByOthers += 1;
      }
    });
    ownership[name] = map;
    plan.collections[name] = { total: docs.length, unowned, ownedByTarget, ownedByOthers };
  }

  // Reference integrity of the legacy (unowned) records.
  for (const [name, refs] of Object.entries(REFERENCES)) {
    if (!collections.has(name) || plan.collections[name].unowned === 0) continue;
    const projection = { _id: 1 };
    refs.forEach((r) => { projection[r.field] = 1; });
    const docs = await db.collection(name).find(UNOWNED, { projection }).toArray();
    for (const ref of refs) {
      const key = `${name}.${ref.field}`;
      let missing = 0;
      let crossOrg = 0;
      docs.forEach((doc) => {
        const values = ref.array ? (doc[ref.field] || []) : [doc[ref.field]];
        values.filter(Boolean).forEach((value) => {
          const owner = ownership[ref.to].get(String(value));
          if (owner === undefined) missing += 1;
          else if (owner !== 'unowned' && (!org || owner !== String(org._id))) crossOrg += 1;
        });
      });
      if (missing) plan.orphans[key] = missing;
      if (crossOrg) {
        plan.blockers.push(`${crossOrg} legacy ${key} reference(s) point at records owned by another organization; ownership is ambiguous.`);
      }
    }
  }

  const totalUnowned = Object.values(plan.collections).reduce((sum, c) => sum + c.unowned, 0);
  if (Object.keys(plan.orphans).length) {
    plan.warnings.push('Some legacy records reference documents that no longer exist (listed under orphans). They are migrated unchanged; the dangling references are preserved as-is for manual review.');
  }

  // Legacy unique indexes on a tenant field would block other hospitals from
  // using the same unit names / setting keys.
  for (const legacy of LEGACY_UNIQUE_INDEXES) {
    if (!collections.has(legacy.collection)) continue;
    const indexes = await db.collection(legacy.collection).indexes();
    const old = indexes.find((ix) => ix.unique && sameKey(ix.key, legacy.key));
    if (old) plan.indexChanges.push({ collection: legacy.collection, drop: old.name, create: legacy.replacement });
  }

  plan.totalUnowned = totalUnowned;
  plan.wouldChange = totalUnowned > 0 || !org || plan.indexChanges.length > 0;
  return plan;
}

// Writes an EJSON snapshot of every collection and verifies it by reading it back.
async function createVerifiedBackup(db, backupRoot) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(backupRoot, `pre-${MIGRATION_NAME}-${db.databaseName}-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });

  const collections = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .filter((name) => !name.startsWith('system.'));

  const manifest = { database: db.databaseName, createdAt: new Date().toISOString(), collections: {} };
  for (const name of collections) {
    const docs = await db.collection(name).find({}).sort({ _id: 1 }).toArray();
    const body = EJSON.stringify(docs, { relaxed: false });
    fs.writeFileSync(path.join(dir, `${name}.json`), body);
    manifest.collections[name] = {
      count: docs.length,
      sha256: crypto.createHash('sha256').update(body).digest('hex'),
    };
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  verifyBackup(dir);
  return { dir, manifest };
}

// Re-reads every file, checks hashes and that it parses back to the recorded count.
function verifyBackup(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  for (const [name, info] of Object.entries(manifest.collections)) {
    const body = fs.readFileSync(path.join(dir, `${name}.json`), 'utf8');
    const hash = crypto.createHash('sha256').update(body).digest('hex');
    if (hash !== info.sha256) throw new Error(`Backup verification failed: ${name}.json checksum mismatch`);
    const docs = EJSON.parse(body, { relaxed: false });
    if (!Array.isArray(docs) || docs.length !== info.count) {
      throw new Error(`Backup verification failed: ${name}.json has ${docs.length} documents, expected ${info.count}`);
    }
  }
  return manifest;
}

// Restores collections from a backup directory into db. Refuses to overwrite
// non-empty collections unless replace=true.
async function restoreBackup(db, dir, { collections = null, replace = false } = {}) {
  const manifest = verifyBackup(dir);
  const names = collections || Object.keys(manifest.collections);
  const restored = {};
  for (const name of names) {
    if (!manifest.collections[name]) throw new Error(`Collection ${name} is not in this backup`);
    const docs = EJSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'), { relaxed: false });
    const coll = db.collection(name);
    const existing = await coll.countDocuments();
    if (existing > 0 && !replace) {
      throw new Error(`Refusing to restore into non-empty collection ${name} (${existing} documents); pass replace=true`);
    }
    if (replace) await coll.deleteMany({});
    if (docs.length) await coll.insertMany(docs, { ordered: true });
    restored[name] = docs.length;
  }
  return restored;
}

async function applyMigration(db, { slug, organization, backupDir }) {
  if (!backupDir) throw new Error('A verified backup directory is required before applying the migration');
  verifyBackup(backupDir);

  const plan = await planMigration(db, { slug });
  if (plan.blockers.length) {
    const err = new Error(`Migration blocked: ${plan.blockers.join(' ')}`);
    err.plan = plan;
    throw err;
  }

  // 1. Organization (idempotent upsert by slug; existing fields are not overwritten).
  const orgs = db.collection('organizations');
  let org = await orgs.findOne({ slug });
  if (!org) {
    const now = new Date();
    const doc = {
      name: organization.name,
      shortName: organization.shortName,
      slug,
      identityKey: [organization.name, organization.city, organization.state, organization.country].map(normalizeText).join('|'),
      country: organization.country,
      state: organization.state,
      city: organization.city,
      contactEmail: String(organization.contactEmail).toLowerCase(),
      contactPhone: '',
      address: '',
      institutionType: organization.institutionType || 'Teaching hospital',
      department: organization.department || '',
      logo: { contentType: null, updatedAt: null },
      status: 'active',
      settings: { dashboardTitle: 'Internship Scheduler', timezone: 'Africa/Lagos' },
      createdAt: now,
      updatedAt: now,
    };
    await orgs.updateOne({ slug }, { $setOnInsert: doc }, { upsert: true });
    org = await orgs.findOne({ slug });
  }
  const orgId = org._id;

  // 2. Assign ownership of legacy records, recording exactly which ids changed.
  const assigned = {};
  for (const name of TENANT_COLLECTIONS) {
    const coll = db.collection(name);
    const ids = (await coll.find(UNOWNED, { projection: { _id: 1 } }).toArray()).map((d) => d._id);
    if (!ids.length) {
      assigned[name] = 0;
      continue;
    }
    // Only the organizationId field is written; updatedAt and every other field are untouched.
    const result = await coll.updateMany({ _id: { $in: ids }, ...UNOWNED }, { $set: { organizationId: orgId } });
    await db.collection('migration_assignments').insertOne({
      migration: MIGRATION_NAME,
      organizationId: orgId,
      collection: name,
      ids,
      assignedAt: new Date(),
    });
    assigned[name] = result.modifiedCount;
  }

  // 3. Indexes: replace legacy global-unique indexes with per-organization ones.
  const indexResults = [];
  for (const legacy of LEGACY_UNIQUE_INDEXES) {
    const coll = db.collection(legacy.collection);
    const indexes = await coll.indexes().catch(() => []);
    const old = indexes.find((ix) => ix.unique && sameKey(ix.key, legacy.key));
    await coll.createIndex(legacy.replacement, { unique: true });
    if (old) {
      await coll.dropIndex(old.name);
      indexResults.push({ collection: legacy.collection, dropped: old.name });
    }
  }
  for (const name of TENANT_COLLECTIONS) {
    await db.collection(name).createIndex({ organizationId: 1 });
  }

  // 4. Marker for idempotency and audit.
  await db.collection('migrations').updateOne(
    { name: MIGRATION_NAME, slug },
    {
      $set: { organizationId: orgId, appliedAt: new Date(), rolledBackAt: null, backupDir, lastAssigned: assigned },
      $setOnInsert: { firstAppliedAt: new Date() },
    },
    { upsert: true }
  );

  const after = await planMigration(db, { slug });
  return { organizationId: String(orgId), assigned, indexResults, after };
}

// Reverses the ownership assignment recorded by applyMigration. Refuses if any
// other organization owns data (legacy indexes could not be restored safely);
// in that case restore from the backup instead.
async function rollbackMigration(db, { slug }) {
  const org = await db.collection('organizations').findOne({ slug });
  if (!org) throw new Error(`Organization ${slug} not found; nothing to roll back`);

  for (const name of TENANT_COLLECTIONS) {
    const foreign = await db.collection(name).countDocuments({ organizationId: { $exists: true, $ne: org._id } });
    if (foreign) {
      throw new Error(`Rollback refused: ${name} contains ${foreign} document(s) owned by other organizations. Restore from backup instead.`);
    }
  }

  const records = await db.collection('migration_assignments').find({ migration: MIGRATION_NAME, organizationId: org._id }).toArray();
  const unassigned = {};
  for (const record of records) {
    const result = await db.collection(record.collection).updateMany(
      { _id: { $in: record.ids }, organizationId: org._id },
      { $unset: { organizationId: '' } }
    );
    unassigned[record.collection] = (unassigned[record.collection] || 0) + result.modifiedCount;
  }

  for (const legacy of LEGACY_UNIQUE_INDEXES) {
    const coll = db.collection(legacy.collection);
    const indexes = await coll.indexes().catch(() => []);
    if (!indexes.find((ix) => sameKey(ix.key, legacy.key))) await coll.createIndex(legacy.key, { unique: true });
    const replacement = indexes.find((ix) => sameKey(ix.key, legacy.replacement));
    if (replacement) await coll.dropIndex(replacement.name);
  }

  await db.collection('migration_assignments').deleteMany({ migration: MIGRATION_NAME, organizationId: org._id });
  await db.collection('migrations').updateOne({ name: MIGRATION_NAME, slug }, { $set: { rolledBackAt: new Date() } });
  return { unassigned };
}

module.exports = {
  MIGRATION_NAME,
  TENANT_COLLECTIONS,
  planMigration,
  createVerifiedBackup,
  verifyBackup,
  restoreBackup,
  applyMigration,
  rollbackMigration,
  ObjectId,
};
