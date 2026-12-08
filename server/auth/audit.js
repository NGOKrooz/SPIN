const AuditLog = require('../models/AuditLog');
const { runInBackground } = require('./background');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Inside a hospital workspace or the platform console the access mode
// ('membership', or 'platform' for a Platform Superuser) is recorded with every
// event, so hospital owners can tell superuser actions apart.
function withAccessMode(req, metadata) {
  // An explicit accessMode in the event's metadata wins over the request's.
  return req && req.accessMode ? { accessMode: req.accessMode, ...(metadata || {}) } : metadata;
}

// Records a security-relevant event. Callers must not pass secrets.
//
// On a request that recordRequest() already recorded, the first event is
// merged into that request's record (one entry per change, never two). Any
// further events in the same request get their own entries.
//
// Failures are logged, never thrown, so auditing cannot break the action being
// audited. That is safe for state-changing requests because recordRequest()
// wrote their record before the change ran; elsewhere (sign-in, sign-out) a
// lost event leaves no unrecorded change behind.
async function audit(req, action, { organization = null, target = null, metadata = null, actor } = {}) {
  try {
    const merged = withAccessMode(req, metadata);
    const pending = req && req.requestAudit;
    if (pending && !pending.merged) {
      pending.merged = true;
      const set = { action };
      if (target) set.target = String(target);
      if (organization) set.organization = organization;
      if (actor !== undefined) set.actor = actor;
      Object.entries(merged || {}).forEach(([key, value]) => {
        if (value !== undefined) set[`metadata.${key}`] = value;
      });
      await AuditLog.updateOne({ _id: pending.id }, { $set: set }).exec();
      return;
    }
    await AuditLog.create({
      action,
      actor: actor !== undefined ? actor : (req && req.user ? req.user._id : null),
      organization: organization || (req && (req.organizationId || req.auditOrganization)) || null,
      target: target ? String(target) : null,
      metadata: merged,
      ip: String((req && req.ip) || ''),
    });
  } catch (err) {
    console.error(`[audit] Failed to record ${action}: ${err.message}`);
  }
}

// Write-ahead audit for state-changing requests. The record (who, which
// hospital, method, path, access mode) is stored BEFORE the handler runs; if
// it cannot be stored the request is refused and nothing changes. When the
// response is sent its status is added, or 'client_disconnected' if the client
// went away first (the change may still have completed).
// So a change can never succeed without a record of it. Request bodies and
// query strings are never recorded.
function recordRequest(action) {
  return async function requestAudit(req, res, next) {
    if (SAFE_METHODS.has(req.method)) return next();
    const route = String(req.originalUrl || req.url || '').split('?')[0].slice(0, 200);
    let entry;
    try {
      entry = await AuditLog.create({
        action,
        actor: req.user ? req.user._id : null,
        organization: req.organizationId || req.auditOrganization || null,
        metadata: withAccessMode(req, {}),
        request: { method: req.method, route, status: 'pending' },
        ip: String(req.ip || ''),
      });
    } catch (err) {
      console.error(`[audit] Could not record ${req.method} ${route}; request refused: ${err.message}`);
      return res.status(503).json({
        error: 'This change was not made because it could not be recorded in the audit log. Please try again.',
        code: 'AUDIT_UNAVAILABLE',
      });
    }

    req.requestAudit = { id: entry._id, merged: false };
    let settled = false;
    const settle = (status) => {
      if (settled) return;
      settled = true;
      runInBackground('request audit outcome', () => AuditLog.updateOne(
        { _id: entry._id },
        { $set: { 'request.status': status } }
      ).exec());
    };
    res.on('finish', () => settle(res.statusCode));
    res.on('close', () => settle(res.writableFinished ? res.statusCode : 'client_disconnected'));
    return next();
  };
}

module.exports = { audit, recordRequest };
