import React, { useEffect, useRef, useState } from 'react';
import { Outlet, Link, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  Users,
  Building2,
  Settings,
  Stethoscope,
  X,
  RotateCcw,
  Building,
  UserCog,
  LogOut,
  ChevronDown,
  ShieldCheck,
} from 'lucide-react';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import HospitalLogo from './HospitalLogo';
import { useAuth, ROLE_LABELS } from '../contexts/AuthContext';

const navigation = [
  { name: 'Dashboard', href: '/', icon: LayoutDashboard },
  { name: 'Interns', href: '/interns', icon: Users },
  { name: 'Units', href: '/units', icon: Building2 },
  { name: 'Rotations', href: '/rotations', icon: RotateCcw },
  { name: 'Staff', href: '/staff', icon: UserCog, permission: 'members:read' },
  { name: 'Hospital', href: '/organization', icon: Building },
  { name: 'Settings', href: '/settings', icon: Settings },
];

function AccountMenu({ align = 'right' }) {
  const { user, role, organization, memberships, accessMode, switchOrganization, logout } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onClick = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!user) return null;
  const otherWorkspaces = memberships.filter((m) => !organization || m.organizationId !== organization.id);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        className="flex items-center gap-2 rounded-md px-2 py-1 text-xs text-gray-700 hover:bg-gray-100"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-100 text-[11px] font-semibold text-blue-800">
          {user.fullName.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase()}
        </span>
        <span className="max-w-[160px] truncate font-medium">{user.fullName}</span>
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && (
        <div
          role="menu"
          className={cn(
            'absolute z-50 mt-1 w-64 rounded-lg border border-gray-200 bg-white p-1 text-sm shadow-lg',
            align === 'right' ? 'right-0' : 'left-0 bottom-full mb-1'
          )}
        >
          <div className="px-3 py-2">
            <p className="truncate font-medium text-gray-900">{user.fullName}</p>
            <p className="truncate text-xs text-gray-500">{user.email}</p>
            <p className="mt-1 text-xs text-gray-600">
              {accessMode === 'platform' ? 'Platform Superuser access' : (ROLE_LABELS[role] || role)} · {organization && organization.shortName}
            </p>
          </div>
          {otherWorkspaces.length > 0 && (
            <div className="border-t border-gray-100 py-1">
              <p className="px-3 py-1 text-xs uppercase tracking-wide text-gray-400">Switch workspace</p>
              {otherWorkspaces.map((m) => (
                <button
                  key={m.organizationId}
                  type="button"
                  role="menuitem"
                  className="block w-full truncate rounded px-3 py-1.5 text-left text-gray-700 hover:bg-gray-100"
                  onClick={async () => {
                    setOpen(false);
                    await switchOrganization(m.organizationId);
                    navigate('/');
                  }}
                >
                  {m.name}
                </button>
              ))}
            </div>
          )}
          <div className="border-t border-gray-100 py-1">
            {user.isPlatformAdmin && (
              <Link to="/platform" role="menuitem" className="block rounded px-3 py-1.5 font-medium text-blue-800 hover:bg-blue-50" onClick={() => setOpen(false)}>
                Platform console
              </Link>
            )}
            <Link to="/settings" role="menuitem" className="block rounded px-3 py-1.5 text-gray-700 hover:bg-gray-100" onClick={() => setOpen(false)}>
              Account &amp; password
            </Link>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded px-3 py-1.5 text-left text-red-700 hover:bg-red-50"
              onClick={async () => {
                setOpen(false);
                await logout();
                navigate('/login', { replace: true });
              }}
            >
              <LogOut className="h-4 w-4" /> Sign out
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Always visible while a Platform Superuser works inside a hospital they reached
// through the platform rather than their own membership.
function PlatformAccessBanner() {
  const { user, organization, accessMode } = useAuth();
  if (accessMode !== 'platform' || !organization) return null;
  return (
    <div
      role="status"
      data-testid="platform-access-banner"
      className="flex flex-shrink-0 flex-wrap items-center justify-between gap-2 bg-amber-100 px-4 py-2 text-sm text-amber-950 md:pl-[17rem]"
    >
      <p className="flex min-w-0 items-center gap-2">
        <ShieldCheck className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
        <span className="min-w-0">
          <strong>Platform Superuser access</strong> to {organization.name} as {user.fullName}. Everything you change here is recorded and visible to this hospital's owners.
        </span>
      </p>
      <Link to="/platform" className="rounded-md bg-amber-900 px-3 py-1 text-xs font-medium text-white hover:bg-amber-800">
        Back to platform console
      </Link>
    </div>
  );
}

export default function Layout() {
  const location = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { organization, can, user } = useAuth();
  const visibleNavigation = navigation.filter((item) => !item.permission || can(item.permission));
  const isSuperuser = Boolean(user && user.isPlatformAdmin);

  return (
    <div className="h-screen-safe-md w-full overflow-visible md:overflow-hidden app-bg flex flex-col">
      <PlatformAccessBanner />
      {/* Mobile top bar - fixed, never scrolls */}
      <div className="md:hidden flex-shrink-0 z-50 flex h-14 items-center justify-between bg-white/90 px-4 shadow-sm backdrop-blur-md">
        <button
          aria-label="Open sidebar"
          className="inline-flex items-center rounded-md border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50"
          onClick={() => setSidebarOpen(true)}
        >
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="h-5 w-5">
            <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5M3.75 17.25h16.5" />
          </svg>
        </button>
        <div className="flex min-w-0 items-center space-x-2">
          <HospitalLogo organization={organization} className="h-8 w-8 flex-shrink-0" />
          <span className="truncate text-sm font-semibold text-gray-900">{organization ? organization.shortName : 'SPIN'}</span>
        </div>
        <AccountMenu />
      </div>

      {/* Sidebar */}
      {/* Overlay for mobile */}
      {sidebarOpen && (
        <div
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 z-40 bg-black/30 backdrop-blur-sm md:hidden"
        />
      )}
      <div
        className={cn(
          "fixed inset-y-0 left-0 z-50 w-64 bg-white/90 backdrop-blur-md shadow-xl transform transition-transform duration-200 ease-in-out",
          sidebarOpen ? "translate-x-0" : "-translate-x-full",
          "md:translate-x-0"
        )}
      >
        <div className="flex h-full flex-col">
          {/* Logo */}
          <div className="flex h-16 items-center justify-between px-4 glass-header md:hidden">
            <div className="flex items-center space-x-2">
              <div className="hospital-gradient rounded-lg p-2">
                <Stethoscope className="h-5 w-5 text-white" />
              </div>
              <div>
                <h1 className="text-lg font-bold text-gray-900 leading-tight">SPIN</h1>
              </div>
            </div>
            <Button variant="ghost" size="icon" onClick={() => setSidebarOpen(false)}>
              <X className="h-4 w-4" />
            </Button>
          </div>
          <div className="hidden h-16 items-center px-4 glass-header md:flex">
            <div className="flex items-center space-x-2">
              <div className="hospital-gradient rounded-lg p-2">
                <Stethoscope className="h-6 w-6 text-white" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-gray-900">SPIN</h1>
              </div>
            </div>
          </div>

          {/* Navigation */}
          <nav className="flex-1 space-y-1 px-4 py-4">
            {isSuperuser && (
              <Link
                to="/platform"
                className="mb-3 flex items-center rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-medium text-blue-800 hover:bg-blue-100"
                onClick={() => setSidebarOpen(false)}
              >
                <ShieldCheck className="mr-3 h-5 w-5 flex-shrink-0 text-blue-700" aria-hidden="true" />
                Platform console
              </Link>
            )}
            {visibleNavigation.map((item) => {
              const isActive = location.pathname === item.href;
              return (
                <Link
                  key={item.name}
                  to={item.href}
                  className={cn(
                    'group flex items-center rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                    isActive
                      ? 'hospital-gradient text-white shadow-sm'
                      : 'text-gray-700 hover:bg-gray-100 hover:text-gray-900'
                  )}
                  onClick={() => setSidebarOpen(false)}
                >
                  <item.icon
                    className={cn(
                      'mr-3 h-5 w-5 flex-shrink-0',
                      isActive ? 'text-white' : 'text-gray-400 group-hover:text-gray-500'
                    )}
                  />
                  {item.name}
                </Link>
              );
            })}
          </nav>

          {/* Footer: the signed-in hospital's identity */}
          <div className="border-t border-gray-200 p-4">
            <div className="flex items-center gap-3 px-3 py-2">
              <HospitalLogo organization={organization} className="h-9 w-9 flex-shrink-0" />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-gray-700">{organization && organization.shortName}</p>
                {organization && organization.department && (
                  <p className="truncate text-xs text-gray-500">{organization.department}</p>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Right column: account bar (fixed) + full-height content area. Each
          routed page owns its own static header/scrollable-content split
          internally (see Dashboard/Interns/Units/Rotations/Settings) - this
          wrapper just needs to give them a height-constrained box to do it
          in, rather than imposing one shared header/scroll region itself. */}
      <div className="flex-1 min-h-0 md:pl-64 flex flex-col overflow-visible md:overflow-hidden">
        <div className="hidden h-10 flex-shrink-0 items-center justify-between bg-white/80 px-4 backdrop-blur md:flex">
          <p className="truncate text-xs text-gray-500">{organization && organization.name}</p>
          <AccountMenu />
        </div>

        <main className="flex-1 min-h-0 overflow-visible md:overflow-hidden py-4 md:py-8">
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 md:h-full">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
