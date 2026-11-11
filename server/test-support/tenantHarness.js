const mongoose = require('mongoose');
const { runWithTenant } = require('../tenancy/tenantContext');

// Fixed organization used by the pre-multi-tenancy regression suites, which
// exercise services and routes directly rather than through authentication.
const LEGACY_TEST_ORG_ID = new mongoose.Types.ObjectId('64b000000000000000000001');

// Returns an `it` that runs each test body inside the given tenant scope, so
// existing test bodies run unchanged against tenant-scoped models.
function tenantScopedIt(organizationId = LEGACY_TEST_ORG_ID, baseIt = global.it) {
  const wrap = (fn) => (fn ? () => runWithTenant(organizationId, fn) : fn);
  const scoped = (name, fn, timeout) => baseIt(name, wrap(fn), timeout);
  scoped.only = (name, fn, timeout) => baseIt.only(name, wrap(fn), timeout);
  scoped.skip = baseIt.skip;
  scoped.todo = baseIt.todo;
  return scoped;
}

// Express middleware binding requests to a tenant scope, for suites that mount
// routers directly without the auth chain.
function bindTestTenant(organizationId = LEGACY_TEST_ORG_ID) {
  return (req, res, next) => runWithTenant(organizationId, () => next());
}

module.exports = { LEGACY_TEST_ORG_ID, tenantScopedIt, bindTestTenant };
