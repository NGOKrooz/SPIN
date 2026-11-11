const mongoose = require('mongoose');
const { ORG_ROLES } = require('../auth/permissions');

// Links a User to an Organization with a role.
const MembershipSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  role: { type: String, enum: ORG_ROLES, required: true },
  status: { type: String, enum: ['active', 'deactivated'], default: 'active' },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

MembershipSchema.index({ user: 1, organization: 1 }, { unique: true });
MembershipSchema.index({ organization: 1, status: 1 });

MembershipSchema.pre('save', function () {
  this.updatedAt = new Date();
});

module.exports = mongoose.model('Membership', MembershipSchema);
