const mongoose = require('mongoose');

// A hospital / healthcare institution workspace. Platform-level model: it is
// not tenant-scoped itself, access is mediated through Membership.
const OrganizationSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  shortName: { type: String, required: true, trim: true },
  slug: { type: String, required: true, lowercase: true, trim: true },
  // Normalized name + location, used to stop the same hospital registering twice.
  identityKey: { type: String, required: true },
  country: { type: String, required: true, trim: true },
  state: { type: String, required: true, trim: true },
  city: { type: String, required: true, trim: true },
  contactEmail: { type: String, required: true, lowercase: true, trim: true },
  contactPhone: { type: String, default: '', trim: true },
  address: { type: String, default: '', trim: true },
  institutionType: { type: String, default: '', trim: true },
  department: { type: String, default: '', trim: true },
  logo: {
    data: { type: Buffer, select: false },
    contentType: { type: String, default: null },
    updatedAt: { type: Date, default: null },
  },
  status: { type: String, enum: ['active', 'suspended'], default: 'active' },
  // Set by a Platform Superuser from the platform console (routes/platform.js).
  suspendedAt: { type: Date, default: null },
  suspendedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  suspensionReason: { type: String, default: null, trim: true },
  settings: {
    dashboardTitle: { type: String, default: 'Internship Scheduler' },
    timezone: { type: String, default: 'Africa/Lagos' },
  },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

OrganizationSchema.index({ slug: 1 }, { unique: true });
OrganizationSchema.index({ identityKey: 1 }, { unique: true });

OrganizationSchema.pre('save', function () {
  this.updatedAt = new Date();
});

OrganizationSchema.methods.toPublicJSON = function toPublicJSON() {
  const hasLogo = Boolean(this.logo && this.logo.contentType);
  return {
    id: String(this._id),
    name: this.name,
    shortName: this.shortName,
    slug: this.slug,
    country: this.country,
    state: this.state,
    city: this.city,
    contactEmail: this.contactEmail,
    contactPhone: this.contactPhone,
    address: this.address,
    institutionType: this.institutionType,
    department: this.department,
    status: this.status,
    settings: this.settings,
    logoUrl: hasLogo
      ? `/api/public/organizations/${this._id}/logo?v=${new Date(this.logo.updatedAt || this.updatedAt).getTime()}`
      : null,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

module.exports = mongoose.model('Organization', OrganizationSchema);
