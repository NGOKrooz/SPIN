const mongoose = require('mongoose');
const tenantPlugin = require('../tenancy/tenantPlugin');

const RotationSchema = new mongoose.Schema({
  intern: { type: mongoose.Schema.Types.ObjectId, ref: 'Intern', required: true },
  unit: { type: mongoose.Schema.Types.ObjectId, ref: 'Unit', required: true },
  startDate: { type: Date, required: true },
  baseDuration: { type: Number },
  extensionDays: { type: Number, default: 0 },
  // Split of extensionDays. No defaults: records written before these fields
  // existed simply lack them and are derived from their dates instead.
  manualExtensionDays: { type: Number },
  autoExtensionDays: { type: Number },
  // How many of this rotation's extension days are already in the intern's
  // banked total (Extend adds, Remove subtracts, completion banks the rest).
  // Missing on older records; see extensionService.getBankedExtensionDays.
  bankedExtensionDays: { type: Number },
  duration: { type: Number, default: 20 },
  endDate: { type: Date },
  status: { type: String, enum: ['active', 'upcoming', 'completed', 'awaiting_confirmation'], default: 'active' },
  workflowState: { type: String, enum: ['pending_confirmation'], default: null },
  createdAt: { type: Date, default: Date.now }
});

RotationSchema.plugin(tenantPlugin);

module.exports = mongoose.model('Rotation', RotationSchema);
