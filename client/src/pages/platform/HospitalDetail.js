import React, { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { FormError, inputClass } from '../../components/auth/AuthShell';
import { ROLE_LABELS } from '../../contexts/AuthContext';
import { useToast } from '../../hooks/use-toast';
import { platformAPI } from '../../services/api';
import useOpenHospital from './useOpenHospital';
import { AuditList, Loading, PlatformBadge, StatusBadge, formatDateTime, place } from './shared';

function SuspendControl({ hospital, onDone }) {
  const { toast } = useToast();
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const suspended = hospital.status === 'suspended';

  const mutation = useMutation({
    mutationFn: () => (suspended ? platformAPI.reactivateHospital(hospital.id) : platformAPI.suspendHospital(hospital.id, reason.trim())),
    onSuccess: () => {
      toast({ title: suspended ? 'Hospital reactivated' : 'Hospital suspended', description: hospital.name });
      setConfirming(false);
      setReason('');
      onDone();
    },
    onError: (err) => {
      toast({ title: 'Could not change the hospital status', description: err.message, variant: 'destructive' });
      onDone();
    },
  });

  if (suspended) {
    return (
      <Button type="button" variant="hospital" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
        {mutation.isPending ? 'Reactivating…' : 'Reactivate hospital'}
      </Button>
    );
  }
  if (!confirming) {
    return <Button type="button" variant="outline" onClick={() => setConfirming(true)}>Suspend hospital</Button>;
  }
  return (
    <div className="w-full space-y-2 rounded-md border border-red-200 bg-red-50 p-3">
      <p className="text-sm text-red-900">
        Suspending closes this workspace to all of its staff, and to superusers, on their next request. Data is kept and the hospital can be reactivated.
      </p>
      <label htmlFor="suspend-reason" className="block text-sm font-medium text-gray-700">Reason (shown to the hospital's staff when they sign in, and kept in the audit log)</label>
      <input id="suspend-reason" className={inputClass(false)} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
      <div className="flex gap-2">
        <Button type="button" variant="destructive" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
          {mutation.isPending ? 'Suspending…' : 'Confirm suspension'}
        </Button>
        <Button type="button" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
      </div>
    </div>
  );
}

export default function HospitalDetail() {
  const { hospitalId } = useParams();
  const queryClient = useQueryClient();
  const { open, openingId } = useOpenHospital();
  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'hospital', hospitalId],
    queryFn: () => platformAPI.getHospital(hospitalId),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['platform'] });

  if (isLoading) return <Loading>Loading hospital…</Loading>;
  if (error) return <FormError message={error.message || 'Could not load this hospital'} />;
  const h = data.hospital;

  return (
    <div className="space-y-4">
      <Link to="/platform/hospitals" className="text-sm text-blue-700 hover:underline">← All hospitals</Link>
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center gap-2 text-xl">
            {h.name}{h.shortName ? ` (${h.shortName})` : ''} <StatusBadge status={h.status} />
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            <div><dt className="inline text-gray-500">Location: </dt><dd className="inline">{place(h) || '—'}</dd></div>
            <div><dt className="inline text-gray-500">Type: </dt><dd className="inline">{[h.institutionType, h.department].filter(Boolean).join(' · ') || '—'}</dd></div>
            <div><dt className="inline text-gray-500">Contact: </dt><dd className="inline break-all">{[h.contactEmail, h.contactPhone].filter(Boolean).join(' · ') || '—'}</dd></div>
            <div><dt className="inline text-gray-500">Registered: </dt><dd className="inline">{formatDateTime(h.createdAt)}</dd></div>
            <div><dt className="inline text-gray-500">Records: </dt><dd className="inline">{h.records.interns} interns · {h.records.units} units · {h.records.rotations} rotations</dd></div>
            {h.address && <div><dt className="inline text-gray-500">Address: </dt><dd className="inline">{h.address}</dd></div>}
            {h.status === 'suspended' && (
              <div className="sm:col-span-2 text-red-800">
                Suspended {formatDateTime(h.suspendedAt)}{h.suspendedBy ? ` by ${h.suspendedBy.fullName}` : ''}{h.suspensionReason ? ` — ${h.suspensionReason}` : ''}
              </div>
            )}
          </dl>
          <div className="flex flex-wrap gap-2">
            {h.status === 'active' && (
              <Button type="button" variant="hospital" disabled={openingId === h.id} onClick={() => open(h)}>
                {openingId === h.id ? 'Opening…' : 'Open workspace as superuser'}
              </Button>
            )}
            <SuspendControl hospital={h} onDone={refresh} />
          </div>
        </CardContent>
      </Card>

      <section className="space-y-2">
        <h2 className="text-base font-semibold text-gray-900">Staff ({h.members.length})</h2>
        <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
          {h.members.map((m) => (
            <li key={m.userId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm">
              <span>
                <span className="font-medium text-gray-900">{m.fullName}</span>{' '}
                <span className="text-gray-600">{m.email}</span>{' '}
                {m.isPlatformAdmin && <PlatformBadge />}
              </span>
              <span className="flex items-center gap-2 text-xs text-gray-600">
                {ROLE_LABELS[m.role] || m.role} <StatusBadge status={m.status} /> Last sign-in {formatDateTime(m.lastLoginAt)}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-900">Recent activity in this hospital</h2>
          <Link to={`/platform/audit?hospital=${h.id}`} className="text-sm text-blue-700 hover:underline">Full log</Link>
        </div>
        <AuditList entries={h.recentAudit} showHospital={false} />
      </section>
    </div>
  );
}
