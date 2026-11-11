const express = require('express');
const mongoose = require('mongoose');
const { body, validationResult } = require('express-validator');

const Rotation = require('../models/Rotation');
const Intern = require('../models/Intern');
const Unit = require('../models/Unit');
const {
  getCurrentRotations,
  getUpcomingRotations,
  createManualRotation,
  updateRotation,
  deleteRotation,
  acceptMovement,
  reassignNextUnit,
} = require('../services/rotationService');
const { reshuffleAllUpcoming } = require('../services/rotationPlanService');
const { logRecentUpdateSafe, logActivityEventSafe } = require('../services/recentUpdatesService');

// Who performed a movement, for the activity history.
function movementActor(req) {
  return req.user
    ? { actorId: String(req.user._id), actorName: req.user.fullName }
    : { actorId: null, actorName: 'an administrator' };
}

const router = express.Router();

// Referenced intern/unit must exist in the caller's organization (lookups are
// tenant-scoped), so IDs from another hospital resolve to "not found".
async function findMissingReference({ internId, unitId }) {
  if (internId !== undefined && !(await Intern.exists({ _id: internId }).catch(() => null))) return 'Intern not found';
  if (unitId !== undefined && !(await Unit.exists({ _id: unitId }).catch(() => null))) return 'Unit not found';
  return null;
}

// Flat fields the Rotations page reads; the populated intern and unit stay attached.
function toRotationListItem(rotation) {
  const r = typeof rotation.toObject === 'function' ? rotation.toObject() : rotation;
  const intern = r.intern && typeof r.intern === 'object' && r.intern.name !== undefined ? r.intern : null;
  const unit = r.unit && typeof r.unit === 'object' && r.unit.name !== undefined ? r.unit : null;
  return {
    ...r,
    id: String(r._id),
    intern_id: String(intern ? intern._id : r.intern || ''),
    intern_name: intern ? intern.name : null,
    intern_batch: intern ? intern.batch : null,
    unit_id: String(unit ? unit._id : r.unit || ''),
    unit_name: unit ? unit.name : null,
    start_date: r.startDate,
    end_date: r.endDate,
    is_manual_assignment: Boolean(r.isManualAssignment),
  };
}

// The page's status filter: "Pending" is an active rotation awaiting movement
// confirmation; raw statuses (upcoming, awaiting_confirmation) also work.
function rotationStatusFilter(status) {
  switch (String(status || '').trim().toLowerCase()) {
    case '': return {};
    case 'active': return { status: 'active', workflowState: { $ne: 'pending_confirmation' } };
    case 'pending': return { status: 'active', workflowState: 'pending_confirmation' };
    case 'completed': return { status: 'completed' };
    case 'upcoming': return { status: 'upcoming' };
    case 'awaiting_confirmation': return { status: 'awaiting_confirmation' };
    default: return null;
  }
}

const validateRotation = [
  body('internId').notEmpty().withMessage('internId is required'),
  body('unitId').notEmpty().withMessage('unitId is required'),
  body('startDate').isISO8601().withMessage('startDate must be a valid date'),
  body('endDate').isISO8601().withMessage('endDate must be a valid date'),
];

// GET /api/rotations/current - Get current rotations (used by dashboard)
router.get('/current', async (req, res) => {
  try {
    // Where interns are placed right now: every 'active' rotation, including
    // overdue ones awaiting movement confirmation (their planned end date has
    // passed but the intern is still in the unit). A date window would miss
    // those and would include staged next units and rotations completed today.
    const rotations = await Rotation.find({ status: 'active' })
      .populate('intern')
      .populate('unit')
      .sort({ startDate: 1 })
      .exec();

    // Build simple unit coverage info for dashboard
    const unitCoverage = {};

    rotations.forEach((rotation) => {
      const unitName = rotation.unit?.name || 'Unknown Unit';
      const intern = rotation.intern || {};
      const batch = intern.batch || 'A';
      const internInfo = { id: intern._id?.toString(), name: intern.name };

      if (!unitCoverage[unitName]) {
        unitCoverage[unitName] = {
          unit_name: unitName,
          batch_a: [],
          batch_b: [],
          coverage_status: 'ok',
        };
      }

      const bucket = batch === 'B' ? 'batch_b' : 'batch_a';
      unitCoverage[unitName][bucket].push(internInfo);
    });

    Object.values(unitCoverage).forEach((unit) => {
      const hasBatchA = unit.batch_a.length > 0;
      const hasBatchB = unit.batch_b.length > 0;

      if (!hasBatchA && !hasBatchB) {
        unit.coverage_status = 'critical';
      } else if (!hasBatchA || !hasBatchB) {
        unit.coverage_status = 'critical';
      } else if (Math.abs(unit.batch_a.length - unit.batch_b.length) > 1) {
        unit.coverage_status = 'warning';
      } else {
        unit.coverage_status = 'ok';
      }
    });

    res.json({ rotations: rotations.map(toRotationListItem), unit_coverage: unitCoverage });
  } catch (err) {
    console.error('Error fetching current rotations:', err);
    res.status(500).json({ error: 'Failed to fetch current rotations' });
  }
});

// GET /api/rotations/upcoming - Get upcoming rotations (used by dashboard)
router.get('/upcoming', async (req, res) => {
  try {
    const rotations = await getUpcomingRotations();
    res.json(rotations);
  } catch (err) {
    console.error('Error fetching upcoming rotations:', err);
    res.status(500).json({ error: 'Failed to fetch upcoming rotations' });
  }
});

// POST /api/rotations/refresh-upcoming - Rebuild all upcoming rotations without touching active/completed assignments
router.post('/refresh-upcoming', async (req, res) => {
  try {
    const refreshResult = await reshuffleAllUpcoming();
    res.json({ success: true, ...refreshResult });
  } catch (err) {
    console.error('Error refreshing upcoming rotations:', err);
    res.status(500).json({ error: 'Failed to refresh upcoming rotations' });
  }
});

// GET /api/rotations - List rotations (optionally current/upcoming)
router.get('/', async (req, res) => {
  try {
    const { type } = req.query;

    if (type === 'current') {
      const rotations = await getCurrentRotations();
      return res.json(rotations);
    }

    if (type === 'upcoming') {
      const rotations = await getUpcomingRotations();
      return res.json(rotations);
    }

    // Default: all rotations, filtered as the Rotations page requests.
    // FIX: this populated 'internId' / 'unitId', which are not Rotation fields
    // (they are 'intern' / 'unit'), so Mongoose rejected it and the page got a 500.
    const filter = rotationStatusFilter(req.query.status);
    if (!filter) return res.status(400).json({ error: 'Unknown status filter' });
    if (req.query.unit_id) {
      if (!mongoose.Types.ObjectId.isValid(String(req.query.unit_id))) {
        return res.status(400).json({ error: 'Invalid unit_id' });
      }
      filter.unit = req.query.unit_id;
    }

    const rotations = await Rotation.find(filter)
      .populate('intern')
      .populate('unit')
      .sort({ startDate: 1 })
      .exec();

    const batch = req.query.batch ? String(req.query.batch).trim().toUpperCase() : null;
    const items = rotations
      .map(toRotationListItem)
      .filter((item) => !batch || item.intern_batch === batch);

    res.json(items);
  } catch (err) {
    console.error('Error fetching rotations:', err);
    res.status(500).json({ error: 'Failed to fetch rotations' });
  }
});

// POST /api/rotations - Create a new rotation
router.post('/', validateRotation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    const missing = await findMissingReference({ internId: req.body.internId, unitId: req.body.unitId });
    if (missing) return res.status(404).json({ error: missing });

    const rotation = await createManualRotation(req.body);
    await logRecentUpdateSafe('rotation_created', `Created rotation for intern ${rotation.internId}`);
    res.status(201).json(rotation);
  } catch (err) {
    console.error('Error creating rotation:', err);
    res.status(500).json({ error: 'Failed to create rotation' });
  }
});

// PUT /api/rotations/:id - Update rotation
router.put('/:id', async (req, res) => {
  try {
    if (req.body.unit !== undefined) {
      const missing = await findMissingReference({ unitId: req.body.unit });
      if (missing) return res.status(404).json({ error: missing });
    }

    const updated = await updateRotation(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: 'Rotation not found' });

    await logRecentUpdateSafe('rotation_updated', `Updated rotation ${updated._id}`);
    res.json(updated);
  } catch (err) {
    console.error('Error updating rotation:', err);
    res.status(500).json({ error: 'Failed to update rotation' });
  }
});

// DELETE /api/rotations/:id - Delete rotation
router.delete('/:id', async (req, res) => {
  try {
    const deleted = await deleteRotation(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Rotation not found' });

    await logRecentUpdateSafe('rotation_deleted', `Deleted rotation ${deleted._id}`);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting rotation:', err);
    res.status(500).json({ error: 'Failed to delete rotation' });
  }
});

// POST /api/rotations/:internId/accept-movement - PHASE 2: Accept movement for an intern
router.post('/:internId/accept-movement', async (req, res) => {
  try {
    const { internId } = req.params;
    
    const result = await acceptMovement(internId);
    const actor = movementActor(req);

    await logActivityEventSafe({
      type: 'movement_accepted',
      message: `${result.internName} moved from ${result.fromUnit} to ${result.toUnit} (accepted by ${actor.actorName})`,
      metadata: {
        internId: result.internId,
        internName: result.internName,
        previousUnitName: result.fromUnit,
        nextUnitName: result.toUnit,
        ...actor,
      },
    });

    res.json({
      success: true,
      message: `Movement accepted for ${result.internName}`,
      data: result
    });
  } catch (err) {
    if (!err.status) console.error('Error accepting movement:', err);
    res.status(err.status || 500).json({ error: err.message || 'Failed to accept movement' });
  }
});

// POST /api/rotations/:internId/reassign-next - PHASE 3: Reassign next unit for an intern
router.post('/:internId/reassign-next', async (req, res) => {
  try {
    const { internId } = req.params;
    const { newUnitId } = req.body;

    if (!newUnitId) {
      return res.status(400).json({ error: 'newUnitId is required' });
    }

    const result = await reassignNextUnit(internId, newUnitId);
    const actor = movementActor(req);

    await logActivityEventSafe({
      type: 'unit_reassigned',
      message: `${result.internName} reassigned from ${result.previousUnit} to ${result.newUnit} and moved from ${result.fromUnit} (by ${actor.actorName})`,
      metadata: {
        internId: result.internId,
        internName: result.internName,
        previousUnitName: result.fromUnit,
        stagedUnitName: result.previousUnit,
        nextUnitName: result.newUnit,
        ...actor,
      },
    });

    res.json({
      success: true,
      message: `${result.internName} reassigned to ${result.newUnit}`,
      data: {
        ...result,
        updatedRotation: result.updatedRotation,
      },
    });
  } catch (err) {
    if (!err.status) console.error('Error reassigning next unit:', err);
    res.status(err.status || 500).json({ error: err.message || 'Failed to reassign next unit' });
  }
});

router.post('/auto-advance', async (req, res) => {
  console.warn(`[MOVEMENT BLOCKED]\nsource: /api/rotations/auto-advance\nreason: automatic transitions disabled`);
  return res.status(501).json({ 
    error: 'Auto-advance is disabled in Phase 1. Movement must be confirmed manually via accept movement.',
    autoAdvanced: false,
  });
});

module.exports = router;
