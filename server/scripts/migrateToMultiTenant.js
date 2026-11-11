#!/usr/bin/env node
/*
 * Moves the existing single-hospital (UNTH) data into the UNTH organization.
 *
 *   node scripts/migrateToMultiTenant.js                     # dry run (default, read-only)
 *   node scripts/migrateToMultiTenant.js --apply --contact-email ops@unth.example
 *   node scripts/migrateToMultiTenant.js --rollback          # undo ownership assignment
 *   node scripts/migrateToMultiTenant.js --restore <dir> --collections interns,units --replace
 *
 * --apply always takes and verifies a full backup first (written to --backup-root,
 * default ../backups). Nothing here runs automatically at server startup.
 */
// Snapshot the real environment first: remote databases need SPIN_ALLOW_REMOTE_DATABASE=true there.
const { snapshotEnvKeys, assertDatabaseTargetAllowed } = require('../config/databaseSafety');
const preexistingEnvKeys = snapshotEnvKeys();
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const path = require('path');
const { MongoClient } = require('mongodb');
const {
  planMigration,
  createVerifiedBackup,
  applyMigration,
  rollbackMigration,
  restoreBackup,
} = require('../tenancy/migration');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    } else {
      args._.push(arg);
    }
  }
  return args;
}

const UNTH_DEFAULTS = {
  slug: 'unth',
  name: 'University of Nigeria Teaching Hospital',
  shortName: 'UNTH Ituku Ozalla',
  country: 'Nigeria',
  state: 'Enugu',
  city: 'Ituku-Ozalla',
  department: 'Physiotherapy Department',
  institutionType: 'Teaching hospital',
};

function printPlan(plan) {
  console.log(`\nDatabase: ${plan.database}`);
  console.log(`Target organization: ${plan.targetSlug} (${plan.organizationExists ? `exists, id ${plan.organizationId}` : 'will be created'})`);
  console.log(`Other organizations: ${plan.otherOrganizations}`);
  console.log(`Previously applied: ${plan.alreadyApplied ? 'yes' : 'no'}\n`);
  console.table(Object.fromEntries(Object.entries(plan.collections).map(([name, c]) => [name, {
    total: c.total,
    'to assign': c.unowned,
    'already UNTH': c.ownedByTarget,
    'other orgs': c.ownedByOthers,
  }])));
  if (Object.keys(plan.orphans).length) {
    console.log('Dangling references in legacy data (preserved as-is):');
    console.table(plan.orphans);
  }
  if (plan.indexChanges.length) {
    console.log('Index changes:');
    plan.indexChanges.forEach((c) => console.log(`  ${c.collection}: drop unique ${c.drop}, create unique ${JSON.stringify(c.create)}`));
  }
  plan.warnings.forEach((w) => console.log(`WARNING: ${w}`));
  plan.blockers.forEach((b) => console.log(`BLOCKER: ${b}`));
  console.log(`\nDocuments that would be assigned: ${plan.totalUnowned}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const uri = args.uri || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not set');

  assertDatabaseTargetAllowed(uri, { preexistingKeys: preexistingEnvKeys });
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  try {
    const db = client.db(args.db || undefined);
    const slug = args.slug || UNTH_DEFAULTS.slug;

    // Surface sibling databases (e.g. SPIn vs spinDB) without ever merging them.
    try {
      const { databases } = await client.db().admin().listDatabases({ nameOnly: true });
      const names = databases.map((d) => d.name).filter((n) => !['admin', 'local', 'config'].includes(n));
      console.log(`Databases on this cluster: ${names.join(', ')}`);
      const spinLike = names.filter((n) => /spin/i.test(n));
      if (spinLike.length > 1) {
        console.log(`NOTE: multiple SPIN databases exist (${spinLike.join(', ')}). Only "${db.databaseName}" is examined; they are never merged.`);
      }
    } catch (err) {
      console.log('(Could not list databases with these credentials; continuing with the configured database only.)');
    }

    if (args.restore) {
      const collections = typeof args.collections === 'string' ? args.collections.split(',') : null;
      const restored = await restoreBackup(db, path.resolve(args.restore), { collections, replace: Boolean(args.replace) });
      console.log('Restored:', restored);
      return;
    }

    if (args.rollback) {
      const result = await rollbackMigration(db, { slug });
      console.log('Rollback complete:', result);
      return;
    }

    const plan = await planMigration(db, { slug });
    printPlan(plan);

    if (!args.apply) {
      console.log('\nDry run only. Re-run with --apply to perform the migration.');
      return;
    }
    if (plan.blockers.length) {
      console.log('\nMigration NOT applied: resolve the blockers above first.');
      process.exitCode = 2;
      return;
    }
    if (!plan.organizationExists && !args['contact-email']) {
      throw new Error('--contact-email is required when creating the organization (it is not guessed)');
    }

    const backupRoot = path.resolve(args['backup-root'] || path.join(__dirname, '..', '..', 'backups'));
    console.log(`\nCreating verified backup under ${backupRoot} ...`);
    const backup = await createVerifiedBackup(db, backupRoot);
    console.log(`Backup verified: ${backup.dir}`);

    const result = await applyMigration(db, {
      slug,
      backupDir: backup.dir,
      organization: {
        ...UNTH_DEFAULTS,
        name: args.name || UNTH_DEFAULTS.name,
        shortName: args['short-name'] || UNTH_DEFAULTS.shortName,
        contactEmail: args['contact-email'],
      },
    });
    console.log('\nMigration applied:', JSON.stringify(result.assigned));
    console.log(`Organization id: ${result.organizationId}`);
    printPlan(result.after);
    console.log('\nNext: create the first UNTH owner account with scripts/inviteOrganizationMember.js');
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(`\nERROR: ${err.message}`);
  process.exit(1);
});
