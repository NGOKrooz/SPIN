#!/usr/bin/env node
/*
 * Issues a single-use, 7-day invitation into an existing organization, for
 * operators bootstrapping a workspace (e.g. the first UNTH owner after the
 * multi-tenant migration). No password is created or shared: the invitee sets
 * their own when accepting.
 *
 *   node scripts/inviteOrganizationMember.js --org unth --email head@unth.example --role owner
 *
 * The invitation link is printed once to this terminal and is not stored anywhere
 * in readable form. Treat it like a password until it has been used.
 */
// Snapshot the real environment first: remote databases need SPIN_ALLOW_REMOTE_DATABASE=true there.
const { snapshotEnvKeys, assertDatabaseTargetAllowed } = require('../config/databaseSafety');
const preexistingEnvKeys = snapshotEnvKeys();
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const mongoose = require('mongoose');

const Organization = require('../models/Organization');
const Invitation = require('../models/Invitation');
const User = require('../models/User');
const Membership = require('../models/Membership');
const AuditLog = require('../models/AuditLog');
const { ORG_ROLES } = require('../auth/permissions');
const { normalizeEmail, isValidEmail, generateToken, hashToken } = require('../auth/credentials');
const mailer = require('../auth/mailer');

function arg(name) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const slug = String(arg('org') || '').toLowerCase();
  const email = normalizeEmail(arg('email'));
  const role = arg('role') || 'owner';
  if (!slug || !isValidEmail(email) || !ORG_ROLES.includes(role)) {
    throw new Error(`Usage: --org <slug> --email <email> --role <${ORG_ROLES.join('|')}>`);
  }

  assertDatabaseTargetAllowed(process.env.MONGO_URI, { preexistingKeys: preexistingEnvKeys });
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  try {
    const org = await Organization.findOne({ slug }).exec();
    if (!org) throw new Error(`Organization "${slug}" not found. Run the migration first.`);

    const user = await User.findOne({ email }).exec();
    if (user && (await Membership.exists({ user: user._id, organization: org._id, status: 'active' }))) {
      throw new Error(`${email} is already an active member of ${org.name}`);
    }

    // Bootstrapping is an operator action; record a system inviter.
    const operator = await User.findOne({ platformRole: 'platform_admin' }).exec();
    await Invitation.updateMany({ organization: org._id, email, acceptedAt: null, revokedAt: null }, { revokedAt: new Date() });
    const token = generateToken(32);
    const invitation = await Invitation.create({
      organization: org._id,
      email,
      role,
      tokenHash: hashToken(token),
      invitedBy: operator ? operator._id : new mongoose.Types.ObjectId('000000000000000000000000'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    await AuditLog.create({
      action: 'organization.invitation_created_by_operator',
      organization: org._id,
      target: String(invitation._id),
      metadata: { email, role, via: 'cli' },
    });

    const delivery = await mailer.sendInvitation({ to: email, token, organizationName: org.name, inviterName: 'The SPIN team', role });
    console.log(`\nInvitation created for ${email} as ${role} in ${org.name}.`);
    console.log(delivery.delivered ? 'An invitation email was sent.' : 'No email was sent (email provider not configured).');
    console.log(`\nInvitation link (single use, expires ${invitation.expiresAt.toISOString()}):\n${mailer.invitationLink(token)}\n`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
