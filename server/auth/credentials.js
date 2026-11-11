const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS) || 12;
const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 128;

// Precomputed so login with an unknown email still spends bcrypt time and does
// not reveal account existence through response timing.
const DUMMY_HASH = bcrypt.hashSync('spin-timing-equalizer-not-a-password', BCRYPT_ROUNDS);

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
}

// Returns an error message, or null if the password is acceptable.
function validatePasswordStrength(password) {
  if (typeof password !== 'string') return 'Password is required';
  if (password.length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Password must be at most ${MAX_PASSWORD_LENGTH} characters`;
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Password must contain both letters and numbers';
  }
  return null;
}

async function hashPassword(password) {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

async function verifyPassword(password, hash) {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
    await bcrypt.compare('x', DUMMY_HASH);
    return false;
  }
  return bcrypt.compare(password, hash || DUMMY_HASH);
}

function generateToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  normalizeEmail,
  isValidEmail,
  validatePasswordStrength,
  hashPassword,
  verifyPassword,
  generateToken,
  hashToken,
  safeEqual,
};
