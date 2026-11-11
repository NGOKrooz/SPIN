const mongoose = require('mongoose');
const tenantPlugin = require('../tenancy/tenantPlugin');

const SettingSchema = new mongoose.Schema({
  key: { type: String, required: true },
  value: { type: mongoose.Schema.Types.Mixed, default: null },
  updatedAt: { type: Date, default: Date.now }
});

SettingSchema.pre('save', function () {
  this.updatedAt = new Date();
});

SettingSchema.plugin(tenantPlugin);
// Setting keys are unique per organization.
SettingSchema.index({ organizationId: 1, key: 1 }, { unique: true });

module.exports = mongoose.model('Setting', SettingSchema);
