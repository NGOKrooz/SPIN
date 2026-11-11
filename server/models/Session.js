const mongoose = require('mongoose');

// Server-side session. Only a SHA-256 hash of the cookie token is stored, so a
// database read does not yield usable session credentials.
const SessionSchema = new mongoose.Schema({
  tokenHash: { type: String, required: true },
  csrfToken: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  activeOrganization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null },
  createdAt: { type: Date, default: Date.now },
  lastSeenAt: { type: Date, default: Date.now },
  idleExpiresAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date, default: null },
  userAgent: { type: String, default: '' },
  ip: { type: String, default: '' },
});

SessionSchema.index({ tokenHash: 1 }, { unique: true });
SessionSchema.index({ user: 1 });
// Let MongoDB purge sessions once their absolute lifetime has passed.
SessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('Session', SessionSchema);
