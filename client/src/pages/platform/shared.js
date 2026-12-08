import React from 'react';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';

export const formatDateTime = (value) => (value
  ? new Date(value).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '—');

export const place = (h) => [h.city, h.state, h.country].filter(Boolean).join(', ');

const ACTION_LABELS = {
  'platform.workspace_opened': 'Opened hospital workspace',
  'platform.hospital_suspended': 'Suspended hospital',
  'platform.hospital_reactivated': 'Reactivated hospital',
  'platform.registration_approved': 'Approved registration',
  'platform.registration_rejected': 'Rejected registration',
  'platform.user_deactivated': 'Deactivated account',
  'platform.user_reactivated': 'Reactivated account',
  'platform.superuser_invited': 'Invited a Platform Superuser',
  'platform.superuser_invitation_accepted': 'Accepted Platform Superuser invitation',
  'platform.superuser_invitation_revoked': 'Revoked Platform Superuser invitation',
  'platform.superuser_invitation_denied': 'Superuser invitation refused (wrong password)',
  'platform.admin_granted': 'Granted platform role (command line)',
  'platform.admin_revoked': 'Removed platform role (command line)',
  'platform.request': 'Platform console request',
  'platform.founder_bootstrapped': 'Founder account created (command line)',
  'platform.password_link_issued': 'Password link issued (command line)',
  'workspace.write': 'Changed hospital data',
  'organization.registered': 'Registered hospital',
  'organization.updated': 'Updated hospital profile',
  'organization.logo_updated': 'Updated hospital logo',
  'organization.logo_removed': 'Removed hospital logo',
  'organization.member_updated': 'Changed a staff member',
  'organization.invitation_created': 'Invited staff',
  'organization.invitation_revoked': 'Revoked staff invitation',
  'organization.invitation_accepted': 'Joined through invitation',
  'auth.login': 'Signed in',
  'auth.logout': 'Signed out',
  'auth.login_failed': 'Failed sign-in',
  'auth.switch_organization': 'Switched workspace',
};

export const actionLabel = (action) => ACTION_LABELS[action] || action;

const OUTCOMES = {
  pending: 'outcome not recorded',
  client_disconnected: 'connection closed before the reply; may or may not have completed',
};

// One line of context for an audit entry. Metadata never holds secrets.
export function auditDetail(entry) {
  const m = entry.metadata || {};
  const r = entry.request || {};
  const parts = [];
  if (r.method && r.route) parts.push(`${r.method} ${r.route} → ${OUTCOMES[r.status] || r.status}`);
  if (m.outcome === 'failed_not_granted') parts.push('failed; nothing was granted');
  if (m.hospital && !entry.organization) parts.push(m.hospital);
  if (m.email) parts.push(m.email);
  if (m.reason) parts.push(`Reason: ${m.reason}`);
  if (m.delivery) parts.push(m.delivery === 'manual' ? 'link handed over manually' : 'link emailed');
  return parts.join(' · ');
}

export function StatusBadge({ status }) {
  const styles = {
    active: 'bg-green-100 text-green-800',
    suspended: 'bg-red-100 text-red-800',
    deactivated: 'bg-gray-200 text-gray-700',
    pending: 'bg-amber-100 text-amber-900',
    accepted: 'bg-green-100 text-green-800',
    revoked: 'bg-gray-200 text-gray-700',
    expired: 'bg-gray-200 text-gray-700',
  };
  return (
    <span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium capitalize', styles[status] || 'bg-gray-100 text-gray-700')}>
      {status}
    </span>
  );
}

export function PlatformBadge({ children = 'Platform Superuser' }) {
  return <span className="inline-flex rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-800">{children}</span>;
}

// Previous / next through a paged list ({ total, page, pageSize } from the API).
export function Pager({ data, onPage }) {
  if (!data || !data.total || data.total <= data.pageSize) return null;
  const pages = Math.ceil(data.total / data.pageSize);
  return (
    <nav className="flex items-center justify-between text-sm text-gray-600" aria-label="Pages">
      <span>Page {data.page} of {pages} · {data.total} in total</span>
      <span className="flex gap-2">
        <Button type="button" size="sm" variant="outline" disabled={data.page <= 1} onClick={() => onPage(data.page - 1)}>Previous</Button>
        <Button type="button" size="sm" variant="outline" disabled={data.page >= pages} onClick={() => onPage(data.page + 1)}>Next</Button>
      </span>
    </nav>
  );
}

export function Empty({ children }) {
  return (
    <p className="rounded-md border border-dashed border-gray-300 bg-white p-6 text-center text-sm text-gray-600">{children}</p>
  );
}

export function Loading({ children = 'Loading…' }) {
  return <p className="text-sm text-gray-600" role="status">{children}</p>;
}

export function AuditList({ entries, showHospital = true }) {
  if (!entries || entries.length === 0) return <Empty>No activity recorded yet.</Empty>;
  return (
    <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white" data-testid="audit-list">
      {entries.map((e) => (
        <li key={e.id} className="flex flex-col gap-0.5 px-4 py-2 text-sm sm:flex-row sm:items-baseline sm:gap-3">
          <span className="w-40 flex-shrink-0 text-xs text-gray-500">{formatDateTime(e.createdAt)}</span>
          <span className="min-w-0 flex-1">
            <span className="font-medium text-gray-900">{actionLabel(e.action)}</span>
            {showHospital && e.organization && <span className="text-gray-700"> · {e.organization.name}</span>}
            {e.metadata && e.metadata.accessMode === 'platform' && <span className="ml-2"><PlatformBadge>via platform</PlatformBadge></span>}
            {auditDetail(e) && <span className="block truncate text-xs text-gray-500">{auditDetail(e)}</span>}
          </span>
          <span className="truncate text-xs text-gray-600 sm:w-56 sm:text-right">{e.actor ? `${e.actor.fullName} (${e.actor.email})` : 'System / command line'}</span>
        </li>
      ))}
    </ul>
  );
}
