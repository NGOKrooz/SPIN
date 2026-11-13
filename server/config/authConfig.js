// Registration and email configuration. checkAuthConfiguration() runs at startup
// (index.js) and stops the server on any problem it reports.

const REGISTRATION_MODES = ['open', 'invite_only'];

// Unset means "open". An unrecognised value is reported as an error and, should
// it ever be read anyway, fails closed: it never opens registration.
function parseRegistrationMode(value) {
  if (value === undefined || value === null || String(value).trim() === '') return { mode: 'open' };
  const mode = String(value).trim().toLowerCase();
  if (REGISTRATION_MODES.includes(mode)) return { mode };
  return {
    mode: 'invite_only',
    error: `REGISTRATION_MODE must be one of: ${REGISTRATION_MODES.join(', ')} (got "${value}")`,
  };
}

const registrationMode = () => parseRegistrationMode(process.env.REGISTRATION_MODE).mode;

// Returns a list of problems that must prevent startup.
function checkAuthConfiguration(env = process.env) {
  const errors = [];
  const { error } = parseRegistrationMode(env.REGISTRATION_MODE);
  if (error) errors.push(error);

  if (env.NODE_ENV === 'production') {
    // Email verification is mandatory, so production cannot run without email.
    if (!env.RESEND_API_KEY) errors.push('RESEND_API_KEY is required in production (verification and password-reset emails)');
    if (!/[^\s@<]+@[^\s@>]+\.[^\s@>]+/.test(env.EMAIL_FROM || '')) {
      errors.push('EMAIL_FROM is required in production, e.g. "SPIN <no-reply@your-domain>"');
    }
    if (!/^https:\/\/[^\s/]+/i.test(env.APP_URL || '')) {
      errors.push('APP_URL must be the public https URL of the app in production (used in email links)');
    }
  }
  return errors;
}

module.exports = {
  REGISTRATION_MODES,
  parseRegistrationMode,
  registrationMode,
  checkAuthConfiguration,
};
