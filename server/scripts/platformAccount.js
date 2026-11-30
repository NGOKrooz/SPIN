#!/usr/bin/env node
/*
 * Founder (platform administrator) account access. Only possible from a shell
 * that holds the database credentials; there is no API for any of this.
 *
 *   node scripts/platformAccount.js bootstrap --email you@example.com --name "Your Name"
 *       One time only: creates the first platform administrator (no hospital
 *       needed), or promotes an existing account, and prints a password link.
 *       Refused once any platform administrator exists.
 *
 *   node scripts/platformAccount.js password-link --email you@example.com
 *       Prints a one-time link for an existing platform administrator to set a
 *       new password in the browser. Role, approval and email-verification
 *       state are left exactly as they are.
 *
 * Password links are random, stored only as a SHA-256 hash, work once, expire
 * after 30 minutes, and replace any earlier unused link. Setting the password
 * goes through the normal /reset-password page: the same strength rules and
 * bcrypt hashing, and every existing session of the account is ended.
 * No password is ever accepted on the command line, and the link is printed
 * only to this terminal (never written to a log or the database).
 *
 * Add --database spin_staging to refuse any connection string that does not
 * name exactly that database.
 *
 * MONGO_URI and APP_URL must be set in the real environment of this shell (a
 * .env file is deliberately not read); a remote database also needs
 * SPIN_ALLOW_REMOTE_DATABASE=true there. The connection goes through the same
 * checks as the server, so the old single-hospital database is refused before
 * anything is written.
 */
const { snapshotEnvKeys, databaseNameFromUri } = require('../config/databaseSafety');

const preexistingEnvKeys = snapshotEnvKeys();
const mongoose = require('mongoose');
const connectDB = require('../config/database');
const User = require('../models/User');
const AuthToken = require('../models/AuthToken');
const AuditLog = require('../models/AuditLog');
const { normalizeEmail, isValidEmail, generateToken, hashToken, hashPassword } = require('../auth/credentials');
const { clean } = require('../auth/validation');

const LINK_TTL_MINUTES = 30;
const USAGE = [
  'Usage:',
  '  node scripts/platformAccount.js bootstrap --email <email> --name "<full name>" [--database <name>]',
  '  node scripts/platformAccount.js password-link --email <email> [--database <name>]',
  '--database: refuse unless MONGO_URI names exactly this database (e.g. spin_staging).',
].join('\n');

class UsageError extends Error {}

function arg(name) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

// The browser address the link must open. Required explicitly so a link never
// silently points at localhost or the wrong deployment.
function appUrlFromShell() {
  const raw = preexistingEnvKeys.has('APP_URL') ? String(process.env.APP_URL || '').trim() : '';
  let url;
  try {
    url = new URL(raw);
  } catch (err) {
    throw new UsageError('Set APP_URL in this shell to the app address, e.g. https://<your-service>.onrender.com');
  }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new UsageError('APP_URL must be the https address of the app');
  }
  return url.origin;
}

// Issues a fresh single-use link and retires any earlier unused one.
async function issuePasswordLink(user, appUrl) {
  const token = generateToken(32);
  const now = new Date();
  await AuthToken.updateMany({ user: user._id, type: 'password_reset', usedAt: null }, { usedAt: now }).exec();
  await AuthToken.create({
    type: 'password_reset',
    tokenHash: hashToken(token),
    user: user._id,
    expiresAt: new Date(now.getTime() + LINK_TTL_MINUTES * 60 * 1000),
  });
  await AuditLog.create({
    action: 'platform.password_link_issued',
    target: String(user._id),
    metadata: { via: 'cli', expiresInMinutes: LINK_TTL_MINUTES },
  });
  return `${appUrl}/reset-password?token=${encodeURIComponent(token)}`;
}

function printLink(email, link) {
  console.log('');
  console.log(`One-time password link for ${email} (expires in ${LINK_TTL_MINUTES} minutes, works once):`);
  console.log('');
  console.log(`  ${link}`);
  console.log('');
  console.log('Open it in your own browser and choose a new password. Anyone holding this link');
  console.log('can set the password, so do not paste it into chat, email or tickets. Running this');
  console.log('command again replaces it. Setting the password signs the account out everywhere.');
}

async function bootstrap(email, appUrl) {
  const fullName = clean(arg('name'), 120);
  if (fullName.length < 2) throw new UsageError(`bootstrap needs --name "<full name>"\n${USAGE}`);

  const existingAdmins = await User.countDocuments({ platformRole: 'platform_admin' });
  if (existingAdmins > 0) {
    throw new Error('A platform administrator already exists, so the one-time bootstrap is closed. '
      + 'To recover an existing founder account, use: password-link --email <email>');
  }

  let user = await User.findOne({ email }).exec();
  const createdAccount = !user;
  const now = new Date();
  if (user) {
    if (!user.isActive) throw new Error(`The account ${email} is deactivated.`);
    user.platformRole = 'platform_admin';
    if (user.approvalStatus !== 'approved') {
      user.approvalStatus = 'approved';
      user.approvalDecidedAt = now;
      user.approvalDecidedBy = null;
      user.approvalReason = null;
    }
    await user.save();
  } else {
    user = await User.create({
      fullName,
      email,
      // Nobody knows this password; the founder sets their own through the link.
      passwordHash: await hashPassword(generateToken(32)),
      // Not verified here: in email mode the founder confirms the address in the app.
      emailVerified: false,
      platformRole: 'platform_admin',
      approvalStatus: 'approved',
      approvalDecidedAt: now,
    });
  }

  await AuditLog.create({
    action: 'platform.founder_bootstrapped',
    target: String(user._id),
    metadata: { via: 'cli', createdAccount },
  });
  console.log(createdAccount
    ? `Created ${email} as the first platform administrator (account approved, no hospital).`
    : `${email} is now the first platform administrator (existing account, approved).`);
  printLink(email, await issuePasswordLink(user, appUrl));
}

async function passwordLink(email, appUrl) {
  const user = await User.findOne({ email }).exec();
  // Stage 1 scope: founder recovery only. Hospital accounts are not handled here.
  if (!user || user.platformRole !== 'platform_admin') {
    throw new Error(`${email} is not a platform administrator account. This command only recovers founder accounts.`);
  }
  if (!user.isActive) throw new Error(`The account ${email} is deactivated.`);
  printLink(email, await issuePasswordLink(user, appUrl));
}

async function main() {
  const command = process.argv[2];
  const email = normalizeEmail(arg('email'));
  if (!['bootstrap', 'password-link'].includes(command) || !isValidEmail(email)) throw new UsageError(USAGE);
  if (process.argv.includes('--password')) {
    throw new UsageError('Passwords are never accepted on the command line; use the printed link instead.');
  }
  if (!preexistingEnvKeys.has('MONGO_URI') || !process.env.MONGO_URI) {
    throw new UsageError('Set MONGO_URI in this shell (it is not read from a .env file).');
  }
  const appUrl = appUrlFromShell();
  // Optional extra guard: refuse to connect unless the URI names exactly this database.
  const expectedDb = arg('database');
  if (expectedDb !== undefined && databaseNameFromUri(process.env.MONGO_URI) !== expectedDb) {
    throw new UsageError(`MONGO_URI does not name the database "${expectedDb}". Nothing was changed.`);
  }

  await connectDB({ preexistingEnvKeys });
  try {
    if (command === 'bootstrap') await bootstrap(email, appUrl);
    else await passwordLink(email, appUrl);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
