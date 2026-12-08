import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Button } from '../../components/ui/button';
import { FormError } from '../../components/auth/AuthShell';
import { platformAPI } from '../../services/api';
import { AuditList, Loading } from './shared';

const ACTIONS = [
  { key: '', label: 'All events' },
  { key: 'platform.', label: 'Platform decisions' },
  { key: 'workspace.', label: 'Hospital data changes' },
  { key: 'organization.', label: 'Hospital settings and staff' },
  { key: 'auth.', label: 'Sign-in' },
];

export default function AuditLog() {
  const [params] = useSearchParams();
  const hospital = params.get('hospital') || '';
  const [action, setAction] = useState('');
  const [platformOnly, setPlatformOnly] = useState(false);

  const query = useInfiniteQuery({
    queryKey: ['platform', 'audit', action, platformOnly, hospital],
    queryFn: ({ pageParam }) => platformAPI.auditLog({
      action: action || undefined,
      platformOnly: platformOnly ? 'true' : undefined,
      hospital: hospital || undefined,
      before: pageParam || undefined,
    }),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextBefore || undefined,
  });
  const entries = query.data ? query.data.pages.flatMap((p) => p.entries) : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="audit-action" className="text-sm text-gray-700">Show</label>
        <select id="audit-action" className="h-9 rounded-md border border-gray-300 bg-white px-2 text-sm" value={action} onChange={(e) => setAction(e.target.value)}>
          {ACTIONS.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
        </select>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" checked={platformOnly} onChange={(e) => setPlatformOnly(e.target.checked)} />
          Superuser actions only
        </label>
        {hospital && <span className="text-xs text-gray-500">Filtered to one hospital</span>}
      </div>
      <p className="text-xs text-gray-500">
        Every change made in a hospital workspace is recorded with the person, hospital, method, path, result and whether it came through superuser access. Request contents are never recorded.
      </p>
      {query.isLoading && <Loading>Loading audit log…</Loading>}
      {query.error && <FormError message={query.error.message || 'Could not load the audit log'} />}
      {!query.isLoading && !query.error && <AuditList entries={entries} />}
      {query.hasNextPage && (
        <Button type="button" variant="outline" disabled={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
          {query.isFetchingNextPage ? 'Loading…' : 'Load older entries'}
        </Button>
      )}
    </div>
  );
}
