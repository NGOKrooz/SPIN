const mongoose = require('mongoose');

// Invitation to become a Platform Superuser. Created only by an existing
// superuser (there is no public way to obtain one). Single-use and expiring;
// only the token hash is stored. Separate from hospital staff invitations.
const PlatformInvitationSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true },
  tokenHash: { type: String, required: true },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // 'email': the link went to the invitee's inbox. 'manual': email is not
  // available (staging), so the link was shown once to the inviting superuser
  // to hand over in person; accepting it does not verify the email address.
  delivery: { type: String, enum: ['email', 'manual'], required: true },
  expiresAt: { type: Date, required: true },
  acceptedAt: { type: Date, default: null },
  acceptedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  revokedAt: { type: Date, default: null },
  revokedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  createdAt: { type: Date, default: Date.now },
});

PlatformInvitationSchema.index({ tokenHash: 1 }, { unique: true });
PlatformInvitationSchema.index({ email: 1, createdAt: -1 });

PlatformInvitationSchema.methods.isUsable = function isUsable(now = new Date()) {
  return !this.acceptedAt && !this.revokedAt && this.expiresAt > now;
};

module.exports = mongoose.model('PlatformInvitation', PlatformInvitationSchema);
