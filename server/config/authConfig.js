// Registration, account-verification and email configuration.
// checkAuthConfiguration() runs at startup (index.js) and stops the server on
// any problem it reports.

const REGISTRATION_MODES = ['open', 'invite_only'];
const VERIFICATION_MODES = ['email', 'manual_approval'];

// Hosts that serve the production app. Manual approval is refused there even if
// a deployment were misconfigured to claim it is staging.
const PRODUCTION_APP_ORIGINS = ['https://spin-j3qw.onrender.com'];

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

const appOrigin = (value) => {
  try {
    return value ? new URL(value).origin : '';
  } catch (err) {
    return '';
  }
};

// How a new account proves itself before it may open a hospital workspace:
//  - "email" (default, and the only mode allowed in production): verify the
//    email address through the emailed link.
//  - "manual_approval" (staging only, when no email domain is available): a
//    platform administrator approves the registration. Requires
//    SPIN_ENVIRONMENT=staging and a non-production APP_URL.
// Anything invalid falls back to "email" and is reported as a startup error.
function parseVerificationMode(env = process.env) {
  const raw = env.ACCOUNT_VERIFICATION_MODE;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { mode: 'email' };
  const mode = String(raw).trim().toLowerCase();
  if (!VERIFICATION_MODES.includes(mode)) {
    return { mode: 'email', error: `ACCOUNT_VERIFICATION_MODE must be one of: ${VERIFICATION_MODES.join(', ')} (got "${raw}")` };
  }
  if (mode === 'manual_approval') {
    if (String(env.SPIN_ENVIRONMENT || '').trim().toLowerCase() !== 'staging') {
      return { mode: 'email', error: 'ACCOUNT_VERIFICATION_MODE=manual_approval is only allowed when SPIN_ENVIRONMENT=staging' };
    }
    if (PRODUCTION_APP_ORIGINS.includes(appOrigin(env.APP_URL))) {
      return { mode: 'email', error: 'ACCOUNT_VERIFICATION_MODE=manual_approval is not allowed on the production app URL' };
    }
  }
  return { mode };
}

const verificationMode = () => parseVerificationMode(process.env).mode;

// Returns a list of problems that must prevent startup.
function checkAuthConfiguration(env = process.env) {
  const errors = [];
  const registration = parseRegistrationMode(env.REGISTRATION_MODE);
  if (registration.error) errors.push(registration.error);
  const verification = parseVerificationMode(env);
  if (verification.error) errors.push(verification.error);

  if (env.NODE_ENV === 'production') {
    // With email verification, production cannot run without email. Manual
    // approval (staging only) works without an email provider.
    if (verification.mode === 'email') {
      if (!env.RESEND_API_KEY) errors.push('RESEND_API_KEY is required in production (verification and password-reset emails)');
      if (!/[^\s@<]+@[^\s@>]+\.[^\s@>]+/.test(env.EMAIL_FROM || '')) {
        errors.push('EMAIL_FROM is required in production, e.g. "SPIN <no-reply@your-domain>"');
      }
    }
    if (!/^https:\/\/[^\s/]+/i.test(env.APP_URL || '')) {
      errors.push('APP_URL must be the public https URL of the app in production (used in email links)');
    }
  }
  return errors;
}

module.exports = {
  REGISTRATION_MODES,
  VERIFICATION_MODES,
  PRODUCTION_APP_ORIGINS,
  parseRegistrationMode,
  registrationMode,
  parseVerificationMode,
  verificationMode,
  checkAuthConfiguration,
};
