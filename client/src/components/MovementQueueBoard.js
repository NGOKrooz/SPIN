import React, { useState, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RotateCcw, Eye } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { api } from '../services/api';
import MovementControls from './MovementControls';
import ConfirmMovementModal from './ConfirmMovementModal';
import ReassignNextModal from './ReassignNextModal';
import InternDashboard from './InternDashboard';

const DAY_IN_MS = 1000 * 60 * 60 * 24;

const normalizeDay = (dateLike) => {
  const value = new Date(dateLike);
  if (Number.isNaN(value.getTime())) return null;
  value.setHours(0, 0, 0, 0);
  return value;
};

const calculateDaysBetween = (startDate, endDate) => {
  const start = normalizeDay(startDate);
  const end = normalizeDay(endDate);
  if (!start || !end) return 0;
  return Math.round((end.getTime() - start.getTime()) / DAY_IN_MS);
};

const getRemainingDays = (startDate, endDate, today = new Date()) => {
  const todayNorm = normalizeDay(today);
  const endNorm = normalizeDay(endDate);
  if (!todayNorm || !endNorm) return null;
  return Math.floor((endNorm.getTime() - todayNorm.getTime()) / DAY_IN_MS);
};

const getElapsedDays = (startDate, today = new Date()) => {
  const startNorm = normalizeDay(startDate);
  const todayNorm = normalizeDay(today);
  if (!startNorm || !todayNorm) return 0;
  if (todayNorm < startNorm) return 0;
  return Math.floor((todayNorm.getTime() - startNorm.getTime()) / DAY_IN_MS) + 1;
};

const getTotalDuration = (rotation) => {
  const baseDuration = Number(rotation?.baseDuration ?? rotation?.base_duration);
  const extensionDays = Number(rotation?.extensionDays ?? rotation?.extension_days ?? 0);
  if (Number.isFinite(baseDuration) && baseDuration > 0) {
    return baseDuration + extensionDays;
  }
  const startDate = rotation?.startDate ?? rotation?.start_date;
  const endDate = rotation?.endDate ?? rotation?.end_date;
  if (startDate && endDate) {
    return calculateDaysBetween(startDate, endDate) + 1;
  }
  return 0;
};

const getStatusDisplay = (remainingDays, isOverdue, overdueDays) => {
  if (isOverdue && overdueDays > 0) {
    return `${overdueDays} day${overdueDays === 1 ? '' : 's'} overdue`;
  }
  if (remainingDays === 0) return 'Due today';
  if (remainingDays === 1) return '1 day remaining';
  if (remainingDays > 0) return `${remainingDays} days remaining`;
  return 'Overdue';
};

const isPendingStatus = (status) => typeof status === 'string' && status.toLowerCase() === 'pending';

const buildMovementQueue = (interns = []) => {
  const today = normalizeDay(new Date());
  const queue = [];

  for (const intern of interns) {
    if (!intern?._id) continue;
    // Movement Queue shows every intern the backend has flagged as
    // 'pending' (rotation expired, awaiting accept/reassign), not a
    // client-derived heuristic.
    if (!isPendingStatus(intern.status)) continue;

    // The interns API returns the populated rotation list under
    // `rotationHistory` (see routes/interns.js mapInternWithUnits) - there is
    // no `rotations` field on the response, so reading that name always
    // resolved to an empty array and silently emptied this whole queue.
    const rotations = Array.isArray(intern.rotationHistory) ? intern.rotationHistory : [];
    const activeRotation = rotations.find((r) => r?.status === 'active');
    // A staged next rotation can be either 'upcoming' or
    // 'awaiting_confirmation' (see rotationService.js) - checking only
    // 'upcoming' missed the actual pending-workflow status and left
    // "Next Unit" with no real data.
    const upcomingRotation =
      rotations.find((r) => r?.status === 'awaiting_confirmation' || r?.status === 'upcoming') || null;

    // The Rotation model only ever stores camelCase startDate/endDate - the
    // snake_case reads here previously always resolved to undefined, so
    // remainingDays/elapsedDays were silently always null/0 for every intern.
    const rotationStart = activeRotation?.startDate ?? activeRotation?.start_date;
    const rotationEnd = activeRotation?.endDate ?? activeRotation?.end_date;
    const remainingDays = activeRotation ? getRemainingDays(rotationStart, rotationEnd, today) : null;
    const elapsedDays = activeRotation ? getElapsedDays(rotationStart, today) : 0;
    const totalDuration = activeRotation ? getTotalDuration(activeRotation) : 0;
    const isOverdue = activeRotation ? elapsedDays > totalDuration : false;
    const overdueDays = isOverdue ? Math.max(0, elapsedDays - totalDuration) : 0;

    queue.push({
      internId: intern._id,
      internName: intern.name || 'Unnamed',
      currentUnit: activeRotation?.unit?.name || activeRotation?.unit_name || intern.currentUnit?.name || 'Current Unit',
      currentUnitId: activeRotation?.unit?._id || activeRotation?.unit_id || intern.currentUnit?._id,
      duration: totalDuration,
      remainingDays: remainingDays !== null ? remainingDays : 0,
      elapsedDays,
      isOverdue,
      overdueDays,
      status: getStatusDisplay(remainingDays, isOverdue, overdueDays),
      nextUnitName: upcomingRotation?.unit?.name || upcomingRotation?.unit_name || null,
      requiresMovementConfirmation: Boolean(upcomingRotation),
      activeRotation,
      upcomingRotation,
      intern,
    });
  }

  return queue.sort((a, b) => {
    if (a.isOverdue && !b.isOverdue) return -1;
    if (!a.isOverdue && b.isOverdue) return 1;
    return a.remainingDays - b.remainingDays;
  });
};

export default function MovementQueueBoard() {
  const [confirmMovement, setConfirmMovement] = useState(null);
  const [reassignConfirmation, setReassignConfirmation] = useState(null);
  const [viewingIntern, setViewingIntern] = useState(null);
  const queryClient = useQueryClient();

  const { data: interns = [], isLoading: internsLoading } = useQuery({
    queryKey: ['interns'],
    queryFn: () => api.getInterns(),
  });

  const movementQueue = useMemo(() => buildMovementQueue(interns), [interns]);

  const handleAccept = (queueItem) => {
    setConfirmMovement({
      internId: queueItem.internId,
      internName: queueItem.internName,
      currentUnit: queueItem.currentUnit,
      isOverdue: queueItem.isOverdue,
      remainingDays: queueItem.remainingDays,
      overdueDays: queueItem.overdueDays,
    });
  };

  const handleReassign = (queueItem) => {
    setReassignConfirmation({
      internId: queueItem.internId,
      internName: queueItem.internName,
      currentUnitId: queueItem.currentUnitId,
      activeAssignment: queueItem.activeRotation,
      intern: queueItem.intern,
    });
  };

  const handleView = (queueItem) => {
    const intern = queueItem.intern || {};
    setViewingIntern({ ...intern, id: intern.id || intern._id });
  };

  const handleConfirmAccept = async (movement) => {
    try {
      await api.acceptMovement?.(movement.internId);
      // FIX: the individual InternDashboard modal reads from its own
      // ['intern', internId] and ['intern-schedule', internId] queries, which
      // this board never told to refetch — only ['interns'] here. So this
      // board's own list updated immediately, but an already-open dashboard
      // for the same intern kept showing the pre-accept unit until something
      // unrelated (a remount, a manual refresh) happened to fetch fresh data,
      // which could be hours later. Invalidate the same keys the dashboard's
      // own accept handler does, so both views stay in sync immediately.
      await queryClient.invalidateQueries({ queryKey: ['intern', movement.internId], exact: true });
      await queryClient.invalidateQueries({ queryKey: ['intern-schedule', movement.internId] });
      await queryClient.invalidateQueries({ queryKey: ['interns'] });
      setConfirmMovement(null);
    } catch (error) {
      console.error('Failed to accept movement:', error);
      // FIX: rethrow so ConfirmMovementModal's own error handling can show
      // this to the user, instead of silently swallowing it here and leaving
      // the modal with no feedback at all.
      throw error;
    }
  };

  const handleReassignSuccess = () => {
    // FIX: same missing keys as handleConfirmAccept above.
    const internId = reassignConfirmation?.internId;
    if (internId) {
      queryClient.invalidateQueries({ queryKey: ['intern', internId], exact: true });
      queryClient.invalidateQueries({ queryKey: ['intern-schedule', internId] });
    }
    queryClient.invalidateQueries({ queryKey: ['interns'] });
    setReassignConfirmation(null);
  };

  if (internsLoading) {
    return (
      <Card className="border-0 shadow-sm bg-white/70 backdrop-blur">
        <CardHeader>
          <CardTitle>Movement Queue</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-center h-32">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      <Card className="border-0 shadow-sm bg-white/70 backdrop-blur">
        <CardHeader>
          <CardTitle className="flex items-center space-x-2">
            <RotateCcw className="h-5 w-5 text-blue-600" />
            <span>Movement Queue</span>
          </CardTitle>
          <CardDescription>
            Interns currently pending movement, awaiting accept or reassignment
          </CardDescription>
        </CardHeader>
        <CardContent>
          {movementQueue.length === 0 ? (
            <div className="text-center py-8 text-gray-500">
              No interns are pending movement at this time
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-gray-500">
                    <th className="py-2 pr-4 font-medium">Intern</th>
                    <th className="py-2 pr-4 font-medium">Current Unit</th>
                    <th className="py-2 pr-4 font-medium text-center">Days in Unit</th>
                    <th className="py-2 pr-4 font-medium">Status</th>
                    <th className="py-2 pr-4 font-medium">Next Assignment</th>
                    <th className="py-2 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {movementQueue.map((item) => (
                    <tr
                      key={item.internId}
                      className={`border-b last:border-b-0 ${item.overdueDays > 0 ? 'bg-red-50' : ''}`}
                    >
                      <td className="py-3 pr-4 font-medium text-gray-900">{item.internName}</td>
                      <td className="py-3 pr-4 text-gray-700">{item.currentUnit}</td>
                      <td className="py-3 pr-4 text-center text-gray-600">{item.elapsedDays} days</td>
                      <td className="py-3 pr-4">
                        <div className="flex flex-col gap-1">
                          <span className="inline-block w-fit px-2 py-1 rounded text-xs font-medium bg-amber-100 text-amber-800">
                            Pending
                          </span>
                          <span
                            className={`text-xs ${item.overdueDays > 0 ? 'text-red-600' : 'text-gray-500'}`}
                          >
                            {item.overdueDays > 0
                              ? `Expired ${item.overdueDays} day${item.overdueDays === 1 ? '' : 's'} ago`
                              : item.status}
                          </span>
                        </div>
                      </td>
                      <td className="py-3 pr-4 text-gray-700">{item.nextUnitName || 'Not yet determined'}</td>
                      <td className="py-3">
                        <div className="flex flex-col gap-1">
                          <MovementControls
                            item={{
                              isOverdue: item.overdueDays > 0 || (item.remainingDays !== null && item.remainingDays <= 0),
                              remainingDays: item.remainingDays,
                              hasUpcomingRotation: Boolean(item.upcomingRotation),
                            }}
                            onAccept={() => handleAccept(item)}
                            onReassign={() => handleReassign(item)}
                            className="gap-1"
                          />
                          <button
                            className="flex items-center justify-center gap-1 px-3 py-2 border border-gray-300 hover:bg-gray-50 text-gray-700 rounded-md text-sm font-medium transition-colors"
                            title="View intern dashboard"
                            onClick={() => handleView(item)}
                          >
                            <Eye className="h-4 w-4" />
                            View
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {confirmMovement && (
        <ConfirmMovementModal
          movement={confirmMovement}
          isPending={false}
          onClose={() => setConfirmMovement(null)}
          onConfirm={handleConfirmAccept}
        />
      )}

      {reassignConfirmation && (
        <ReassignNextModal
          confirmation={reassignConfirmation}
          onClose={() => setReassignConfirmation(null)}
          onSuccess={handleReassignSuccess}
        />
      )}

      {viewingIntern && (
        <InternDashboard
          intern={viewingIntern}
          onClose={() => setViewingIntern(null)}
          onInternUpdated={(updated) => {
            if (!updated) return;
            setViewingIntern((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
            queryClient.invalidateQueries({
              predicate: (query) => Array.isArray(query.queryKey) && query.queryKey[0] === 'interns',
            });
          }}
        />
      )}
    </>
  );
}