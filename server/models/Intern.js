const mongoose = require('mongoose');
const tenantPlugin = require('../tenancy/tenantPlugin');

const InternSchema = new mongoose.Schema({
  name: { type: String, required: true },
  gender: { type: String, enum: ['Male', 'Female'], required: true },
  batch: { type: String, enum: ['A', 'B'], required: true },
  phone: { type: String, default: '' },
  status: {
    type: String,
    enum: ['active', 'pending', 'extended', 'completed', 'inactive', 'Active', 'Pending', 'Extended', 'Completed', 'Inactive', ''],
    default: 'active'
  },
  startDate: { type: Date, required: true },
  currentUnit: { type: mongoose.Schema.Types.ObjectId, ref: 'Unit' },
  rotationHistory: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Rotation' }],
  manualExtensionDays: { type: Number, default: 0 },
  autoExtensionDays: { type: Number, default: 0 },
  extensionDays: { type: Number, default: 0 },
  totalExtensionDays: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

InternSchema.set('collection', 'interns');
InternSchema.set('toJSON', { virtuals: true });
InternSchema.set('toObject', { virtuals: true });

InternSchema.pre('save', function () {
  this.updatedAt = new Date();
});

InternSchema.plugin(tenantPlugin);

module.exports = mongoose.model('Intern', InternSchema);
