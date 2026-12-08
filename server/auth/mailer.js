const fs = require('fs');
const path = require('path');

// Outbound email. Uses the Resend HTTP API when RESEND_API_KEY is set.
// Without a provider:
//  - test: messages are captured in memory (getTestOutbox)
//  - development: messages are written to server/.dev-outbox/ (gitignored)
//  - production: nothing is sent and the caller is told so; links are never logged.

const testOutbox = [];

function appUrl() {
  return (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

function isConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

async function sendViaResend({ to, subject, text, html }) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, text, html }),
    // A hung provider must not hold up registration or password reset.
    signal: AbortSignal.timeout(Number(process.env.EMAIL_TIMEOUT_MS) || 10000),
  });
  if (!response.ok) {
    throw new Error(`Email provider responded with status ${response.status}`);
  }
}

// Returns { delivered: boolean, channel: string }.
async function sendMail(message) {
  if (process.env.NODE_ENV === 'test') {
    testOutbox.push({ ...message, sentAt: new Date() });
    return { delivered: true, channel: 'test-outbox' };
  }

  if (isConfigured()) {
    try {
      await sendViaResend(message);
      return { delivered: true, channel: 'email' };
    } catch (err) {
      console.error(`[mailer] Failed to send "${message.subject}": ${err.message}`);
      return { delivered: false, channel: 'email' };
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    const dir = path.join(__dirname, '..', '.dev-outbox');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${message.subject.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.txt`);
    fs.writeFileSync(file, `To: ${message.to}\nSubject: ${message.subject}\n\n${message.text}\n`);
    console.warn(`[mailer] No email provider configured; development email written to ${path.relative(process.cwd(), file)}`);
    return { delivered: false, channel: 'dev-outbox' };
  }

  console.warn(`[mailer] No email provider configured (RESEND_API_KEY / EMAIL_FROM); "${message.subject}" was not sent.`);
  return { delivered: false, channel: 'none' };
}

// Without a provider in development, messages land in server/.dev-outbox/; the
// caller may treat that as delivered.
const deliveryAccepted = (delivery) => delivery.delivered || delivery.channel === 'dev-outbox';
const deliveryStatus = (delivery) => {
  if (delivery.delivered) return 'sent';
  return delivery.channel === 'dev-outbox' ? 'dev_outbox' : 'not_sent';
};

function sendPasswordReset({ to, token }) {
  const link = `${appUrl()}/reset-password?token=${encodeURIComponent(token)}`;
  return sendMail({
    to,
    subject: 'Reset your SPIN password',
    text: `A password reset was requested for your SPIN account.\n\nReset your password: ${link}\n\nThis link expires in 1 hour and can be used once. If you did not request this, you can ignore this email.`,
  });
}

function sendEmailVerification({ to, token }) {
  const link = `${appUrl()}/verify-email?token=${encodeURIComponent(token)}`;
  return sendMail({
    to,
    subject: 'Verify your SPIN email address',
    text: `Confirm your email address for SPIN: ${link}\n\nThis link expires in 48 hours.`,
  });
}

function invitationLink(token) {
  return `${appUrl()}/accept-invite?token=${encodeURIComponent(token)}`;
}

function sendInvitation({ to, token, organizationName, inviterName, role }) {
  return sendMail({
    to,
    subject: `You've been invited to ${organizationName} on SPIN`,
    text: `${inviterName} invited you to join ${organizationName} on SPIN as ${role.replace('_', ' ')}.\n\nAccept the invitation: ${invitationLink(token)}\n\nThis invitation expires in 7 days and can be used once.`,
  });
}

function platformInvitationLink(token) {
  return `${appUrl()}/accept-platform-invite?token=${encodeURIComponent(token)}`;
}

function sendPlatformInvitation({ to, token, inviterName, hours }) {
  return sendMail({
    to,
    subject: 'You have been invited to administer the SPIN platform',
    text: `${inviterName} invited you to become a SPIN Platform Superuser, with full access to every hospital workspace on SPIN.\n\nAccept the invitation: ${platformInvitationLink(token)}\n\nThis invitation expires in ${hours} hours and can be used once. If you did not expect it, ignore this email.`,
  });
}

module.exports = {
  isConfigured,
  deliveryAccepted,
  deliveryStatus,
  sendMail,
  sendPasswordReset,
  sendEmailVerification,
  sendInvitation,
  invitationLink,
  sendPlatformInvitation,
  platformInvitationLink,
  getTestOutbox: () => testOutbox,
  clearTestOutbox: () => { testOutbox.length = 0; },
};
