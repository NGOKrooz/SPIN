const mongoose = require('mongoose');

// An individual person. Organization access lives in Membership so one
// identity can belong to several hospitals without being duplicated.
const UserSchema = new mongoose.Schema({
  fullName: { type: String, required: true, trim: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true, select: false },
  emailVerified: { type: Boolean, default: false },
  // When the latest verification email went out; claimed atomically to rate-limit resends.
  verificationEmailSentAt: { type: Date, default: null },
  isActive: { type: Boolean, default: true },
  // Only assignable through server/scripts/grantPlatformAdmin.js, never via the API.
  platformRole: { type: String, enum: ['platform_admin', null], default: null },
  lastLoginAt: { type: Date, default: null },
  passwordChangedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

UserSchema.index({ email: 1 }, { unique: true });

UserSchema.pre('save', function () {
  this.updatedAt = new Date();
});

UserSchema.methods.toPublicJSON = function toPublicJSON() {
  return {
    id: String(this._id),
    fullName: this.fullName,
    email: this.email,
    emailVerified: this.emailVerified,
    isActive: this.isActive,
    isPlatformAdmin: this.platformRole === 'platform_admin',
    lastLoginAt: this.lastLoginAt,
    createdAt: this.createdAt,
  };
};

module.exports = mongoose.model('User', UserSchema);
