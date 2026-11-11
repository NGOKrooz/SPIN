const mongoose = require('mongoose');

// Security audit trail for authentication and administrative actions.
// Separate from the operational ActivityLog shown on the dashboard, and never
// contains passwords, tokens or other secrets.
const AuditLogSchema = new mongoose.Schema({
  action: { type: String, required: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null },
  target: { type: String, default: null },
  metadata: { type: mongoose.Schema.Types.Mixed, default: null },
  ip: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
});

AuditLogSchema.index({ organization: 1, createdAt: -1 });

module.exports = mongoose.model('AuditLog', AuditLogSchema);
