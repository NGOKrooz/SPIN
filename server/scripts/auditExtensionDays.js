#!/usr/bin/env node
/*
 * READ-ONLY audit of extension-day figures written before the overdue-day
 * inflation fix. Changes nothing. Per organization it reports:
 *
 *  Confident (identifiable from the records alone)
 *  - activeStoredInflated: active rotations whose stored extensionDays exceeds the
 *    value derived from their dates. The stored figure is a cache; the next intern
 *    read recomputes it. Dates are unaffected.
 *  - completedStoredAboveDates: completed rotations whose stored extensionDays
 *    exceeds the days their own dates show were actually spent beyond the unit's
 *    duration (a completed rotation's dates are the record of time spent).
 *  - manualMatchesLog: active rotations whose planned length is exactly what their
 *    logged Extend / remove-extension history produces. Genuine.
 *
 *  Needs hospital review (dates may contain inflated days)
 *  - manualExceedsLog: planned length is longer than the logged history produces.
 *    The old Extend route set the new end date from the stored counter, which was
 *    inflated whenever the intern was overdue; `excessDays` is the likely inflated
 *    part. Only Extends made while overdue can carry it (flagged per log entry).
 *  - manualUnexplained: planned length is shorter than the logs produce, or there
 *    is a manual extension with no Extend log at all (other edits, older code).
 *
 *  Informational
 *  - bankAboveEvidence: interns whose banked totalExtensionDays exceeds what the
 *    evidence supports (completed rotations' actual days + net logged Extend days
 *    on the current rotation). The old Remove route never reduced the bank, and old
 *    Accepts banked inflated totals. The stored bank is not shown in the UI.
 *
 *   node scripts/auditExtensionDays.js [--details]            # local database only
 *   SPIN_ALLOW_REMOTE_DATABASE=true node scripts/auditExtensionDays.js   # deliberate remote run
 */
const { snapshotEnvKeys, assertDatabaseTargetAllowed } = require('../config/databaseSafety');
const preexistingEnvKeys = snapshotEnvKeys();
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { MongoClient } = require('mongodb');

const DAY_IN_MS = 24 * 60 * 60 * 1000;
const startOfDay = (d) => { const v = new Date(d); v.setHours(0, 0, 0, 0); return v; };
const daysBetween = (from, to) => Math.round((startOfDay(to) - startOfDay(from)) / DAY_IN_MS);
const addDays = (d, n) => { const v = startOfDay(d); v.setDate(v.getDate() + n); return v; };

// Replays the logged Extend / remove-extension history the way the old routes
// applied it, assuming the counter was correct (manual + days overdue at the
// time). Returns the planned length that history should have produced.
function reconstructPlannedLength({ startDate, base, events }) {
  let manual = 0;
  const steps = [];
  for (const event of events) {
    const plannedEnd = addDays(startDate, base + manual - 1);
    const overdueAtEvent = Math.max(0, daysBetween(plannedEnd, event.at));
    const correctCounter = manual + overdueAtEvent;
    manual = event.type === 'extend'
      ? correctCounter + event.days
      : Math.max(0, correctCounter - event.days);
    steps.push({ ...event, at: event.at.toISOString().slice(0, 10), overdueAtEvent, manualAfter: manual });
  }
  return { plannedLength: base + manual, steps };
}

async function auditExtensionDays(db, today = new Date()) {
  const units = new Map((await db.collection('units').find({}, { projection: { durationDays: 1 } }).toArray())
    .map((u) => [String(u._id), Number(u.durationDays)]));
  const extendLogs = await db.collection('extensionreasons')
    .find({}, { projection: { intern: 1, daysAdded: 1, reason: 1, createdAt: 1 } }).toArray();
  const removeLogs = await db.collection('activitylogs')
    .find({ type: 'intern_extension_removed' }, { projection: { metadata: 1, createdAt: 1 } }).toArray();

  const report = {};
  const bucket = (org) => {
    const key = org ? String(org) : 'unowned (pre-migration)';
    if (!report[key]) {
      report[key] = {
        activeChecked: 0, completedChecked: 0, internsChecked: 0,
        activeStoredInflated: [], completedStoredAboveDates: [], manualMatchesLog: [],
        manualExceedsLog: [], manualUnexplained: [], bankAboveEvidence: [],
      };
    }
    return report[key];
  };

  const eventsFor = (internId, from) => [
    ...extendLogs.filter((x) => String(x.intern) === internId && x.createdAt >= from)
      .map((x) => ({ type: 'extend', days: Math.max(0, Number(x.daysAdded) || 0), at: x.createdAt, reason: x.reason || '' })),
    ...removeLogs.filter((x) => String(x.metadata && x.metadata.internId) === internId && x.createdAt >= from)
      .map((x) => ({ type: 'remove', days: Math.max(0, Number(x.metadata.days) || 0), at: x.createdAt })),
  ].sort((a, b) => a.at - b.at);

  const rotations = await db.collection('rotations').find({ status: { $in: ['active', 'completed'] } }).toArray();
  const evidenceByIntern = new Map();
  const addEvidence = (internId, days) => evidenceByIntern.set(internId, (evidenceByIntern.get(internId) || 0) + days);

  for (const r of rotations) {
    const base = Number(r.baseDuration) > 0 ? Number(r.baseDuration) : units.get(String(r.unit));
    if (!r.startDate || !r.endDate || !(base > 0)) continue;
    const internId = String(r.intern);
    const planned = daysBetween(r.startDate, r.endDate) + 1;
    const stored = Number(r.extensionDays || 0);
    const entry = { rotationId: String(r._id), internId, startDate: startOfDay(r.startDate).toISOString().slice(0, 10) };
    const b = bucket(r.organizationId);

    if (r.status === 'completed') {
      b.completedChecked += 1;
      const supported = Math.max(0, planned - base);
      addEvidence(internId, supported);
      if (stored > supported) b.completedStoredAboveDates.push({ ...entry, stored, supportedByDates: supported, excessDays: stored - supported });
      continue;
    }

    b.activeChecked += 1;
    const manual = Math.max(0, planned - base);
    const auto = Math.max(0, daysBetween(r.endDate, today));
    if (stored > manual + auto) b.activeStoredInflated.push({ ...entry, stored, derived: manual + auto });

    const events = eventsFor(internId, startOfDay(r.startDate));
    // Net approved days on the current rotation (old Remove never un-banked them).
    addEvidence(internId, Math.max(0, events.reduce((sum, e) => sum + (e.type === 'extend' ? e.days : -e.days), 0)));
    if (manual === 0 && events.length === 0) continue;

    const { plannedLength, steps } = reconstructPlannedLength({ startDate: r.startDate, base, events });
    const detail = { ...entry, plannedLength: planned, expectedFromLog: plannedLength, steps };
    if (events.length === 0) b.manualUnexplained.push({ ...detail, why: 'manual extension in dates but no Extend log' });
    else if (planned === plannedLength) b.manualMatchesLog.push(detail);
    else if (planned > plannedLength) {
      b.manualExceedsLog.push({
        ...detail,
        excessDays: planned - plannedLength,
        extendsMadeWhileOverdue: steps.filter((s) => s.type === 'extend' && s.overdueAtEvent > 0).length,
      });
    } else b.manualUnexplained.push({ ...detail, why: 'dates are shorter than the logged history produces' });
  }

  const interns = await db.collection('interns').find({}, { projection: { totalExtensionDays: 1, organizationId: 1, name: 1 } }).toArray();
  for (const i of interns) {
    const b = bucket(i.organizationId);
    b.internsChecked += 1;
    const banked = Number(i.totalExtensionDays || 0);
    const evidence = evidenceByIntern.get(String(i._id)) || 0;
    if (banked > evidence) b.bankAboveEvidence.push({ internId: String(i._id), banked, evidence, excessDays: banked - evidence });
  }
  return report;
}

const CATEGORIES = [
  ['activeStoredInflated', 'Confident  | active, stored total above its dates (cache; self-corrects on next read)'],
  ['completedStoredAboveDates', 'Confident  | completed, stored total above the time actually spent'],
  ['manualMatchesLog', 'Confident  | manual extension matches the Extend/remove log (genuine)'],
  ['manualExceedsLog', 'REVIEW     | manual extension longer than the log explains (likely inflated at an overdue Extend)'],
  ['manualUnexplained', 'REVIEW     | manual extension not explained by the log (no log, or shorter than logged)'],
  ['bankAboveEvidence', 'Info       | banked total above the evidence (stored bank is not shown in the UI)'],
];

async function main() {
  const uri = process.env.MONGO_URI;
  assertDatabaseTargetAllowed(uri, { preexistingKeys: preexistingEnvKeys });
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  try {
    const report = await auditExtensionDays(client.db());
    for (const [org, r] of Object.entries(report)) {
      console.log(`\nOrganization ${org}: ${r.activeChecked} active / ${r.completedChecked} completed rotations, ${r.internsChecked} interns`);
      for (const [key, label] of CATEGORIES) console.log(`  ${String(r[key].length).padStart(3)}  ${label}`);
      if (process.argv.includes('--details')) console.log(JSON.stringify(r, null, 2));
    }
    console.log('\nRead-only audit: no records were changed.');
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { auditExtensionDays, reconstructPlannedLength };
