const mongoose = require('mongoose');

// Single-use, time-limited tokens for password reset and email verification.
// Only the hash is stored.
const AuthTokenSchema = new mongoose.Schema({
  type: { type: String, enum: ['password_reset', 'email_verification'], required: true },
  tokenHash: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  expiresAt: { type: Date, required: true },
  usedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

AuthTokenSchema.index({ tokenHash: 1 }, { unique: true });
AuthTokenSchema.index({ user: 1, type: 1 });
// Keep used/expired tokens for a day for auditing, then let MongoDB drop them.
AuthTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

module.exports = mongoose.model('AuthToken', AuthTokenSchema);
