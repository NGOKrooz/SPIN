const mongoose = require('mongoose');

// Security audit trail for authentication and administrative actions.
// Separate from the operational ActivityLog shown on the dashboard, and never
// contains passwords, tokens, request bodies or other secrets.
const AuditLogSchema = new mongoose.Schema({
  action: { type: String, required: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null },
  target: { type: String, default: null },
  metadata: { type: mongoose.Schema.Types.Mixed, default: null },
  // For state-changing requests (auth/audit.js recordRequest): written before
  // the change runs, then completed with the HTTP status, or 'client_disconnected'
  // if the client went away first (the change may or may not have completed). 'pending' means the outcome could not be recorded.
  request: {
    type: new mongoose.Schema({
      method: { type: String, required: true },
      route: { type: String, required: true },
      status: { type: mongoose.Schema.Types.Mixed, default: 'pending' },
    }, { _id: false }),
    default: null,
  },
  ip: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
});

AuditLogSchema.index({ organization: 1, createdAt: -1 });
// Platform console: newest-first browsing and action-prefix filters.
AuditLogSchema.index({ createdAt: -1 });
AuditLogSchema.index({ action: 1, createdAt: -1 });

module.exports = mongoose.model('AuditLog', AuditLogSchema);
