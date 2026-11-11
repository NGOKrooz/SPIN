const mongoose = require('mongoose');
const { getTenantContext, TenantContextError } = require('./tenantContext');

// Mongoose plugin that makes a model tenant-owned:
//  - adds an immutable, indexed organizationId
//  - scopes every query, aggregate, insertMany and bulkWrite to the active tenant
//  - stamps new documents with the active tenant and rejects foreign ones
// Queries with no tenant context throw, unless explicitly run through
// runWithoutTenantScope() (migrations / platform tooling only).

const SCOPED_QUERY_OPS = [
  'countDocuments',
  'distinct',
  'find',
  'findOne',
  'findOneAndReplace',
  'findOneAndUpdate',
  'replaceOne',
  'updateMany',
  'updateOne',
  'deleteMany',
  'deleteOne',
  'findOneAndDelete',
];

function resolveScope(modelName) {
  const ctx = getTenantContext();
  if (ctx && ctx.bypass) return { bypass: true, orgId: null };
  if (!ctx || !ctx.organizationId) {
    throw new TenantContextError(`Tenant context required for ${modelName} operation`);
  }
  return { bypass: false, orgId: ctx.organizationId };
}

function stripOrganizationFromUpdate(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return;
  delete update.organizationId;
  for (const op of ['$set', '$setOnInsert', '$unset', '$rename', '$inc', '$push', '$addToSet']) {
    if (update[op] && typeof update[op] === 'object') {
      delete update[op].organizationId;
    }
  }
}

function assertDocBelongs(doc, orgId, modelName) {
  if (!doc.organizationId) {
    doc.organizationId = orgId;
    return;
  }
  if (String(doc.organizationId) !== String(orgId)) {
    throw new TenantContextError(`Cross-organization write rejected for ${modelName}`);
  }
}

function scopeFilter(filter, orgId) {
  return { $and: [filter || {}, { organizationId: orgId }] };
}

function tenantPlugin(schema) {
  schema.add({
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
      index: true,
    },
  });

  schema.pre(SCOPED_QUERY_OPS, function scopeQuery() {
    const { bypass, orgId } = resolveScope(this.model.modelName);
    if (bypass) return;
    // AND-ing (rather than merging) means a client-supplied organizationId in
    // the filter can only narrow results, never widen them.
    this.setQuery(scopeFilter(this.getFilter(), orgId));
    stripOrganizationFromUpdate(this.getUpdate());
  });

  schema.pre('estimatedDocumentCount', function blockUnscopedCount() {
    const { bypass } = resolveScope(this.model.modelName);
    if (!bypass) {
      throw new TenantContextError('estimatedDocumentCount cannot be tenant-scoped; use countDocuments');
    }
  });

  schema.pre('aggregate', function scopeAggregate() {
    const { bypass, orgId } = resolveScope(this.model().modelName);
    if (bypass) return;
    const pipeline = this.pipeline();
    if (pipeline.some((stage) => stage.$lookup || stage.$graphLookup || stage.$unionWith)) {
      // Joined collections would not be scoped; refuse rather than leak.
      throw new TenantContextError('Cross-collection aggregate stages are not allowed on tenant models');
    }
    pipeline.unshift({ $match: { organizationId: orgId } });
  });

  schema.pre('insertMany', function scopeInsertMany(docs) {
    const { bypass, orgId } = resolveScope(this.modelName);
    if (bypass) return;
    const list = Array.isArray(docs) ? docs : [docs];
    list.forEach((doc) => assertDocBelongs(doc, orgId, this.modelName));
  });

  schema.pre('bulkWrite', function scopeBulkWrite(ops) {
    const { bypass, orgId } = resolveScope(this.modelName);
    if (bypass) return;
    (ops || []).forEach((op) => {
      const [kind] = Object.keys(op);
      const body = op[kind];
      if (kind === 'insertOne') {
        assertDocBelongs(body.document, orgId, this.modelName);
        return;
      }
      body.filter = scopeFilter(body.filter, orgId);
      stripOrganizationFromUpdate(body.update);
      if (body.replacement) {
        body.replacement.organizationId = orgId;
      }
    });
  });

  // New documents are stamped with the active tenant. Existing documents were
  // loaded through a scoped query; they may have been loaded with a projection
  // that omits organizationId, so only a present, foreign value is rejected.
  function guardDocument(doc) {
    const modelName = doc.constructor.modelName;
    const { bypass, orgId } = resolveScope(modelName);
    if (bypass) return;
    if (doc.isNew) {
      assertDocBelongs(doc, orgId, modelName);
    } else if (doc.organizationId && String(doc.organizationId) !== String(orgId)) {
      throw new TenantContextError(`Cross-organization write rejected for ${modelName}`);
    }
  }

  schema.pre('validate', function stampTenant() {
    guardDocument(this);
  });

  schema.pre('save', function guardSave() {
    guardDocument(this);
  });
}

module.exports = tenantPlugin;
module.exports.SCOPED_QUERY_OPS = SCOPED_QUERY_OPS;
