const ExtensionReason = require('../models/ExtensionReason');

async function createExtensionReason(internId, daysAdded, reason = '') {
  const reasonDoc = await ExtensionReason.create({ intern: internId, daysAdded, reason });
  return reasonDoc;
}

async function getExtensionHistory(internId = null) {
  const query = internId ? { intern: internId } : {};
  return await ExtensionReason.find(query).populate('intern').sort({ createdAt: -1 }).limit(50).exec();
}

const startOfDay = (d) => {
  const v = new Date(d);
  v.setHours(0, 0, 0, 0);
  return v;
};

// Days of this rotation's extension already added to the intern's banked
// totalExtensionDays. Recorded on the rotation since the accounting fix. For
// older rotations it is reconstructed from the Extend log: the old Extend route
// banked exactly the logged days, and the old Remove route never unbanked.
async function getBankedExtensionDays(rotation) {
  const recorded = Number(rotation?.bankedExtensionDays);
  if (rotation?.bankedExtensionDays !== undefined && rotation?.bankedExtensionDays !== null
    && Number.isFinite(recorded) && recorded >= 0) {
    return { days: recorded, source: 'recorded' };
  }
  const internId = rotation?.intern?._id || rotation?.intern;
  if (!internId || !rotation?.startDate) return { days: 0, source: 'extension-log' };
  const rows = await ExtensionReason.find({
    intern: internId,
    createdAt: { $gte: startOfDay(rotation.startDate) },
  }).select('daysAdded').lean().exec();
  const days = rows.reduce((sum, row) => sum + Math.max(0, Number(row.daysAdded) || 0), 0);
  return { days, source: 'extension-log' };
}

module.exports = {
  createExtensionReason,
  getExtensionHistory,
  getBankedExtensionDays,
};
