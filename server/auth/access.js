const { verificationMode } = require('../config/authConfig');

// Whether a signed-in account may open hospital workspaces, and why not.
// The single source of truth for that decision: used by requireOrganization
// (every hospital route) and reported in the session payload for the client.
//   ok                - may open its workspaces
//   email_unverified  - email mode: has not verified its email address yet
//   pending_approval  - manual-approval mode: waiting for a platform administrator
//   rejected          - manual-approval mode: registration was rejected
function accountAccessState(user) {
  if (!user) return 'email_unverified';
  if (verificationMode() === 'manual_approval') {
    if (user.approvalStatus === 'approved') return 'ok';
    if (user.approvalStatus === 'rejected') return 'rejected';
    return 'pending_approval';
  }
  return user.emailVerified ? 'ok' : 'email_unverified';
}

const DENIALS = {
  email_unverified: { code: 'EMAIL_NOT_VERIFIED', error: 'Verify your email address to open this workspace' },
  pending_approval: { code: 'ACCOUNT_PENDING_APPROVAL', error: 'Your registration is waiting for approval by a SPIN administrator' },
  rejected: { code: 'ACCOUNT_REJECTED', error: 'Your registration was not approved' },
};

// The 403 body for a state other than "ok".
const accessDenial = (state) => DENIALS[state] || DENIALS.email_unverified;

module.exports = { accountAccessState, accessDenial };
