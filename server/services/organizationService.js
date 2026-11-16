const mongoose = require('mongoose');

const Organization = require('../models/Organization');
const User = require('../models/User');
const Membership = require('../models/Membership');

class RegistrationError extends Error {
  constructor(message, status = 400, field = null) {
    super(message);
    this.status = status;
    this.field = field;
  }
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function slugify(value) {
  return normalizeText(value).replace(/\s+/g, '-').slice(0, 48).replace(/-+$/g, '') || 'hospital';
}

// Same institution name in the same city/state/country counts as a duplicate.
function buildIdentityKey({ name, country, state, city }) {
  return [name, city, state, country].map(normalizeText).join('|');
}

const RESERVED_SLUGS = new Set(['api', 'admin', 'platform', 'login', 'register', 'settings', 'spin', 'www']);

async function generateUniqueSlug(base) {
  const root = RESERVED_SLUGS.has(base) ? `${base}-hospital` : base;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = attempt === 0 ? root : `${root}-${attempt + 1}`;
    // eslint-disable-next-line no-await-in-loop
    const exists = await Organization.exists({ slug: candidate });
    if (!exists) return candidate;
  }
  return `${root}-${Date.now().toString(36)}`;
}

let transactionSupport = null;

async function supportsTransactions() {
  if (transactionSupport !== null) return transactionSupport;
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    transactionSupport = Boolean(hello.setName || hello.msg === 'isdbgrid');
  } catch (err) {
    transactionSupport = false;
  }
  return transactionSupport;
}

function duplicateKeyError(err) {
  if (!err || err.code !== 11000) return null;
  const key = Object.keys(err.keyPattern || err.keyValue || {})[0] || '';
  if (key === 'email') return new RegistrationError('An account with this email already exists. Sign in instead, or use a different email.', 409, 'adminEmail');
  if (key === 'identityKey') return new RegistrationError('This hospital is already registered on SPIN. Ask its administrator for an invitation.', 409, 'name');
  if (key === 'slug') return new RegistrationError('That workspace name is taken. Please try again.', 409, 'shortName');
  return new RegistrationError('This registration conflicts with an existing record.', 409);
}

// Creates organization + owner user + owner membership atomically.
// Input must already be validated and normalized by the route.
async function registerOrganization(input) {
  const identityKey = buildIdentityKey(input);

  // Friendly pre-checks; the unique indexes remain the real guarantee against races.
  if (await User.exists({ email: input.adminEmail })) {
    throw new RegistrationError('An account with this email already exists. Sign in instead, or use a different email.', 409, 'adminEmail');
  }
  if (await Organization.exists({ identityKey })) {
    throw new RegistrationError('This hospital is already registered on SPIN. Ask its administrator for an invitation.', 409, 'name');
  }

  const slug = await generateUniqueSlug(slugify(input.shortName));

  const orgDoc = {
    name: input.name,
    shortName: input.shortName,
    slug,
    identityKey,
    country: input.country,
    state: input.state,
    city: input.city,
    contactEmail: input.contactEmail,
    contactPhone: input.contactPhone || '',
    address: input.address || '',
    institutionType: input.institutionType || '',
    department: input.department || '',
    settings: { dashboardTitle: 'Internship Scheduler' },
  };
  const userDoc = {
    fullName: input.adminName,
    email: input.adminEmail,
    passwordHash: input.passwordHash,
    approvalStatus: input.approvalStatus || null,
  };

  if (await supportsTransactions()) {
    const session = await mongoose.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        const [organization] = await Organization.create([orgDoc], { session });
        const [user] = await User.create([userDoc], { session });
        await Membership.create([{ user: user._id, organization: organization._id, role: 'owner' }], { session });
        result = { organization, user };
      });
      return result;
    } catch (err) {
      throw duplicateKeyError(err) || err;
    } finally {
      await session.endSession();
    }
  }

  // Standalone MongoDB (local development): compensate manually on failure.
  let organization = null;
  let user = null;
  try {
    organization = await Organization.create(orgDoc);
    user = await User.create(userDoc);
    await Membership.create({ user: user._id, organization: organization._id, role: 'owner' });
    return { organization, user };
  } catch (err) {
    if (user) await User.deleteOne({ _id: user._id }).catch(() => {});
    if (organization) {
      await Membership.deleteMany({ organization: organization._id }).catch(() => {});
      await Organization.deleteOne({ _id: organization._id }).catch(() => {});
    }
    throw duplicateKeyError(err) || err;
  }
}

module.exports = {
  RegistrationError,
  registerOrganization,
  buildIdentityKey,
  slugify,
  generateUniqueSlug,
  supportsTransactions,
};
