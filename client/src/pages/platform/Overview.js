import React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { FormError } from '../../components/auth/AuthShell';
import { platformAPI } from '../../services/api';
import { AuditList, Loading } from './shared';

function Stat({ label, value, to, tone = 'default' }) {
  const body = (
    <div className={`rounded-lg border bg-white p-4 shadow-sm ${tone === 'warn' && value > 0 ? 'border-amber-300' : 'border-gray-200'}`}>
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</p>
      <p className="mt-1 text-2xl font-semibold text-gray-900" data-testid={`stat-${label}`}>{value}</p>
    </div>
  );
  return to ? <Link to={to} className="block hover:opacity-90">{body}</Link> : body;
}

export default function Overview() {
  const { data, isLoading, error } = useQuery({ queryKey: ['platform', 'overview'], queryFn: platformAPI.overview });
  if (isLoading) return <Loading>Loading overview…</Loading>;
  if (error) return <FormError message={error.message || 'Could not load the overview'} />;
  const c = data.counts;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Hospitals" value={c.hospitals} to="/platform/hospitals" />
        <Stat label="Active" value={c.activeHospitals} to="/platform/hospitals?status=active" />
        <Stat label="Suspended" value={c.suspendedHospitals} to="/platform/hospitals?status=suspended" tone="warn" />
        <Stat label="Users" value={c.users} to="/platform/users" />
        <Stat
          label="Pending approvals"
          value={data.manualApproval ? c.pendingApprovals : '—'}
          to="/platform/registrations"
          tone="warn"
        />
        <Stat label="Superusers" value={c.superusers} to="/platform/superusers" />
      </div>
      {!data.manualApproval && (
        <p className="text-xs text-gray-500">Manual approval is off on this server: accounts are cleared by email verification.</p>
      )}

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-900">Recent platform activity</h2>
          <Link to="/platform/audit" className="text-sm text-blue-700 hover:underline">Full audit log</Link>
        </div>
        <AuditList entries={data.recentActivity} />
      </section>
    </div>
  );
}
