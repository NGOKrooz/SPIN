const { startOfDay, addDays, isAfter } = require('date-fns');
const Rotation = require('../models/Rotation');
const Unit = require('../models/Unit');
const Intern = require('../models/Intern');
const {
  getEligibleUnits,
  getUnitDuration,
  resolveRotationBaseDuration,
  getRotationManualExtensionDays,
  getRotationAutoExtensionDays,
} = require('./dynamicAssignmentService');
const { getBankedExtensionDays } = require('./extensionService');

const DEFAULT_ROTATION_DURATION_DAYS = 20;


/**
 * Get current rotations (active today)
 */
async function getCurrentRotations() {
  const today = startOfDay(new Date());

  return await Rotation.find({
    startDate: { $lte: today },
    endDate: { $gte: today },
  })
    .populate('intern')
    .populate('unit')
    .sort({ startDate: 1 })
    .exec();
}

/**
 * Get upcoming rotations
 */
async function getUpcomingRotations(daysAhead = 30) {
  const today = startOfDay(new Date());
  const futureDate = addDays(today, daysAhead);

  return await Rotation.find({
    startDate: { $gt: today, $lte: futureDate },
  })
    .populate('intern')
    .populate('unit')
    .sort({ startDate: 1 })
    .exec();
}

/**
 * Auto-advance rotations for an intern
 */
async function autoAdvanceRotation(internId) {
  const today = startOfDay(new Date());

  const lastRotation = await Rotation.findOne({ intern: internId })
    .sort({ endDate: -1 })
    .populate('intern')
    .populate('unit')
    .exec();

  if (!lastRotation) return false;

  if (isAfter(today, lastRotation.endDate)) {
    if (lastRotation.intern?.status === 'completed') {
      return false;
    }

    const allUnits = await Unit.find({}).sort({ order: 1 }).exec();
    if (allUnits.length === 0) return false;

    const currentUnitIndex = allUnits.findIndex(u => u._id.equals(lastRotation.unit._id));
    const nextUnitIndex = (currentUnitIndex + 1) % allUnits.length;
    const nextUnit = allUnits[nextUnitIndex];

    const duration = getUnitDuration(nextUnit);
    const nextStartDate = new Date(lastRotation.endDate);
    const nextEndDate = new Date(nextStartDate);
    nextEndDate.setDate(nextEndDate.getDate() + duration);

    await Rotation.create({
      intern: internId,
      unit: nextUnit._id,
      startDate: nextStartDate,
      duration,
      endDate: nextEndDate,
      status: 'active'
    });

    await Intern.findByIdAndUpdate(internId, { currentUnit: nextUnit._id }).exec();
    return true;
  }

  return false;
}

/**
 * Create a manual rotation assignment
 */
async function createManualRotation(data) {
  const { internId, unitId } = data;
  const unit = await Unit.findById(unitId).exec();
  const duration = getUnitDuration(unit);
  let startDate = data.startDate ? new Date(data.startDate) : new Date();
  if (Number.isNaN(startDate.getTime())) {
    startDate = new Date();
  }

  let endDate = data.endDate ? new Date(data.endDate) : new Date(startDate);
  if (!data.endDate || Number.isNaN(endDate.getTime())) {
    endDate = new Date(startDate);
    endDate.setDate(endDate.getDate() + duration);
  }

  const today = startOfDay(new Date());
  const rotationStart = startOfDay(startDate);
  const status = rotationStart > today ? 'upcoming' : 'active';

  return await Rotation.create({
    intern: internId,
    unit: unitId,
    startDate,
    duration,
    endDate,
    status,
  });
}

/**
 * Update a rotation
 */
async function updateRotation(rotationId, data) {
  const updateData = {};
  if (data.startDate !== undefined) updateData.startDate = data.startDate;
  if (data.endDate !== undefined) updateData.endDate = data.endDate;
  if (data.unit !== undefined) updateData.unit = data.unit;

  return await Rotation.findByIdAndUpdate(rotationId, updateData, { new: true })
    .populate('intern')
    .populate('unit')
    .exec();
}

/**
 * Delete a rotation
 */
async function deleteRotation(rotationId) {
  return await Rotation.findByIdAndDelete(rotationId).exec();
}

// Movement errors carry the HTTP status the route should answer with.
class MovementError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// A movement is due once the current rotation's planned end has passed
// (ensureContinuousAssignment marks such rotations 'pending_confirmation').
function isMovementDue(activeRotation, today = startOfDay(new Date())) {
  if (activeRotation.workflowState === 'pending_confirmation') return true;
  return Boolean(activeRotation.endDate) && startOfDay(activeRotation.endDate) < today;
}

// Loads and validates everything an explicit movement (accept / reassign) needs.
async function loadDueMovement(internId) {
  const intern = await Intern.findById(internId).exec().catch(() => null);
  if (!intern) throw new MovementError('Intern not found', 404);

  // FIX: this used to sort ascending, so findOne picked the OLDEST 'active'
  // rotation. ensureContinuousAssignment (which keeps intern.currentUnit
  // correct) always resolves the current rotation as the NEWEST active one.
  // If a stray duplicate 'active' rotation ever existed (e.g. left over from
  // an interrupted accept elsewhere), this mismatch meant the wrong rotation
  // got marked 'completed' here - the real current one was never touched and
  // stayed stuck 'active' forever, while a stale older one got "completed"
  // instead. Each subsequent accept then repeated the mistake on whatever was
  // now the oldest active rotation, leaving one new orphaned 'active' record
  // behind every time - a self-perpetuating cascade. Sorting descending
  // (newest first) makes this agree with intern.currentUnit and stops it.
  const activeRotation = await Rotation.findOne({ intern: intern._id, status: 'active' })
    .populate('unit')
    .sort({ startDate: -1 })
    .exec();
  if (!activeRotation) throw new MovementError('This intern has no current rotation to move from', 409);
  if (!isMovementDue(activeRotation)) throw new MovementError('This intern is not due to move yet', 409);

  const nextRotation = await Rotation.findOne({
    intern: intern._id,
    status: { $in: ['awaiting_confirmation', 'upcoming'] },
  })
    .populate('unit')
    .sort({ startDate: 1 })
    .exec();
  if (!nextRotation) throw new MovementError('No next rotation available to activate', 409);

  return { intern, activeRotation, nextRotation };
}

// Moves the intern from activeRotation into nextRotation (in `unit`).
// Shared by accept and reassign so both complete, activate and bank identically.
async function activateNextRotation({ intern, activeRotation, nextRotation, unit }) {
  // FIX: activate the next rotation BEFORE marking the old one completed.
  // Previously this saved activeRotation as 'completed' first, then nextRotation
  // as 'active' second — for the gap between those two writes, this intern had
  // ZERO rotations with status 'active' in the database. Any request that hit
  // GET /api/interns or /schedule during that gap (services/assignmentUtils.js's
  // resolveCurrentAssignment only ever looks for status === 'active') would find
  // no current rotation, and syncInternRotationStates (routes/interns.js) falls
  // back to intern.status = 'completed' whenever that happens — even though the
  // intern still had units left to go. It self-corrected on the next request
  // once nextRotation.save() finished, which is why it looked like a flash.
  // Reordering removes the zero-active window entirely: there's now a brief
  // moment with TWO active rotations instead, which resolveCurrentAssignment
  // handles fine (it just takes the first match).
  const nextDuration = getUnitDuration(unit);
  const nextStartDate = startOfDay(new Date());
  const nextEndDate = addDays(nextStartDate, nextDuration - 1);

  // Claimed atomically: only the request that flips the queued rotation to
  // 'active' proceeds, so double-clicks and concurrent accepts cannot process
  // the same movement twice or bank its overdue days more than once.
  const claimed = await Rotation.findOneAndUpdate(
    { _id: nextRotation._id, status: { $in: ['awaiting_confirmation', 'upcoming'] } },
    {
      $set: {
        status: 'active',
        unit: unit._id,
        startDate: nextStartDate,
        endDate: nextEndDate,
        duration: nextDuration,
        baseDuration: nextDuration,
        extensionDays: 0,
        manualExtensionDays: 0,
        autoExtensionDays: 0,
        // Recorded explicitly so the new rotation never inherits the previous
        // rotation's logged Extend days as "already banked".
        bankedExtensionDays: 0,
      },
    },
    { new: true }
  ).exec();
  if (!claimed) throw new MovementError('This movement has already been processed', 409);

  // Final extension figures for the rotation being left, derived from its dates
  // now (before endDate is moved to today below), so they are exact even if no
  // read has refreshed the stored values since the last overdue day ticked over.
  const baseDuration = await resolveRotationBaseDuration(activeRotation);
  const finalManualDays = getRotationManualExtensionDays(activeRotation, baseDuration);
  const finalAutoDays = getRotationAutoExtensionDays(activeRotation, nextStartDate);
  activeRotation.manualExtensionDays = finalManualDays;
  activeRotation.autoExtensionDays = finalAutoDays;
  activeRotation.extensionDays = finalManualDays + finalAutoDays;

  // Extend already banked its manual days; bank only what is not yet banked
  // (the automatic overdue days, plus any manual days that never went through
  // Extend, e.g. overdue time folded into the timeline by an overdue Extend).
  const alreadyBanked = (await getBankedExtensionDays(activeRotation)).days;
  const unbankedDays = Math.max(0, activeRotation.extensionDays - alreadyBanked);
  activeRotation.bankedExtensionDays = alreadyBanked + unbankedDays;

  activeRotation.status = 'completed';
  // FIX (issue 3): actualEndDate was being set but nothing ever displayed it —
  // the "Completed Rotations" view reads start_date/end_date, so a rotation
  // that sat overdue for extra days before being accepted still showed only
  // its ORIGINAL planned duration (e.g. "30 days completed" instead of the
  // true 35). endDate now gets set to today directly, so the completed
  // record reflects the real full duration including the overdue period.
  const trueCompletionDate = startOfDay(new Date());
  activeRotation.actualEndDate = trueCompletionDate;
  activeRotation.endDate = trueCompletionDate;
  await activeRotation.save();

  // FIX (issue 5): extension days must persist as a running total across the
  // WHOLE internship, not reset to 0 every time a unit is accepted. Before
  // this fix, only the per-rotation extensionDays existed, which got zeroed
  // out on every new rotation — so any overdue history from a previous unit
  // was completely lost the moment the intern moved on. intern.totalExtensionDays
  // is now a permanent bank. Extend banks manual days when approved; here the
  // rest of this rotation's extension (unbankedDays above) is added exactly once.
  // The new rotation's own live counters start fresh at 0.
  intern.totalExtensionDays = Number(intern.totalExtensionDays || 0) + unbankedDays;

  intern.currentUnit = unit._id;
  // FIX (status model): 'extended' removed — only active, pending, completed
  // exist now. Extension days remain tracked as a number on the record; they
  // just no longer produce their own status word.
  intern.status = 'active';
  // Fresh rotation, fresh live counters — the permanent bank above is what
  // carries the history forward, not these.
  intern.extensionDays = 0;
  intern.manualExtensionDays = 0;
  intern.autoExtensionDays = 0;
  await intern.save();

  return {
    internId: intern._id.toString(),
    internName: intern.name,
    fromUnit: activeRotation.unit?.name || String(activeRotation.unit),
    toUnit: unit.name || String(unit._id),
    activeRotationId: activeRotation._id.toString(),
    nextRotationId: claimed._id.toString(),
    updatedRotation: claimed,
  };
}

// Accept: move the intern into the queued (staged) next unit.
async function acceptMovement(internId) {
  const { intern, activeRotation, nextRotation } = await loadDueMovement(internId);
  return activateNextRotation({ intern, activeRotation, nextRotation, unit: nextRotation.unit });
}

// Reassign: move the intern into a different eligible unit instead of the
// staged one. The queued rotation record is reused, so history stays intact.
async function reassignNextUnit(internId, newUnitId) {
  const { intern, activeRotation, nextRotation } = await loadDueMovement(internId);

  const currentUnitId = activeRotation.unit?._id?.toString?.() || intern.currentUnit?.toString?.() || null;
  const eligibleUnits = await getEligibleUnits(intern._id, currentUnitId);
  const selectedUnit = eligibleUnits.find((unit) => String(unit._id || unit.id) === String(newUnitId));
  if (!selectedUnit) {
    throw new MovementError('Selected unit is not eligible for reassignment', 400);
  }
  const unit = await Unit.findById(selectedUnit._id || selectedUnit.id).exec();
  if (!unit) throw new MovementError('Selected unit is not eligible for reassignment', 400);

  const previousUnitName = nextRotation.unit?.name || 'Unknown unit';
  const result = await activateNextRotation({ intern, activeRotation, nextRotation, unit });

  return {
    ...result,
    previousUnit: previousUnitName,
    newUnit: unit.name,
  };
}

module.exports = {
  getCurrentRotations,
  getUpcomingRotations,
  autoAdvanceRotation,
  createManualRotation,
  updateRotation,
  deleteRotation,
  acceptMovement,
  reassignNextUnit,
};