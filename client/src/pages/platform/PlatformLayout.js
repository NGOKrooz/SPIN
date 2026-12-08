import React from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';
import { useAuth } from '../../contexts/AuthContext';

const SECTIONS = [
  { to: '/platform', label: 'Overview', end: true },
  { to: '/platform/hospitals', label: 'Hospitals' },
  { to: '/platform/users', label: 'Users' },
  { to: '/platform/registrations', label: 'Approvals' },
  { to: '/platform/superusers', label: 'Superusers' },
  { to: '/platform/audit', label: 'Audit log' },
  { to: '/platform/settings', label: 'Settings' },
];

// Shell of the platform console. Only rendered for Platform Superusers
// (RequirePlatformAdmin); every API behind it enforces the same.
export default function PlatformLayout() {
  const { user, organization, accessMode, logout } = useAuth();
  const navigate = useNavigate();
  const firstName = user.fullName.split(/\s+/)[0];

  return (
    <div className="min-h-screen app-bg">
      <header className="border-b border-gray-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-6 w-6 text-blue-700" aria-hidden="true" />
            <div>
              <h1 className="text-lg font-semibold leading-tight text-gray-900">SPIN Platform Console</h1>
              <p className="text-xs text-gray-600">Welcome, {firstName} · {user.email}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {organization && (
              <Button asChild variant="outline" size="sm">
                <Link to="/">
                  Back to {organization.shortName}{accessMode === 'platform' ? ' (superuser access)' : ''}
                </Link>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={async () => {
                await logout();
                navigate('/login', { replace: true });
              }}
            >
              Sign out
            </Button>
          </div>
        </div>
        <nav className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-4" aria-label="Platform console">
          {SECTIONS.map((s) => (
            <NavLink
              key={s.to}
              to={s.to}
              end={s.end}
              className={({ isActive }) => cn(
                'whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium',
                isActive ? 'border-blue-700 text-blue-800' : 'border-transparent text-gray-600 hover:text-gray-900'
              )}
            >
              {s.label}
            </NavLink>
          ))}
        </nav>
      </header>
      <main className="mx-auto max-w-6xl space-y-4 px-4 py-6">
        <Outlet />
      </main>
    </div>
  );
}
