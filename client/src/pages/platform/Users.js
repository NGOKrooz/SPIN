import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '../../components/ui/button';
import { FormError, inputClass } from '../../components/auth/AuthShell';
import { ROLE_LABELS, useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../hooks/use-toast';
import { platformAPI } from '../../services/api';
import { Empty, Loading, Pager, PlatformBadge, StatusBadge, formatDateTime } from './shared';

const FILTERS = [
  { key: 'all', label: 'All accounts' },
  { key: 'superusers', label: 'Superusers' },
  { key: 'inactive', label: 'Deactivated' },
];

export default function Users() {
  const { user: me } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const [page, setPage] = useState(1);

  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'users', filter, applied, page],
    queryFn: () => platformAPI.listUsers({ filter, search: applied || undefined, page }),
  });

  const toggle = useMutation({
    mutationFn: (u) => (u.isActive ? platformAPI.deactivateUser(u.id) : platformAPI.reactivateUser(u.id)),
    onSuccess: (_res, u) => toast({ title: u.isActive ? 'Account deactivated' : 'Account reactivated', description: u.email }),
    onError: (err) => toast({ title: 'Could not change the account', description: err.message, variant: 'destructive' }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['platform', 'users'] }),
  });

  const users = (data && data.users) || [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <form className="flex flex-1 gap-2" onSubmit={(e) => { e.preventDefault(); setApplied(search.trim()); setPage(1); }}>
          <input aria-label="Search users" placeholder="Search by name or email" className={`${inputClass(false)} max-w-md`} value={search} onChange={(e) => setSearch(e.target.value)} />
          <Button type="submit" variant="outline">Search</Button>
        </form>
        <div role="tablist" aria-label="Account filter" className="flex gap-1">
          {FILTERS.map((f) => (
            <Button key={f.key} type="button" role="tab" size="sm" aria-selected={filter === f.key} variant={filter === f.key ? 'hospital' : 'outline'} onClick={() => { setFilter(f.key); setPage(1); }}>
              {f.label}
            </Button>
          ))}
        </div>
      </div>
      {data && <p className="text-xs text-gray-500">{data.total} account{data.total === 1 ? '' : 's'}</p>}

      {isLoading && <Loading>Loading accounts…</Loading>}
      {error && <FormError message={error.message || 'Could not load accounts'} />}
      {!isLoading && !error && users.length === 0 && <Empty>No accounts match.</Empty>}

      <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
        {users.map((u) => {
          const isSelf = me && me.id === u.id;
          const canToggle = !u.isPlatformAdmin && !isSelf;
          return (
            <li key={u.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm" data-testid="user-row">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-gray-900">{u.fullName}</span>
                  <span className="text-gray-600">{u.email}</span>
                  {u.isPlatformAdmin && <PlatformBadge />}
                  <StatusBadge status={u.isActive ? 'active' : 'deactivated'} />
                </p>
                <p className="mt-1 text-xs text-gray-500">
                  {u.hospitals.length
                    ? u.hospitals.map((h) => `${h.shortName || h.name} (${ROLE_LABELS[h.role] || h.role})`).join(', ')
                    : 'No hospital workspace'}
                  {' · '}Registered {formatDateTime(u.registeredAt)} · Last sign-in {formatDateTime(u.lastLoginAt)}
                  {u.approvalStatus ? ` · Approval: ${u.approvalStatus}` : ''}
                  {!u.emailVerified ? ' · Email not verified' : ''}
                </p>
              </div>
              {canToggle && (
                <Button
                  type="button"
                  size="sm"
                  variant={u.isActive ? 'outline' : 'hospital'}
                  disabled={toggle.isPending}
                  onClick={() => {
                    // eslint-disable-next-line no-alert
                    if (u.isActive && !window.confirm(`Deactivate ${u.email}? They are signed out everywhere and cannot sign in until reactivated.`)) return;
                    toggle.mutate(u);
                  }}
                >
                  {u.isActive ? 'Deactivate' : 'Reactivate'}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      <Pager data={data} onPage={setPage} />
    </div>
  );
}
