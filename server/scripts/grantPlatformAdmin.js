#!/usr/bin/env node
/*
 * Grants or revokes the platform administrator flag. Only possible from a shell
 * with database credentials, never through the API. Platform administrators
 * review registrations; they get no access to hospital data.
 *
 * The account must already exist (register it through the app first).
 *
 *   node scripts/grantPlatformAdmin.js --email you@example.com              first administrator
 *   node scripts/grantPlatformAdmin.js --email ops@example.com --additional  another one later
 *   node scripts/grantPlatformAdmin.js --email ops@example.com --revoke
 *
 * MONGO_URI must be set in the real environment of this shell (a .env file is
 * deliberately not read), and a remote database also needs
 * SPIN_ALLOW_REMOTE_DATABASE=true there. The connection goes through the same
 * checks as the server: the URI must name the database, and the old
 * single-hospital database is refused before anything is written.
 */
const { snapshotEnvKeys } = require('../config/databaseSafety');

const preexistingEnvKeys = snapshotEnvKeys();
const mongoose = require('mongoose');
const connectDB = require('../config/database');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { normalizeEmail, isValidEmail } = require('../auth/credentials');

async function main() {
  const idx = process.argv.indexOf('--email');
  const email = normalizeEmail(idx >= 0 ? process.argv[idx + 1] : '');
  const revoke = process.argv.includes('--revoke');
  const additional = process.argv.includes('--additional');
  if (!isValidEmail(email)) throw new Error('Usage: --email <email> [--additional | --revoke]');
  if (!preexistingEnvKeys.has('MONGO_URI') || !process.env.MONGO_URI) {
    throw new Error('Set MONGO_URI in this shell (it is not read from a .env file).');
  }

  await connectDB({ preexistingEnvKeys });
  try {
    const user = await User.findOne({ email }).exec();
    if (!user) throw new Error(`No account with email ${email}. Register it through the app first.`);

    if (revoke) {
      user.platformRole = null;
      await user.save();
      await AuditLog.create({ action: 'platform.admin_revoked', target: String(user._id), metadata: { via: 'cli' } });
      console.log(`${email} is no longer a platform administrator.`);
      return;
    }

    if (!user.isActive) throw new Error(`The account ${email} is deactivated.`);
    if (user.platformRole === 'platform_admin' && user.approvalStatus === 'approved') {
      console.log(`${email} is already a platform administrator. Nothing changed.`);
      return;
    }
    // One-time bootstrap: once a platform administrator exists, adding another
    // must be asked for explicitly.
    const existing = await User.countDocuments({ platformRole: 'platform_admin', _id: { $ne: user._id } });
    if (existing > 0 && !additional) {
      throw new Error(`A platform administrator already exists (${existing}). Use --additional to add another.`);
    }

    user.platformRole = 'platform_admin';
    // The operator's decision also approves this account, so it can sign in to
    // the platform console under manual approval. Email verification, when that
    // mode is used, is not affected.
    if (user.approvalStatus !== 'approved') {
      user.approvalStatus = 'approved';
      user.approvalDecidedAt = new Date();
      user.approvalDecidedBy = null;
      user.approvalReason = null;
    }
    await user.save();
    await AuditLog.create({
      action: 'platform.admin_granted',
      target: String(user._id),
      metadata: { via: 'cli', additional: existing > 0 },
    });
    console.log(`${email} is now a platform administrator (account approved).`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
