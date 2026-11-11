const express = require('express');

const Activity = require('../models/Activity');
const ActivityLog = require('../models/ActivityLog');
const { getRecentActivities } = require('../services/recentUpdatesService');

const router = express.Router();

function parseLimit(rawValue, fallback = 10, max = 1000) {
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return Math.min(parsed, max);
}

// Read-only: the activity feed never changes rotations or intern status.
// Movements happen only through accept-movement / reassign-next.
async function fetchRecentActivities(limit) {
  const activities = await getRecentActivities(limit);
  return Array.isArray(activities) ? activities : [];
}

// GET /api/activity - Get recent activities (compatibility endpoint)
router.get('/', async (req, res) => {
  try {
    const limit = parseLimit(req.query.limit, 10, 1000);
    const activities = await fetchRecentActivities(limit);
    res.status(200).json(activities);
  } catch (err) {
    console.error('Error fetching activities:', err);
    res.status(500).json({ error: 'Failed to fetch activities' });
  }
});

// GET /api/activity/recent - Get recent activities
router.get('/recent', async (req, res) => {
  try {
    const limit = parseLimit(req.query.limit, 10, 1000);
    const activities = await fetchRecentActivities(limit);
    res.status(200).json(activities);
  } catch (err) {
    console.error('Error fetching recent activities:', err);
    res.status(500).json({ error: 'Failed to fetch activities' });
  }
});

// DELETE /api/activity/clear - Clear all activities
router.delete('/clear', async (req, res) => {
  try {
    await Promise.all([
      Activity.deleteMany({}).exec(),
      ActivityLog.deleteMany({}).exec(),
    ]);
    res.json({ success: true, message: 'Activities cleared' });
  } catch (err) {
    console.error('Error clearing activities:', err);
    res.status(500).json({ error: 'Failed to clear activities' });
  }
});

module.exports = router;
