const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { assertDatabaseTargetAllowed, databaseNameFromUri } = require('./databaseSafety');

// Registers every model, so the checks below see all hospital-scoped
// collections whichever entry point (the server or a script) connects.
function loadAllModels() {
  const dir = path.join(__dirname, '..', 'models');
  fs.readdirSync(dir).filter((file) => file.endsWith('.js')).forEach((file) => require(path.join(dir, file)));
}

// Hospital-scoped collections may only hold records that belong to a hospital.
// Records without an organizationId mean this is the old single-hospital
// database (or an unmigrated copy of it): the SaaS must not run against it.
// Read-only check.
async function assertNoUnscopedRecords(db) {
  const scoped = Object.values(mongoose.models).filter((model) => model.schema.path('organizationId'));
  const unscoped = [];
  for (const model of scoped) {
    const name = model.collection.collectionName;
    const doc = await db.collection(name).findOne({ organizationId: null }, { projection: { _id: 1 } });
    if (doc) unscoped.push(name);
  }
  if (unscoped.length) {
    const err = new Error(
      `This database holds records that belong to no hospital (${unscoped.join(', ')}): it looks like the old `
      + 'single-hospital SPIN database. Refusing to start. Point MONGO_URI at the SaaS database; existing data is '
      + 'only ever moved by the explicit migration scripts.'
    );
    err.code = 'SPIN_UNSCOPED_DATABASE';
    throw err;
  }
}

const connectDB = async ({ preexistingEnvKeys = null } = {}) => {
  try {
    loadAllModels();
    const mongoUri = process.env.MONGO_URI;

    if (!mongoUri) {
      throw new Error('MONGO_URI environment variable is not set. Expected format: mongodb+srv://<username>:<password>@cluster.mongodb.net/spin?retryWrites=true&w=majority');
    }

    // Refuses remote databases unless explicitly confirmed (see databaseSafety.js).
    const { target } = assertDatabaseTargetAllowed(mongoUri, { preexistingKeys: preexistingEnvKeys });

    // Without a database in the path MongoDB silently uses "test".
    if (!databaseNameFromUri(mongoUri)) {
      throw new Error('MONGO_URI must name the database, e.g. mongodb+srv://<user>:<password>@<cluster-host>/spin_staging?retryWrites=true&w=majority');
    }

    console.log('📌 Attempting MongoDB connection...');
    console.log(`🔗 Connecting to ${target} MongoDB...`);

    // No automatic collection or index creation on connect: nothing is written
    // until the database has been checked below.
    await mongoose.connect(mongoUri, {
      retryWrites: true,
      w: 'majority',
      serverSelectionTimeoutMS: 15000,
      socketTimeoutMS: 45000,
      autoIndex: false,
      autoCreate: false,
    });

    console.log('✅ MongoDB Connected Successfully');
    console.log(`📊 Connected to database: ${mongoose.connection.name}`);

    await assertNoUnscopedRecords(mongoose.connection.db);
    // The checks passed: create collections and indexes, as autoIndex would have.
    await Promise.all(Object.values(mongoose.models).map((model) => model.createIndexes()));
    console.log('🗂️  Collections and indexes are in place');

    // Log existing collections
    try {
      const collections = await mongoose.connection.db.listCollections().toArray();
      const collectionNames = collections.map(c => c.name);
      console.log(`📦 Database collections (${collectionNames.length}):`, collectionNames.join(', ') || 'No collections yet');
      
      // Verify interns collection exists or will be created
      if (collectionNames.includes('interns')) {
        console.log('✅ "interns" collection found');
      } else {
        console.log('⚠️  "interns" collection not yet created (will be created on first insert)');
      }
    } catch (collectionError) {
      console.warn('⚠️  Could not list collections:', collectionError.message);
    }
  } catch (error) {
    console.error('\n═════════════════════════════════════════════════════════');
    console.error('❌ MongoDB Connection Failed');
    console.error('═════════════════════════════════════════════════════════');
    console.error('\nError Details:');
    console.error(`  Message: ${error.message}`);
    if (error.reason) console.error(`  Reason: ${error.reason}`);
    if (error.code) console.error(`  Code: ${error.code}`);
    console.error('\nExpected MongoDB URI Format:');
    console.error('  mongodb+srv://<username>:<password>@cluster.mongodb.net/spin?retryWrites=true&w=majority');
    console.error('\nHow to fix:');
    console.error('  1. Set MONGO_URI environment variable');
    console.error('  2. Verify MongoDB Atlas cluster is running');
    console.error('  3. Check network access in MongoDB Atlas Dashboard');
    console.error('  4. Verify credentials are correct');
    console.error('═════════════════════════════════════════════════════════\n');
    process.exit(1);
  }
};

module.exports = connectDB;
