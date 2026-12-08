import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, CheckCircle2, Clock, ShieldCheck, XCircle } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { FormError, inputClass } from '../../components/auth/AuthShell';
import { ROLE_LABELS } from '../../contexts/AuthContext';
import { useToast } from '../../hooks/use-toast';
import { platformAPI } from '../../services/api';
import { Pager, formatDateTime, place } from './shared';

const TABS = [
  { key: 'pending', label: 'Pending', icon: Clock },
  { key: 'approved', label: 'Approved', icon: CheckCircle2 },
  { key: 'rejected', label: 'Rejected', icon: XCircle },
];

function HospitalSummary({ hospital }) {
  return (
    <li className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
      <div className="flex items-center gap-2 font-medium text-gray-900">
        <Building2 className="h-4 w-4 text-gray-500" aria-hidden="true" />
        {hospital.name}{hospital.shortName ? ` (${hospital.shortName})` : ''}
      </div>
      <div className="mt-1 text-gray-600">
        {[hospital.institutionType, hospital.department, place(hospital)].filter(Boolean).join(' · ') || '—'}
      </div>
      <div className="mt-1 text-xs text-gray-500">
        Role: {ROLE_LABELS[hospital.role] || hospital.role || '—'} · Created {formatDateTime(hospital.registeredAt)}
      </div>
    </li>
  );
}

function RegistrationCard({ registration, busy, canDecide, onApprove, onReject }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const r = registration;
  const decided = r.approvalStatus === 'approved' || r.approvalStatus === 'rejected';

  return (
    <Card data-testid="registration" data-email={r.email}>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">{r.fullName}</CardTitle>
        <CardDescription className="break-all">{r.email}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
          <div><dt className="inline text-gray-500">Registered: </dt><dd className="inline">{formatDateTime(r.registeredAt)}</dd></div>
          <div><dt className="inline text-gray-500">Last sign-in: </dt><dd className="inline">{formatDateTime(r.lastLoginAt)}</dd></div>
          {decided && (
            <div className="sm:col-span-2">
              <dt className="inline text-gray-500">{r.approvalStatus === 'approved' ? 'Approved' : 'Rejected'}: </dt>
              <dd className="inline">
                {formatDateTime(r.decidedAt)}
                {r.decidedBy ? ` by ${r.decidedBy.fullName}` : ' (command line)'}
              </dd>
            </div>
          )}
          {r.reason && (
            <div className="sm:col-span-2"><dt className="inline text-gray-500">Reason: </dt><dd className="inline">{r.reason}</dd></div>
          )}
        </dl>

        <div>
          <p className="mb-1 text-xs font-medium uppercase tracking-wide text-gray-500">Hospital workspaces</p>
          {r.hospitals.length ? (
            <ul className="space-y-2">{r.hospitals.map((h) => <HospitalSummary key={h.id} hospital={h} />)}</ul>
          ) : (
            <p className="text-sm text-gray-600">No hospital workspace.</p>
          )}
        </div>

        {r.isPlatformAdmin && (
          <p className="flex items-center gap-1 text-sm text-blue-700"><ShieldCheck className="h-4 w-4" aria-hidden="true" /> Platform administrator</p>
        )}

        {!canDecide ? null : rejecting ? (
          <div className="space-y-2">
            <label htmlFor={`reason-${r.id}`} className="block text-sm font-medium text-gray-700">Reason (optional, kept in the audit log)</label>
            <input
              id={`reason-${r.id}`}
              className={inputClass(false)}
              maxLength={300}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="destructive" disabled={busy} onClick={() => onReject(r, reason.trim())}>
                Confirm rejection
              </Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => { setRejecting(false); setReason(''); }}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {r.approvalStatus !== 'approved' && (
              <Button type="button" variant="hospital" disabled={busy} onClick={() => onApprove(r)}>
                Approve
              </Button>
            )}
            {r.approvalStatus !== 'rejected' && !r.isPlatformAdmin && (
              <Button type="button" variant="outline" disabled={busy} onClick={() => setRejecting(true)}>
                Reject
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// Platform console: reviews new registrations (staging manual approval).
// Shows account and hospital profile details only, never hospital records.
export default function Registrations() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState('pending');
  const [page, setPage] = useState(1);

  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'registrations', tab, page],
    queryFn: () => platformAPI.listRegistrations(tab, page),
  });

  const settle = () => queryClient.invalidateQueries({ queryKey: ['platform', 'registrations'] });
  const onError = (title) => (err) => {
    toast({ title, description: err.message, variant: 'destructive' });
    settle();
  };

  const approve = useMutation({
    mutationFn: (r) => platformAPI.approve(r.id),
    onSuccess: (_res, r) => { toast({ title: 'Registration approved', description: r.email }); settle(); },
    onError: onError('Could not approve'),
  });
  const reject = useMutation({
    mutationFn: ({ r, reason }) => platformAPI.reject(r.id, reason),
    onSuccess: (_res, { r }) => { toast({ title: 'Registration rejected', description: r.email }); settle(); },
    onError: onError('Could not reject'),
  });
  const busy = approve.isPending || reject.isPending;

  const counts = (data && data.counts) || {};
  const registrations = (data && data.registrations) || [];
  const canDecide = Boolean(data && data.manualApproval);

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">
        New accounts cannot open any hospital workspace until approved here. Every decision is recorded in the audit log.
      </p>
      {data && !data.manualApproval && (
        <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900" data-testid="manual-approval-off">
          Manual approval is not enabled on this server: accounts are cleared by email verification, so no decisions can be made here.
        </p>
      )}

      <div role="tablist" aria-label="Registration status" className="flex flex-wrap gap-2">
        {TABS.map(({ key, label, icon: Icon }) => (
          <Button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            variant={tab === key ? 'hospital' : 'outline'}
            size="sm"
            onClick={() => { setTab(key); setPage(1); }}
          >
            <Icon className="mr-1 h-4 w-4" aria-hidden="true" />
            {label}{counts[key] !== undefined ? ` (${counts[key]})` : ''}
          </Button>
        ))}
      </div>

      {isLoading && <p className="text-sm text-gray-600" role="status">Loading registrations…</p>}
      {error && <FormError message={error.message || 'Could not load registrations'} />}
      {!isLoading && !error && registrations.length === 0 && (
        <p className="rounded-md border border-dashed border-gray-300 bg-white p-6 text-center text-sm text-gray-600">
          No {tab} registrations.
        </p>
      )}
      <div className="space-y-3">
        {registrations.map((r) => (
          <RegistrationCard
            key={r.id}
            registration={r}
            busy={busy}
            canDecide={canDecide}
            onApprove={(reg) => approve.mutate(reg)}
            onReject={(reg, reason) => reject.mutate({ r: reg, reason })}
          />
        ))}
      </div>
      {data && <Pager data={{ total: counts[tab], page: data.page, pageSize: data.pageSize }} onPage={setPage} />}
    </div>
  );
}
