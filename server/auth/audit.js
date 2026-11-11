const AuditLog = require('../models/AuditLog');

// Records a security-relevant event. Failures are logged, never thrown, so
// auditing cannot break the action being audited. Callers must not pass secrets.
async function audit(req, action, { organization = null, target = null, metadata = null, actor } = {}) {
  try {
    await AuditLog.create({
      action,
      actor: actor !== undefined ? actor : (req && req.user ? req.user._id : null),
      organization: organization || (req && req.organizationId) || null,
      target: target ? String(target) : null,
      metadata,
      ip: String((req && req.ip) || ''),
    });
  } catch (err) {
    console.error(`[audit] Failed to record ${action}: ${err.message}`);
  }
}

module.exports = { audit };
