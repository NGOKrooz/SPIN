import React, { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Building2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { FormError, inputClass } from '../../components/auth/AuthShell';
import { platformAPI } from '../../services/api';
import useOpenHospital from './useOpenHospital';
import { Empty, Loading, Pager, StatusBadge, formatDateTime, place } from './shared';

const FILTERS = [
  { key: '', label: 'All' },
  { key: 'active', label: 'Active' },
  { key: 'suspended', label: 'Suspended' },
];

export default function Hospitals() {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') || '';
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const [page, setPage] = useState(1);
  const { open, openingId } = useOpenHospital();

  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'hospitals', status, applied, page],
    queryFn: () => platformAPI.listHospitals({ status: status || undefined, search: applied || undefined, page }),
  });
  const hospitals = (data && data.hospitals) || [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <form
          className="flex flex-1 gap-2"
          onSubmit={(e) => { e.preventDefault(); setApplied(search.trim()); setPage(1); }}
        >
          <input
            aria-label="Search hospitals"
            placeholder="Search by name, city or email"
            className={`${inputClass(false)} max-w-md`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Button type="submit" variant="outline">Search</Button>
        </form>
        <div role="tablist" aria-label="Hospital status" className="flex gap-1">
          {FILTERS.map((f) => (
            <Button
              key={f.key || 'all'}
              type="button"
              role="tab"
              size="sm"
              aria-selected={status === f.key}
              variant={status === f.key ? 'hospital' : 'outline'}
              onClick={() => { setParams(f.key ? { status: f.key } : {}); setPage(1); }}
            >
              {f.label}
            </Button>
          ))}
        </div>
      </div>

      {isLoading && <Loading>Loading hospitals…</Loading>}
      {error && <FormError message={error.message || 'Could not load hospitals'} />}
      {!isLoading && !error && hospitals.length === 0 && <Empty>No hospitals match.</Empty>}

      <ul className="space-y-2">
        {hospitals.map((h) => (
          <li key={h.id} className="rounded-lg border border-gray-200 bg-white p-4 shadow-sm" data-testid="hospital-row">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-2 font-medium text-gray-900">
                  <Building2 className="h-4 w-4 text-gray-500" aria-hidden="true" />
                  {h.name}{h.shortName ? ` (${h.shortName})` : ''}
                  <StatusBadge status={h.status} />
                </p>
                <p className="mt-1 text-sm text-gray-600">{[h.institutionType, h.department, place(h)].filter(Boolean).join(' · ') || '—'}</p>
                <p className="mt-1 text-xs text-gray-500">
                  Owner{h.owners.length === 1 ? '' : 's'}: {h.owners.map((o) => `${o.fullName} (${o.email})`).join(', ') || '—'}
                  {' · '}{h.memberCount} active staff · Registered {formatDateTime(h.createdAt)}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline" size="sm"><Link to={`/platform/hospitals/${h.id}`}>Details</Link></Button>
                {h.status === 'active' && (
                  <Button type="button" variant="hospital" size="sm" disabled={openingId === h.id} onClick={() => open(h)}>
                    {openingId === h.id ? 'Opening…' : 'Open workspace'}
                  </Button>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
      <Pager data={data} onPage={setPage} />
    </div>
  );
}
