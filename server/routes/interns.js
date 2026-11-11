const express = require('express');
const mongoose = require('mongoose');
const { body, validationResult } = require('express-validator');

const Intern = require('../models/Intern');
const Rotation = require('../models/Rotation');
const Unit = require('../models/Unit');
const { ensureInternStatusIsCorrect } = require('../services/internService');
const { ACTIVITY_TYPES, logActivityEventSafe } = require('../services/recentUpdatesService');
const { createExtensionReason, getBankedExtensionDays } = require('../services/extensionService');
const { buildInternView, buildInternViews } = require('../services/internViewService');
const { calculateInternExtensionDays } = require('../services/extensionCalculationService');
const {
  getUnitDuration,
  recalculateEndDate,
  getOrderedUnits,
} = require('../services/rotationPlanService');
const {
  assignFirstUnit,
  ensureContinuousAssignment,
  getEligibleUnits,
  getCompletedUnitIds,
  getRotationManualExtensionDays,
  getRotationAutoExtensionDays,
} = require('../services/dynamicAssignmentService');
const { updateBatchStats } = require('./dashboard');

const router = express.Router();

// Every /:id route: an intern that does not exist in the caller's organization
// (lookups are tenant-scoped) is a 404, not a 500 from deeper processing.
router.param('id', async (req, res, next, id) => {
  if (!(await Intern.exists({ _id: id }).catch(() => null))) {
    return res.status(404).json({ error: 'Intern not found' });
  }
  return next();
});

const DEFAULT_ROTATION_DURATION_DAYS = 20;
const DAY_IN_MS = 1000 * 60 * 60 * 24;

const startOfDay = (dateLike = new Date()) => {
  const value = new Date(dateLike);
  value.setHours(0, 0, 0, 0);
  return value;
};

const addDays = (dateLike, days) => {
  const value = new Date(dateLike);
  value.setDate(value.getDate() + Number(days || 0));
  return value;
};

const getInternSortDirection = (sortValue) => {
  const normalized = String(sortValue || 'newest').trim().toLowerCase();
  return normalized === 'oldest' || normalized === 'asc' ? 1 : -1;
};

const toValidDate = (value) => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const normalizeDay = (dateLike) => {
  const value = new Date(dateLike);
  if (Number.isNaN(value.getTime())) return null;
  value.setHours(0, 0, 0, 0);
  return value;
};

const calculateElapsedDays = (startDate, durationDays, todayDate = new Date()) => {
  const start = normalizeDay(startDate);
  const today = normalizeDay(todayDate);
  if (!start || !today) return 0;
  if (today < start) return 0;

  const elapsedDays = Math.floor((today.getTime() - start.getTime()) / DAY_IN_MS) + 1;
  const parsedDuration = Number(durationDays);

  if (Number.isFinite(parsedDuration) && parsedDuration > 0) {
    return Math.max(0, Math.min(parsedDuration, elapsedDays));
  }

  return Math.max(0, elapsedDays);
};

const getPreservedRotationTimeline = (rotation, fallbackUnit = null) => {
  const fallbackBaseDuration = getUnitDuration(fallbackUnit || rotation?.unit);
  const rawBaseDuration = Number(rotation?.baseDuration);
  const rawExtensionDays = Number(rotation?.extensionDays);
  const rawTotalDuration = Number(rotation?.duration);

  const baseDuration = Number.isFinite(rawBaseDuration) && rawBaseDuration > 0
    ? rawBaseDuration
    : fallbackBaseDuration;
  const extensionDays = Number.isFinite(rawExtensionDays) && rawExtensionDays >= 0
    ? rawExtensionDays
    : 0;

  // Prefer computing totalDuration from actual stored dates — mirrors addUnitProgress logic
  // and is immune to a stale rotation.duration field in the database.
  let totalDuration;
  const rotStart = rotation?.startDate;
  const rotEnd = rotation?.endDate;
  if (rotStart && rotEnd) {
    const startMs = startOfDay(rotStart).getTime();
    const endMs = startOfDay(rotEnd).getTime();
    const dateDiff = Math.round((endMs - startMs) / DAY_IN_MS) + 1;
    if (dateDiff > 0) totalDuration = dateDiff;
  }
  if (!totalDuration) {
    totalDuration = Number.isFinite(rawTotalDuration) && rawTotalDuration > 0
      ? rawTotalDuration
      : baseDuration + extensionDays;
  }

  if (totalDuration < baseDuration + extensionDays) {
    totalDuration = baseDuration + extensionDays;
  }

  return {
    baseDuration,
    extensionDays: Math.max(0, totalDuration - baseDuration),
    totalDuration,
  };
};

const calculateInternshipDay = (startDate, todayDate = new Date()) => {
  const start = normalizeDay(startDate);
  const today = normalizeDay(todayDate);
  if (!start || !today) return 0;
  if (today < start) return 0;
  return Math.floor((today.getTime() - start.getTime()) / DAY_IN_MS) + 1;
};

const recalculateInternTimelineFromStartDate = async (intern, newStartDate, todayDate = new Date()) => {
  const allRotations = await Rotation.find({ intern: intern._id })
    .populate("unit", "name durationDays duration order position")
    .sort({ startDate: 1, createdAt: 1 })
    .exec();

  if (allRotations.length === 0) {
    intern.currentUnit = null;
    await intern.save();
    return;
  }

  // FIX (full rewrite - issues 1/2/4/5 all trace back here): this function
  // previously walked ALL rotation records, "spending" each one'''s FIXED
  // PLANNED duration against the total elapsed days since the new start date.
  // That caused several compounding bugs:
  //  - It treated a staged '''awaiting_confirmation''' rotation as a normal
  //    scheduled slot. Push the date far enough and the walk would land on it,
  //    silently promoting it to active/completed - the exact equivalent of
  //    clicking Accept with zero confirmation (issue 4).
  //  - It priced every PAST completed rotation at its fixed planned duration,
  //    never at how many days the intern actually spent in it (which is more,
  //    if that rotation sat pending/overdue before being accepted). Any real
  //    overdue history from earlier units got misattributed as extra elapsed
  //    days onto whatever the CURRENT rotation happens to be, wildly inflating
  //    its computed overdue/extension count (issue 2).
  // This function'''s job is now narrower and safer: adjust ONLY the intern'''s
  // single real '''active''' rotation'''s dates to match the new start date, anchored
  // using the TRUE historical duration of prior completed rotations. Any
  // not-yet-DECIDED rotation (awaiting_confirmation - a staged suggestion
  // nobody has accepted/reassigned yet) is deleted outright - it will be
  // freshly re-staged, correctly, by ensureContinuousAssignment right after
  // this function runs, and only Accept/Reassign may ever promote one.
  //
  // FIX: 'upcoming' is NOT the same thing and must never be deleted here.
  // In this codebase a staged-but-undecided rotation is ALWAYS created with
  // status 'awaiting_confirmation' (see dynamicAssignmentService.js) -
  // 'upcoming' is only ever produced by ensureContinuousAssignment
  // reclassifying what WAS the real active rotation, purely because ITS
  // start date now lands in the future (which can easily happen here: a
  // start-date edit repositions the reconciled completed history, and the
  // rotation that continues after it may land past today). That rotation is
  // still the intern's real current unit, just temporarily mis-labeled by
  // date math - treating it as "stale" and deleting it destroyed the
  // intern's actual current assignment the moment a SECOND start-date edit
  // ran after a first one had pushed things into the future.
  const completedRotations = allRotations.filter((r) => r.status === "completed");
  const staleRotations = allRotations.filter((r) => r.status !== "completed" && r.status !== "active" && r.status !== "upcoming");
  const currentCandidates = allRotations.filter((r) => r.status === "active" || r.status === "upcoming");

  if (staleRotations.length > 0) {
    await Rotation.deleteMany({ _id: { $in: staleRotations.map((r) => r._id) } }).exec();
  }

  // Defensive: there should only ever be one real "current" rotation. If
  // more than one exists (shouldn'''t happen), keep the earliest and delete
  // the rest rather than guessing which is real.
  let currentRotation = currentCandidates[0] || null;
  if (currentCandidates.length > 1) {
    await Rotation.deleteMany({ _id: { $in: currentCandidates.slice(1).map((r) => r._id) } }).exec();
  }

  if (!currentRotation) {
    // No active rotation to anchor to a new start date. Leave completed
    // history untouched; ensureInternStatusIsCorrect (called right after this
    // function) will decide what happens next.
    await intern.save();
    return;
  }

  const start = normalizeDay(newStartDate);

  // Use each completed rotation'''s TRUE real-world duration (its actual
  // recorded dates, including any time it sat overdue before being accepted),
  // not the unit'''s fixed planned duration - keeps the anchor date consistent
  // with the intern'''s real history instead of under-counting past overdue time.
  const trueDuration = (rotation) => {
    const s = normalizeDay(rotation.startDate);
    const e = normalizeDay(rotation.endDate);
    if (s && e) {
      const days = Math.round((e.getTime() - s.getTime()) / DAY_IN_MS) + 1;
      if (Number.isFinite(days) && days > 0) return days;
    }
    return getUnitDuration(rotation.unit);
  };

  // FIX: this function previously only re-anchored the ACTIVE rotation,
  // leaving every COMPLETED rotation's stored dates untouched - so after a
  // start-date edit, Completed Rotations kept showing dates computed
  // against the OLD start date, no longer chronologically continuous with
  // the new timeline and often overlapping each other and the (correctly
  // shifted) current rotation. Walk completed rotations in their existing
  // chronological order (which still reflects the real sequence the intern
  // moved through, even though the absolute dates are stale) and re-anchor
  // each one back-to-back from the new start date, preserving each
  // rotation's TRUE recorded duration - only WHERE it sits in time shifts,
  // never HOW LONG it was, so extensions/overdue history stay intact. A
  // rotation flagged isManualAssignment is an intentional, fixed record: its
  // own dates are left untouched, and the cursor simply resumes immediately
  // after it for whatever comes next - it is never itself shifted or used to
  // silently swallow an adjacent automatic rotation'''s days.
  let cursor = start;
  for (const rotation of completedRotations) {
    if (rotation.isManualAssignment) {
      cursor = addDays(normalizeDay(rotation.endDate), 1);
      continue;
    }
    const duration = trueDuration(rotation);
    const newStart = cursor;
    const newEnd = addDays(newStart, duration - 1);
    if (
      startOfDay(rotation.startDate).getTime() !== newStart.getTime()
      || startOfDay(rotation.endDate).getTime() !== newEnd.getTime()
    ) {
      rotation.startDate = newStart;
      rotation.endDate = newEnd;
      await rotation.save();
    }
    cursor = addDays(newEnd, 1);
  }

  // The active rotation now continues immediately after the (just
  // reconciled) completed history, anchored off `cursor` instead of
  // re-summing prior durations from what would otherwise still be stale
  // completed-rotation records.
  const duration = getUnitDuration(currentRotation.unit);
  const newRotationStart = currentRotation.isManualAssignment
    ? normalizeDay(currentRotation.startDate)
    : cursor;
  const newRotationEnd = currentRotation.isManualAssignment
    ? normalizeDay(currentRotation.endDate)
    : recalculateEndDate(newRotationStart, duration);

  currentRotation.startDate = newRotationStart;
  currentRotation.endDate = newRotationEnd;
  currentRotation.status = "active"; // never anything else here - completion/pending is ensureContinuousAssignment'''s job
  // FIX (issue 5): only reset the LIVE/current-rotation extension fields.
  // intern.totalExtensionDays (the permanent banked history from previously
  // completed rotations) is intentionally left untouched below - it must
  // persist across the whole internship, not just the current unit.
  if (!currentRotation.isManualAssignment) {
    currentRotation.baseDuration = duration;
    currentRotation.duration = duration;
    currentRotation.extensionDays = 0;
    currentRotation.manualExtensionDays = 0;
    currentRotation.autoExtensionDays = 0;
    // The bank keeps what was banked (see below); this rotation's re-planned
    // timeline starts with nothing banked against it.
    currentRotation.bankedExtensionDays = 0;
  }
  await currentRotation.save();

  intern.currentUnit = currentRotation.unit?._id || currentRotation.unit;
  intern.status = "active"; // ensureInternStatusIsCorrect will correct this to '''pending''' if now overdue
  intern.extensionDays = 0;
  intern.manualExtensionDays = 0;
  intern.autoExtensionDays = 0;
  // intern.totalExtensionDays intentionally NOT reset here - see issue 5 fix.

  const rotationHistory = await Rotation.find({ intern: intern._id })
    .sort({ startDate: 1, createdAt: 1 })
    .select("_id")
    .exec();
  intern.rotationHistory = rotationHistory.map((rotation) => rotation._id);

  await intern.save();
};


const toComparableInternValue = (field, value) => {
  if (field === 'startDate') {
    const parsed = toValidDate(value);
    return parsed ? startOfDay(parsed).toISOString() : null;
  }

  if (typeof value === 'string') {
    return value.trim();
  }

  return value ?? null;
};

const toInternDisplayValue = (field, value) => {
  if (value === null || value === undefined || value === '') {
    return 'none';
  }

  if (field === 'batch') {
    return `Batch ${String(value).trim()}`;
  }

  if (field === 'startDate') {
    const parsed = toValidDate(value);
    return parsed ? startOfDay(parsed).toISOString().slice(0, 10) : 'none';
  }

  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }

  return String(value);
};

const buildInternChange = (field, label, oldValue, newValue) => ({
  field,
  label,
  oldValue,
  newValue,
  oldDisplayValue: toInternDisplayValue(field, oldValue),
  newDisplayValue: toInternDisplayValue(field, newValue),
});

const buildInternUpdateMessage = (previousIntern, updatedIntern, changes) => {
  const oldName = previousIntern?.name || 'Intern';
  const newName = updatedIntern?.name || oldName;
  const nameChange = changes.find((change) => change.field === 'name') || null;
  const batchChange = changes.find((change) => change.field === 'batch') || null;

  if (changes.length === 1 && nameChange) {
    return `Intern name updated: ${oldName} to ${newName}`;
  }

  if (changes.length === 1 && batchChange) {
    return `${oldName} was moved from ${batchChange.oldDisplayValue} to ${batchChange.newDisplayValue}`;
  }

  const parts = changes.map((change) => {
    if (change.field === 'name') {
      return `name changed to ${newName}`;
    }
    if (change.field === 'batch') {
      return `batch changed from ${change.oldDisplayValue} to ${change.newDisplayValue}`;
    }
    return `${change.label} changed from ${change.oldDisplayValue} to ${change.newDisplayValue}`;
  });

  return `${oldName} was updated: ${parts.join(', ')}`;
};

const formatRotationForSchedule = (rotation) => {
  const unitName = rotation?.unit?.name || 'Unknown Unit';
  const unitId = rotation?.unit?._id?.toString?.() || rotation?.unit?.toString?.() || null;

  return {
    id: rotation._id.toString(),
    unit: rotation.unit || null,
    unit_name: unitName,
    unit_id: unitId,
    startDate: rotation.startDate,
    endDate: rotation.endDate,
    start_date: rotation.startDate ? new Date(rotation.startDate).toISOString() : null,
    end_date: rotation.endDate ? new Date(rotation.endDate).toISOString() : null,
    duration: rotation.duration,
    duration_days: rotation.duration,
    status: rotation.status,
  };
};

const syncInternRotationStates = async (internId) => {
  const now = startOfDay(new Date());
  const ensured = await ensureContinuousAssignment(internId, now);
  const activeRotationId = ensured?.rotation?._id?.toString?.() || null;
  const rotations = await Rotation.find({ intern: internId }).sort({ startDate: 1, createdAt: 1 }).exec();

  for (const rotation of rotations) {
    const duration = Number(rotation.duration);
    const safeDuration = Number.isFinite(duration) && duration > 0
      ? duration
      : DEFAULT_ROTATION_DURATION_DAYS;

    if (rotation.duration !== safeDuration) {
      rotation.duration = safeDuration;
    }

    if (!rotation.endDate || Number.isNaN(new Date(rotation.endDate).getTime())) {
      rotation.endDate = recalculateEndDate(rotation.startDate, safeDuration);
    }

    const startDate = startOfDay(rotation.startDate);
    const endDate = startOfDay(rotation.endDate);

    let nextStatus = String(rotation.status || '').trim().toLowerCase();
    if (activeRotationId && rotation._id.toString() === activeRotationId) {
      nextStatus = 'active';
    } else if (nextStatus === 'awaiting_confirmation') {
      nextStatus = 'awaiting_confirmation';
    } else if (nextStatus === 'completed') {
      // FIX (the actual root cause of the individual-dashboard-stale-unit
      // bug): 'completed' is a terminal state set explicitly by
      // acceptMovement/reassignNextUnit, and must never be recomputed by the
      // date fallback below. acceptMovement always sets a completed
      // rotation's endDate to TODAY - so `endDate < now` was false (same
      // day, not strictly less), falling through to the `else` branch and
      // flipping it straight back to 'active' on the very next request.
      // That undid every single Accept immediately, leaving two
      // simultaneously 'active' rotations and making the individual
      // dashboard (or any endpoint) disagree with whichever one a given
      // query happened to resolve as "current".
      nextStatus = 'completed';
    } else if (activeRotationId && nextStatus === 'upcoming') {
      // The intern still has a current assignment (possibly overdue and
      // awaiting confirmation). A queued rotation must not be started or
      // completed by date: only acceptMovement / reassignNextUnit move interns.
      nextStatus = 'upcoming';
    } else if (startDate > now) {
      nextStatus = 'upcoming';
    } else if (endDate < now) {
      nextStatus = 'completed';
    } else {
      nextStatus = 'active';
    }

    if (rotation.status !== nextStatus) {
      rotation.status = nextStatus;
      await rotation.save();
    } else if (rotation.isModified()) {
      await rotation.save();
    }
  }

  const intern = await Intern.findById(internId).exec();
  if (!intern) {
    throw new Error('Intern not found');
  }

  const current = rotations.find((rotation) => rotation._id.toString() === activeRotationId) || null;
  const currentIndex = current ? rotations.findIndex((rotation) => rotation._id.toString() === current._id.toString()) : -1;
  const hasSuccessorRotation = currentIndex >= 0 && rotations.slice(currentIndex + 1).some((rotation) => rotation?.startDate);
  const upcoming = rotations.filter((rotation) => rotation.status === 'upcoming');
  const awaitingConfirmation = rotations.filter((rotation) => rotation.status === 'awaiting_confirmation');
  const completed = rotations.filter((rotation) => rotation.status === 'completed');
  const isPendingWorkflow = Boolean(
    current
    && current.endDate
    && startOfDay(current.endDate) < now
    && (hasSuccessorRotation || upcoming.length > 0 || awaitingConfirmation.length > 0)
  );

  intern.currentUnit = current?.unit || null;
  if (current) {
    // FIX (status model): 'extended' removed — only active, pending, completed
    // exist now. Extension days remain tracked as a number, just not as a status.
    intern.status = isPendingWorkflow ? 'pending' : 'active';
  } else {
    intern.status = 'completed';
  }
  await intern.save();

  return {
    current,
    upcoming,
    completed,
  };
};

const mapInternWithUnits = (internDoc, units) => {
  const intern = internDoc.toObject();
  const rotations = Array.isArray(intern.rotationHistory)
    ? [...intern.rotationHistory].sort((left, right) => {
      const leftDate = toValidDate(left?.startDate || left?.start_date || left?.createdAt);
      const rightDate = toValidDate(right?.startDate || right?.start_date || right?.createdAt);
      return (leftDate?.getTime() || 0) - (rightDate?.getTime() || 0);
    })
    : [];
  // FIX: same "pick the latest, not the first, active rotation" fix as the
  // /schedule endpoint below - rotations here is sorted ascending, so a plain
  // .find() would resolve to the OLDEST active rotation if a duplicate ever
  // exists, disagreeing with intern.currentUnit (kept correct separately by
  // ensureContinuousAssignment, which sorts descending).
  const activeRotationsSorted = rotations.filter((rotation) => rotation?.status === 'active');
  const activeRotation = activeRotationsSorted[activeRotationsSorted.length - 1] || null;
  const upcomingRotations = rotations.filter((rotation) => rotation?.status === 'upcoming');
  const currentUnitId = (
    intern.currentUnit?._id?.toString()
    || activeRotation?.unit?._id?.toString?.()
    || activeRotation?.unit?.toString?.()
    || null
  );

  const completedUnitIds = new Set(
    rotations
      .filter((rotation) => rotation?.status === 'completed')
      .map((rotation) => (
        rotation?.unit?._id?.toString?.()
        || rotation?.unit?.toString?.()
        || null
      ))
      .filter(Boolean)
  );

  const unitById = new Map(units.map((unit) => [unit._id.toString(), unit]));
  const remainingUnitDocs = [];
  const seenUpcoming = new Set();

  for (const rotation of upcomingRotations) {
    const unitId = rotation?.unit?._id?.toString?.() || rotation?.unit?.toString?.() || null;
    if (!unitId || seenUpcoming.has(unitId)) continue;
    const unitDoc = unitById.get(unitId);
    if (!unitDoc) continue;
    remainingUnitDocs.push(unitDoc);
    seenUpcoming.add(unitId);
  }

  for (const unit of units) {
    const unitId = unit._id.toString();
    if (seenUpcoming.has(unitId)) continue;
    if (currentUnitId && unitId === currentUnitId) continue;
    if (completedUnitIds.has(unitId)) continue;
    remainingUnitDocs.push(unit);
  }

  const upcomingUnitDoc = remainingUnitDocs[0] || null;
  const derivedStatus = intern.status || 'active';
  const activeStartDate = activeRotation?.startDate || activeRotation?.start_date || null;
  const activeDuration = Number(
    activeRotation?.duration
    || activeRotation?.duration_days
    || activeRotation?.unit?.duration
    || activeRotation?.unit?.durationDays
    || activeRotation?.unit?.duration_days
    || DEFAULT_ROTATION_DURATION_DAYS
  );
  const currentUnitElapsedDays = calculateElapsedDays(activeStartDate, activeDuration);
  const internshipDays = calculateElapsedDays(intern.startDate || intern.start_date, null);

  const currentUnit = intern.currentUnit || null;
  const currentUnitWithProgress = currentUnit
    ? {
      ...currentUnit,
      startDate: activeStartDate,
      start_date: activeStartDate,
      duration: activeDuration,
      duration_days: activeDuration,
      elapsedDays: currentUnitElapsedDays,
      elapsed_days: currentUnitElapsedDays,
    }
    : null;

  // FIX: intern.extensionDays/totalExtensionDays were an incrementally
  // "banked" running total, added to at every accept-movement using
  // whatever the overdue-day count happened to be AT THAT MOMENT. If the
  // intern's start date (or a rotation's dates) was later backdated/edited,
  // those banked snapshots became stale and no longer matched the rotation's
  // actual recorded dates vs its unit's configured duration - the displayed
  // "+N days" could drift arbitrarily far from reality. Extension is now
  // always computed fresh from the current rotation records, so it's
  // automatically correct after any date reconciliation, with no persisted
  // value that can go stale. This is the SAME function the individual
  // dashboard uses (formatIntern in internViewService.js), so both views
  // can never disagree.
  const extensionDays = calculateInternExtensionDays(rotations);

  return {
    ...intern,
    batch: intern.batch || null,
    status: derivedStatus,
    currentUnit: currentUnitWithProgress,
    extensionDays: 0,
    extension_days: 0,
    totalExtensionDays: extensionDays,
    total_extension_days: extensionDays,
    upcomingUnit: upcomingUnitDoc ? {
      _id: upcomingUnitDoc._id,
      name: upcomingUnitDoc.name,
      order: upcomingUnitDoc.order ?? upcomingUnitDoc.position ?? null,
    } : null,
    remainingUnits: remainingUnitDocs.map((unit) => ({
      _id: unit._id,
      name: unit.name,
      order: unit.order ?? unit.position ?? null,
    })),
    internshipDays,
  };
};

const normalizeInternPayload = (req, res, next) => {
  // Support both camelCase and snake_case payloads (frontend may send snake_case)
  if (req.body.start_date !== undefined && req.body.startDate === undefined) {
    req.body.startDate = req.body.start_date;
  }
  if (req.body.phone_number !== undefined && req.body.phone === undefined) {
    req.body.phone = req.body.phone_number;
  }
  if (req.body.phoneNumber !== undefined && req.body.phone === undefined) {
    req.body.phone = req.body.phoneNumber;
  }
  if (req.body.extension_days !== undefined && req.body.extensionDays === undefined) {
    req.body.extensionDays = req.body.extension_days;
  }

  next();
};

const validateIntern = [
  body('name').trim().isLength({ min: 2, max: 100 }).withMessage('Name must be 2-100 characters'),
  body('gender').isIn(['Male', 'Female']).withMessage('Gender is required and must be Male or Female'),
  body('batch').isIn(['A', 'B']).withMessage('Batch is required and must be A or B'),
  body('startDate').isISO8601().withMessage('Start date is required and must be a valid date'),
];

// GET /api/interns - List interns
router.get('/', async (req, res) => {
  try {
    const sortDirection = getInternSortDirection(req.query.sort);
    const internIds = await Intern.find().select('_id').lean().exec();
    await Promise.all(internIds.map(({ _id }) => syncInternRotationStates(_id).catch((error) => {
      console.error('❌ Error syncing intern rotation state:', _id?.toString?.() || _id, error);
    })));

    const units = await getOrderedUnits();

    const interns = await Intern.find()
      .select('-email -phoneNumber')
      .populate('currentUnit')
      .populate({
        path: 'rotationHistory',
        populate: { path: 'unit' }
      })
      .sort({ startDate: sortDirection, createdAt: sortDirection })
      .exec();

    const withUnitProgress = interns
      .map((internDoc) => mapInternWithUnits(internDoc, units))
      .sort((left, right) => {
        const leftDate = toValidDate(left.startDate || left.createdAt);
        const rightDate = toValidDate(right.startDate || right.createdAt);
        const leftTime = leftDate ? leftDate.getTime() : 0;
        const rightTime = rightDate ? rightDate.getTime() : 0;
        return sortDirection === 1 ? leftTime - rightTime : rightTime - leftTime;
      });

    console.log('FETCHED INTERNS:', withUnitProgress);
    return res.json(withUnitProgress);
  } catch (err) {
    console.error('❌ Error fetching interns:', err);
    res.status(500).json({ error: 'Failed to fetch interns' });
  }
});

// GET /api/interns/:id/schedule - Get intern schedule (rotations)
router.get('/:id/schedule', async (req, res) => {
  try {
    await syncInternRotationStates(req.params.id);

    const internDoc = await Intern.findById(req.params.id).populate('currentUnit').exec();
    if (!internDoc) return res.status(404).json({ error: 'Intern not found' });

    const rawRotations = await Rotation.find({ intern: internDoc._id })
      .populate('unit')
      .sort({ startDate: 1 })
      .exec();

    // FIX: rawRotations is sorted ascending by startDate, so a plain .find()
    // here grabs the OLDEST 'active' rotation. If two rotations ever end up
    // simultaneously 'active' (e.g. accept-movement activates the next one
    // before marking the previous one completed, and something interrupts
    // execution in between), this disagreed with ensureContinuousAssignment
    // (which sorts descending and so always resolves to the NEWEST active
    // rotation, and is what intern.currentUnit is kept in sync with) - the
    // individual dashboard would keep showing the stale prior unit forever,
    // even after a full refresh, because both sides were reading real but
    // differently-resolved data. Picking the last active match instead makes
    // this endpoint agree with intern.currentUnit's resolution.
    const activeRotations = rawRotations.filter((rotation) => rotation.status === 'active');
    const currentRotation = activeRotations[activeRotations.length - 1] || null;
    // FIX: staged next rotations are created with status 'awaiting_confirmation'
    // (see dynamicAssignmentService.js), not 'upcoming'. This filter only checked
    // for 'upcoming', so the frontend's schedule/dashboard never received the
    // staged rotation at all.
    const upcomingRotations = rawRotations.filter((rotation) => ['upcoming', 'awaiting_confirmation'].includes(rotation.status));
    const completedRotations = rawRotations.filter((rotation) => rotation.status === 'completed');

    let progress = 'Not started';
    if (currentRotation) {
      const duration = Number(currentRotation.duration || DEFAULT_ROTATION_DURATION_DAYS);
      const daysSpent = calculateElapsedDays(currentRotation.startDate, duration, new Date());
      progress = `${daysSpent}/${duration}`;
    }

    const current = currentRotation ? formatRotationForSchedule(currentRotation) : null;
    const upcoming = upcomingRotations.map(formatRotationForSchedule);
    const completed = completedRotations.map(formatRotationForSchedule);

    console.log('UPCOMING:', upcoming);

    const internView = await buildInternView(req.params.id);

    const currentUnitId = currentRotation?.unit?._id?.toString?.() || currentRotation?.unit?.toString?.() || null;
    const eligibleUnits = await getEligibleUnits(req.params.id, currentUnitId);

    res.json({
      rotations: internView.rotations,
      current,
      upcoming,
      completed,
      currentUnit: current?.unit_name || 'Not started',
      currentStart: currentRotation?.startDate || null,
      currentEnd: currentRotation?.endDate || null,
      progress,
      upcomingRotations: upcoming,
      remaining: upcoming,
      remainingCount: upcoming.length,
      // FIX: reuse buildInternView's freshly-computed extension total (same
      // shared calculateInternExtensionDays function as the list and
      // individual dashboard) instead of the stale persisted
      // intern.totalExtensionDays field - see mapInternWithUnits above for
      // the full explanation of why that field goes stale.
      totalExtensionDays: Number(internView.totalExtensionDays || 0),
      eligibleUnits,
    });
  } catch (err) {
    console.error('Error fetching intern schedule:', err);
    res.status(500).json({ error: 'Failed to fetch intern schedule' });
  }
});

// GET /api/interns/:id/movement-preview - Backend movement preview for confirmation flows
router.get('/:id/movement-preview', async (req, res) => {
  try {
    await syncInternRotationStates(req.params.id);

    const internDoc = await Intern.findById(req.params.id).populate('currentUnit').exec();
    if (!internDoc) return res.status(404).json({ error: 'Intern not found' });

    // FIX: same "pick the newest, not the oldest, active rotation" fix as
    // acceptMovement - findOne with an ascending sort picks the OLDEST
    // 'active' rotation, which disagrees with intern.currentUnit if a stray
    // duplicate ever exists.
    const currentRotation = await Rotation.findOne({ intern: internDoc._id, status: 'active' })
      .populate('unit')
      .sort({ startDate: -1 })
      .exec();

    const nextRotation = await Rotation.findOne({
      intern: internDoc._id,
      status: { $in: ['awaiting_confirmation', 'upcoming'] },
    })
      .populate('unit')
      .sort({ startDate: 1 })
      .exec();

    if (!nextRotation) {
      return res.status(404).json({ error: 'No next rotation available' });
    }

    res.json({
      currentUnit: currentRotation?.unit?.name || internDoc.currentUnit?.name || 'Not started',
      nextUnit: nextRotation.unit?.name || 'Unassigned',
      nextRotationId: nextRotation._id.toString(),
      nextStatus: nextRotation.status,
    });
  } catch (err) {
    console.error('Error fetching movement preview:', err);
    res.status(500).json({ error: 'Failed to fetch movement preview' });
  }
});

// GET /api/interns/:id/eligible-reassign-units - Backend-validated eligible units for reassigning next rotation
router.get('/:id/eligible-reassign-units', async (req, res) => {
  try {
    await syncInternRotationStates(req.params.id);

    const internDoc = await Intern.findById(req.params.id).exec();
    if (!internDoc) return res.status(404).json({ error: 'Intern not found' });

    // FIX: same "pick the newest active rotation" fix as acceptMovement.
    const currentRotation = await Rotation.findOne({ intern: internDoc._id, status: 'active' })
      .populate('unit')
      .sort({ startDate: -1 })
      .exec();

    const currentUnitId = currentRotation?.unit?._id?.toString?.() || internDoc.currentUnit?.toString?.() || null;
    const eligibleUnits = await getEligibleUnits(req.params.id, currentUnitId);

    res.json({ eligibleUnits });
  } catch (err) {
    console.error('Error fetching eligible reassign units:', err);
    res.status(500).json({ error: 'Failed to fetch eligible reassign units' });
  }
});

// GET /api/interns/:id - Get a single intern
router.get('/:id', async (req, res) => {
  try {
    // Tenant-scoped: another organization's intern id is reported as not found.
    if (!(await Intern.exists({ _id: req.params.id }).catch(() => null))) {
      return res.status(404).json({ error: 'Intern not found' });
    }
    await syncInternRotationStates(req.params.id);
    const internView = await buildInternView(req.params.id);
    res.json(internView);
  } catch (err) {
    console.error('Error fetching intern:', err);
    res.status(500).json({ error: 'Failed to fetch intern' });
  }
});

// POST /api/interns - Create a new intern
router.post('/', normalizeInternPayload, validateIntern, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    const { name, gender, startDate, phone = '', batch } = req.body;
    console.log('POST BODY:', req.body);

    const parsedStartDate = toValidDate(startDate);
    if (!parsedStartDate) {
      return res.status(400).json({ error: 'Invalid start date' });
    }

    const units = await getOrderedUnits();
    if (units.length === 0) {
      return res.status(400).json({ error: 'No units configured. Please add units before creating interns.' });
    }

    const intern = await Intern.create({
      name,
      gender,
      startDate: parsedStartDate,
      phone,
      batch,
      status: 'active',
      extensionDays: 0,
      totalExtensionDays: 0,
    });

    // Dynamic assignment: pick unit with lowest occupancy (capacity = 5)
    const { rotation, unit } = await assignFirstUnit(intern, units);

    intern.currentUnit = unit._id;
    intern.rotationHistory = [rotation._id];
    await intern.save();

    await syncInternRotationStates(intern._id);
    console.log(`[POST /interns] Dynamically assigned first unit: "${unit.name}" for ${intern.name}`);

    console.log('CREATED INTERN:', intern);

    const check = await Intern.findById(intern._id)
      .select('-email -phoneNumber')
      .populate('currentUnit')
      .exec();
    console.log('VERIFIED INTERN:', check);

    await logActivityEventSafe({
      type: ACTIVITY_TYPES.INTERN_CREATED,
      metadata: {
        internId: intern._id.toString(),
        internName: intern.name,
      },
    });
    await updateBatchStats().catch(() => {});

    return res.status(201).json(mapInternWithUnits(check, units));
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }
});

// PUT /api/interns/:id - Update existing intern
router.put('/:id', normalizeInternPayload, validateIntern, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    const intern = await Intern.findById(req.params.id).exec();
    if (!intern) return res.status(404).json({ error: 'Intern not found' });
    const previousIntern = intern.toObject();

    if (req.body.startDate !== undefined) {
      const parsedStartDate = toValidDate(req.body.startDate);
      if (!parsedStartDate) {
        return res.status(400).json({ error: 'Invalid start date' });
      }
      req.body.startDate = parsedStartDate;
    }

    const previousStartDate = toValidDate(intern.startDate);
    const updates = ['name', 'gender', 'batch', 'startDate', 'phone', 'status', 'extensionDays', 'totalExtensionDays'];
    updates.forEach(field => {
      if (req.body[field] !== undefined) {
        intern[field] = req.body[field];
      }
    });

    await intern.save();

    const nextStartDate = toValidDate(intern.startDate);
    const startDateChanged = previousStartDate && nextStartDate
      ? startOfDay(previousStartDate).getTime() !== startOfDay(nextStartDate).getTime()
      : Boolean(previousStartDate || nextStartDate);

    if (startDateChanged && nextStartDate) {
      await recalculateInternTimelineFromStartDate(intern, nextStartDate, new Date());
    }

    await ensureInternStatusIsCorrect(intern._id);

    const trackedFields = [
      { field: 'name', label: 'name' },
      { field: 'batch', label: 'batch' },
      { field: 'gender', label: 'gender' },
      { field: 'startDate', label: 'start date' },
      { field: 'phone', label: 'phone' },
      { field: 'status', label: 'status' },
      { field: 'extensionDays', label: 'extension days' },
      { field: 'totalExtensionDays', label: 'total extension days' },
    ];
    const changes = [];
    for (const item of trackedFields) {
      const oldValue = toComparableInternValue(item.field, previousIntern[item.field]);
      const newValue = toComparableInternValue(item.field, intern[item.field]);
      if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) {
        changes.push(buildInternChange(item.field, item.label, oldValue, newValue));
      }
    }

    if (changes.length > 0) {
      const message = buildInternUpdateMessage(previousIntern, intern, changes);
      await logActivityEventSafe({
        type: ACTIVITY_TYPES.INTERN_UPDATE,
        metadata: {
          entityId: intern._id.toString(),
          internId: intern._id.toString(),
          internName: intern.name,
          message,
          changes,
        },
      });
    }

    await updateBatchStats().catch(() => {});

    const internView = await buildInternView(intern._id);
    res.json({ success: true, intern: internView });
  } catch (err) {
    console.error('Error updating intern:', err);
    res.status(500).json({ error: 'Failed to update intern' });
  }
});

// DELETE /api/interns/:id - Delete intern and related rotations
router.delete('/:id', async (req, res) => {
  try {
    const intern = await Intern.findById(req.params.id).exec();
    if (!intern) return res.status(404).json({ error: 'Intern not found' });

    await logActivityEventSafe({
      type: ACTIVITY_TYPES.INTERN_DELETED,
      metadata: {
        internId: intern._id.toString(),
        internName: intern.name,
      },
    });

    await Rotation.deleteMany({ intern: intern._id }).exec();
    await intern.deleteOne();

    await updateBatchStats().catch(() => {});

    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting intern:', err);
    res.status(500).json({ success: false, error: 'Failed to delete intern' });
  }
});

// Legacy manual assignment endpoint disabled. Manual assignment is removed per new requirements.
router.post('/:id/manual-assign', async (req, res) => {
  return res.status(410).json({ error: 'Manual assignment endpoint removed' });
});

// POST /api/interns/:id/reassign - Reassign intern to a different unit
router.post('/:id/reassign', async (req, res) => {
  try {
    console.log(`Reassigning intern ${req.params.id} to unit ${req.body.unitId}`);
    const { unitId } = req.body;
    if (!unitId) return res.status(400).json({ error: 'unitId is required' });
    if (!mongoose.Types.ObjectId.isValid(unitId)) return res.status(400).json({ error: 'Invalid unitId format' });

    const intern = await Intern.findById(req.params.id).exec();
    if (!intern) return res.status(404).json({ error: 'Intern not found' });

    const selectedUnit = await Unit.findById(unitId).exec();
    if (!selectedUnit) return res.status(400).json({ error: 'Invalid unit selected' });

    await syncInternRotationStates(intern._id);

    const current = await Rotation.findOne({
      intern: intern._id,
      status: 'active',
    })
      .populate('unit', 'name')
      .exec();

    if (!current) {
      return res.status(400).json({ error: 'No active rotation found for this intern' });
    }

    const previousUnitId = current.unit?._id?.toString?.() || current.unit?.toString?.() || intern.currentUnit?.toString?.() || null;
    const previousUnitName = current.unit?.name || 'Unknown unit';

    if (previousUnitId && String(previousUnitId) === String(unitId)) {
      return res.status(400).json({ error: 'Cannot reassign to the current unit' });
    }

    // Validate: selected unit must be eligible (not completed, not current).
    // FIX: capacity is a dynamic balancing target, not a hard constraint - it
    // must never block a deliberate manual reassignment (see dynamic
    // scheduling overhaul in dynamicAssignmentService.js). An administrator
    // choosing this unit is an intentional decision that's allowed to make
    // distribution temporarily uneven.
    const completedIds = await getCompletedUnitIds(intern._id);
    if (completedIds.has(String(unitId))) {
      return res.status(400).json({ error: 'Cannot reassign to a unit already completed by this intern' });
    }

    const preservedStartDate = toValidDate(current.startDate) || startOfDay(new Date());
    const previousTimeline = getPreservedRotationTimeline(current, current.unit);
    const daysInCurrentUnit = calculateElapsedDays(preservedStartDate, previousTimeline.totalDuration, new Date());
    const selectedUnitDuration = getUnitDuration(selectedUnit);

    // Update the active rotation to the new unit, preserving start date and duration slot
    current.unit = selectedUnit._id;
    current.baseDuration = selectedUnitDuration;
    current.extensionDays = 0;
    current.manualExtensionDays = 0;
    current.autoExtensionDays = 0;
    // As with a start-date change: the bank is left as it is, and the new unit's
    // timeline starts with nothing banked against it.
    current.bankedExtensionDays = 0;
    current.duration = selectedUnitDuration;
    current.startDate = preservedStartDate;
    current.endDate = recalculateEndDate(current.startDate, selectedUnitDuration);
    current.status = 'active';
    await current.save();

    // Delete all pre-generated upcoming rotations (there should be none in the new system,
    // but clean up any legacy records that may exist)
    await Rotation.deleteMany({ intern: intern._id, status: 'upcoming' }).exec();

    const rotationHistory = await Rotation.find({ intern: intern._id })
      .sort({ startDate: 1, createdAt: 1 })
      .select('_id')
      .exec();

    intern.currentUnit = selectedUnit._id;
    intern.rotationHistory = rotationHistory.map((rotation) => rotation._id);
    if (!intern.status || intern.status === 'completed') {
      // FIX (status model): 'extended' removed — only active, pending, completed.
      intern.status = 'active';
    }

    await intern.save();
    await ensureInternStatusIsCorrect(intern._id);
    console.log('UPDATED CURRENT UNIT:', intern.currentUnit);

    console.log(`Successfully reassigned ${intern.name} to ${selectedUnit.name}`);


    await logActivityEventSafe({
      type: ACTIVITY_TYPES.INTERN_REASSIGNED,
      metadata: {
        internId: intern._id.toString(),
        internName: intern.name,
        previousUnitId,
        previousUnitName,
        nextUnitId: selectedUnit._id.toString(),
        nextUnitName: selectedUnit.name,
        daysInCurrentUnit,
      },
    });

    await updateBatchStats().catch(() => {});

    const internView = await buildInternView(intern._id);
    res.json({ success: true, intern: internView });
  } catch (err) {
    console.error('Error reassigning intern:', err);
    res.status(500).json({ success: false, error: 'Failed to reassign intern' });
  }
});

// POST /api/interns/:id/extend - Extend intern's current rotation
router.post('/:id/extend', async (req, res) => {
  try {
    console.log(`Extending intern ${req.params.id} by payload`, req.body);

    const internId = req.params.id;
    if (!internId) {
      return res.status(400).json({ error: 'Intern ID is required' });
    }

    if (!mongoose.Types.ObjectId.isValid(internId)) {
      return res.status(400).json({ error: 'Intern ID is required' });
    }

    if (req.body.days === undefined || req.body.days === null || req.body.days === '') {
      return res.status(400).json({ error: 'Extension days is required' });
    }

    let days = req.body.days;
    if (typeof days !== 'number') {
      days = Number(days);
    }

    if (!Number.isFinite(days) || Number.isNaN(days) || days <= 0) {
      return res.status(400).json({ error: 'Valid number of days is required' });
    }
    days = Math.floor(days);

    const intern = await Intern.findById(internId).exec();
    if (!intern) return res.status(404).json({ error: 'Intern not found' });

    await syncInternRotationStates(intern._id);

    let rotation = await Rotation.findOne({
      intern: intern._id,
      status: 'active',
    })
      .populate('unit')
      .exec();

    const allRotations = await Rotation.find({ intern: intern._id })
      .populate('unit')
      .sort({ startDate: 1, createdAt: 1 })
      .exec();

    const lastRotation = allRotations[allRotations.length - 1] || null;

    // Edge case: completed intern with no active rotation can extend the final unit only.
    const completedAllRotations = allRotations.length > 0 && allRotations.every((row) => row.status === 'completed');
    if (!rotation) {
      if (completedAllRotations && lastRotation) {
        rotation = lastRotation;
      } else {
        return res.status(400).json({ error: 'No active rotation found for this intern' });
      }
    }

    // Initialize baseDuration from unit if not yet set (backward compat for existing rotations)
    if (!rotation.baseDuration) {
      const unitBaseDuration = rotation.unit ? getUnitDuration(rotation.unit) : Number(rotation.duration || DEFAULT_ROTATION_DURATION_DAYS);
      rotation.baseDuration = unitBaseDuration;
      // If duration is already larger than unitBaseDuration, preserve existing extension
      rotation.extensionDays = Math.max(0, Number(rotation.duration || DEFAULT_ROTATION_DURATION_DAYS) - unitBaseDuration);
    }

    // Read before this extension's reason is logged (older rotations reconstruct
    // their banked days from that log). These days are banked below, once.
    const alreadyBanked = (await getBankedExtensionDays(rotation)).days;

    rotation.extensionDays = Number(rotation.extensionDays || 0) + days;
    const totalDuration = rotation.baseDuration + rotation.extensionDays;

    if (!Number.isFinite(totalDuration) || totalDuration <= 0) {
      return res.status(400).json({ error: 'Extension results in invalid rotation duration' });
    }
    rotation.bankedExtensionDays = alreadyBanked + days;

    rotation.duration = totalDuration;
    rotation.endDate = recalculateEndDate(rotation.startDate, totalDuration);
    await rotation.save();

    if (rotation.status === 'active') {
      // Dynamic system: no upcoming rotations to rebuild. Extension only affects
      // this active rotation's endDate, which was already saved above.
    }

    const activeIndex = allRotations.findIndex((row) => String(row._id) === String(rotation._id));
    const hasSuccessorRotation = activeIndex >= 0 && allRotations.slice(activeIndex + 1).some((candidate) => candidate?.startDate);
    const hasPendingWorkflow = Boolean(
      rotation
      && rotation.workflowState === 'pending_confirmation'
      && hasSuccessorRotation
    ) || Boolean(
      rotation
      && rotation.endDate
      && startOfDay(rotation.endDate) < startOfDay(new Date())
      && hasSuccessorRotation
    ) || String(intern.status || '').trim().toLowerCase() === 'pending';

    intern.totalExtensionDays = (intern.totalExtensionDays || 0) + Math.max(days, 0);
    intern.extensionDays = Number(rotation.extensionDays || 0);
    // FIX (status model): 'extended' removed — only active, pending, completed.
    intern.status = hasPendingWorkflow ? 'pending' : 'active';
    await intern.save();

    const reasonText = req.body.reason || 'No reason provided';
    const extensionLog = await createExtensionReason(intern._id, days, reasonText);
    console.log('Created extension reason:', extensionLog);

    console.log(`Successfully extended ${intern.name}'s rotation by ${days} days`);
    await logActivityEventSafe({
      type: ACTIVITY_TYPES.INTERN_EXTENSION_ADDED,
      metadata: {
        internId: intern._id.toString(),
        internName: intern.name,
        days,
        reason: reasonText,
      },
    });

    await ensureInternStatusIsCorrect(intern._id);

    await updateBatchStats().catch(() => {});

    const internView = await buildInternView(intern._id);
    res.json({ success: true, intern: internView });
  } catch (err) {
    console.error('EXTENSION ERROR:', err);
    res.status(500).json({ success: false, error: 'Failed to extend intern' });
  }
});

// POST /api/interns/:id/remove-extension - Remove (reduce) extension days from active rotation
router.post('/:id/remove-extension', async (req, res) => {
  try {
    const internId = req.params.id;
    if (!internId || !mongoose.Types.ObjectId.isValid(internId)) {
      return res.status(400).json({ error: 'Intern ID is required' });
    }

    if (req.body.days === undefined || req.body.days === null || req.body.days === '') {
      return res.status(400).json({ error: 'Days to remove is required' });
    }

    let days = typeof req.body.days !== 'number' ? Number(req.body.days) : req.body.days;
    if (!Number.isFinite(days) || Number.isNaN(days) || days <= 0) {
      return res.status(400).json({ error: 'Valid number of days is required' });
    }
    days = Math.floor(days);

    const intern = await Intern.findById(internId).exec();
    if (!intern) return res.status(404).json({ error: 'Intern not found' });

    await syncInternRotationStates(intern._id);

    let rotation = await Rotation.findOne({ intern: intern._id, status: 'active' })
      .populate('unit')
      .exec();

    if (!rotation) {
      const allRotations = await Rotation.find({ intern: intern._id })
        .populate('unit')
        .sort({ startDate: -1 })
        .exec();
      const lastRotation = allRotations[0] || null;
      const completedAllRotations = allRotations.length > 0 && allRotations.every((row) => row.status === 'completed');
      if (completedAllRotations && lastRotation) {
        rotation = lastRotation;
      } else {
        return res.status(400).json({ error: 'No active rotation found for this intern' });
      }
    }

    // Initialize baseDuration if not yet set (backward compat)
    if (!rotation.baseDuration) {
      const unitBaseDuration = rotation.unit ? getUnitDuration(rotation.unit) : Number(rotation.duration || DEFAULT_ROTATION_DURATION_DAYS);
      rotation.baseDuration = unitBaseDuration;
      rotation.extensionDays = Math.max(0, Number(rotation.duration || DEFAULT_ROTATION_DURATION_DAYS) - unitBaseDuration);
    }

    // Only approved (manual) extension days can be removed; automatic overdue
    // days are time actually spent and are not an extension to reverse.
    const isCompleted = rotation.status === 'completed';
    const storedManual = Number(rotation.manualExtensionDays);
    const manualDays = isCompleted && Number.isFinite(storedManual) && storedManual >= 0
      ? storedManual
      : getRotationManualExtensionDays(rotation, rotation.baseDuration);
    const removeDays = Math.min(days, manualDays);
    const remainingManual = manualDays - removeDays;

    // Completed rotations keep their recorded overdue days in their dates;
    // active ones are re-planned as base + remaining manual days.
    const keptAutoDays = isCompleted ? Math.max(0, Number(rotation.extensionDays || 0) - manualDays) : 0;
    const totalDuration = rotation.baseDuration + remainingManual + keptAutoDays;

    if (!Number.isFinite(totalDuration) || totalDuration <= 0) {
      return res.status(400).json({ error: 'Removal results in invalid rotation duration' });
    }

    rotation.duration = totalDuration;
    rotation.endDate = recalculateEndDate(rotation.startDate, totalDuration);
    rotation.manualExtensionDays = remainingManual;
    rotation.autoExtensionDays = isCompleted ? keptAutoDays : getRotationAutoExtensionDays(rotation);
    rotation.extensionDays = rotation.manualExtensionDays + rotation.autoExtensionDays;

    // Reverse only what Extend actually banked for this rotation.
    const alreadyBanked = (await getBankedExtensionDays(rotation)).days;
    const unbankDays = Math.min(removeDays, alreadyBanked);
    rotation.bankedExtensionDays = alreadyBanked - unbankDays;
    await rotation.save();

    if (rotation.status === 'active') {
      // Dynamic system: no upcoming rotations to rebuild. Extension removal only affects
      // this active rotation's endDate, which was already saved above.
    }

    intern.extensionDays = isCompleted
      ? Math.max(0, Number(intern.extensionDays || 0) - removeDays)
      : rotation.extensionDays;
    intern.totalExtensionDays = Math.max(0, Number(intern.totalExtensionDays || 0) - unbankDays);
    // FIX (status model): 'extended' removed — only active, pending, completed.
    // Preserve 'pending' if that's already the intern's state; otherwise 'active'.
    intern.status = String(intern.status || '').trim().toLowerCase() === 'pending' ? 'pending' : 'active';
    await intern.save();

    const reasonText = req.body.reason || 'No reason provided';
    await logActivityEventSafe({
      type: ACTIVITY_TYPES.INTERN_EXTENSION_REMOVED,
      metadata: {
        internId: intern._id.toString(),
        internName: intern.name,
        days: removeDays,
        reason: reasonText,
      },
    });

    await ensureInternStatusIsCorrect(intern._id);
    await updateBatchStats().catch(() => {});

    const internView = await buildInternView(intern._id);
    res.json({ success: true, removedDays: removeDays, intern: internView });
  } catch (err) {
    console.error('REMOVE EXTENSION ERROR:', err);
    res.status(500).json({ success: false, error: 'Failed to remove extension' });
  }
});

module.exports = router;