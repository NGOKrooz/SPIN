const mongoose = require('mongoose');
const { ORG_ROLES } = require('../auth/permissions');

// Staff invitation into one organization. Single-use and expiring; only the
// token hash is stored. organization is always taken from the inviter's
// authenticated context, never from the request body.
const InvitationSchema = new mongoose.Schema({
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  role: { type: String, enum: ORG_ROLES, required: true },
  tokenHash: { type: String, required: true },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  expiresAt: { type: Date, required: true },
  acceptedAt: { type: Date, default: null },
  acceptedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  revokedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

InvitationSchema.index({ tokenHash: 1 }, { unique: true });
InvitationSchema.index({ organization: 1, email: 1 });

InvitationSchema.methods.isUsable = function isUsable(now = new Date()) {
  return !this.acceptedAt && !this.revokedAt && this.expiresAt > now;
};

module.exports = mongoose.model('Invitation', InvitationSchema);
