#!/usr/bin/env node
/*
 * Grants or revokes the platform administrator flag. This is intentionally only
 * possible from a shell with database credentials, never through the API.
 * Platform admins have no implicit access to hospital data.
 *
 *   node scripts/grantPlatformAdmin.js --email ops@spin.example [--revoke]
 */
// Snapshot the real environment first: remote databases need SPIN_ALLOW_REMOTE_DATABASE=true there.
const { snapshotEnvKeys, assertDatabaseTargetAllowed } = require('../config/databaseSafety');
const preexistingEnvKeys = snapshotEnvKeys();
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { normalizeEmail } = require('../auth/credentials');

async function main() {
  const idx = process.argv.indexOf('--email');
  const email = normalizeEmail(idx >= 0 ? process.argv[idx + 1] : '');
  const revoke = process.argv.includes('--revoke');
  if (!email) throw new Error('Usage: --email <email> [--revoke]');

  assertDatabaseTargetAllowed(process.env.MONGO_URI, { preexistingKeys: preexistingEnvKeys });
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  try {
    const user = await User.findOne({ email }).exec();
    if (!user) throw new Error(`No user with email ${email}`);
    user.platformRole = revoke ? null : 'platform_admin';
    await user.save();
    await AuditLog.create({ action: revoke ? 'platform.admin_revoked' : 'platform.admin_granted', target: String(user._id), metadata: { via: 'cli' } });
    console.log(`${email} is ${revoke ? 'no longer' : 'now'} a platform administrator.`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
