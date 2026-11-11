const { AsyncLocalStorage } = require('async_hooks');
const mongoose = require('mongoose');

// Request-scoped tenant context. Every tenant-owned query must run inside
// runWithTenant(); the tenant plugin refuses to execute queries without it,
// so a forgotten filter fails loudly instead of leaking another hospital's data.
const storage = new AsyncLocalStorage();

class TenantContextError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TenantContextError';
    this.status = 500;
  }
}

function toObjectId(value) {
  if (!value) return null;
  if (value instanceof mongoose.Types.ObjectId) return value;
  if (!mongoose.Types.ObjectId.isValid(String(value))) {
    throw new TenantContextError('Invalid organization id for tenant context');
  }
  return new mongoose.Types.ObjectId(String(value));
}

// A Mongoose Query is lazy: returned unexecuted, it would run later, outside
// the scope. Execute it inside the scope instead.
function runInScope(store, fn) {
  return storage.run(store, () => {
    const result = fn();
    return result instanceof mongoose.Query ? result.exec() : result;
  });
}

function runWithTenant(organizationId, fn) {
  const orgId = toObjectId(organizationId);
  if (!orgId) throw new TenantContextError('runWithTenant requires an organization id');
  return runInScope({ organizationId: orgId, bypass: false }, fn);
}

// Explicit, greppable escape hatch for migrations and platform tooling.
// Never call this from request handlers serving tenant users.
function runWithoutTenantScope(reason, fn) {
  if (!reason) throw new TenantContextError('runWithoutTenantScope requires a reason');
  return runInScope({ organizationId: null, bypass: true, reason }, fn);
}

function getTenantContext() {
  return storage.getStore() || null;
}

function getTenantId() {
  const ctx = getTenantContext();
  return ctx && ctx.organizationId ? ctx.organizationId : null;
}

module.exports = {
  TenantContextError,
  runWithTenant,
  runWithoutTenantScope,
  getTenantContext,
  getTenantId,
};
