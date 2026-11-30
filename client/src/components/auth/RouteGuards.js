import React, { useEffect } from 'react';
import { Link, Navigate, Outlet, useLocation } from 'react-router-dom';
import AuthShell from './AuthShell';
import VerifyEmailPending from './VerifyEmailPending';
import AccountApprovalPending from './AccountApprovalPending';
import { Button } from '../ui/button';
import { useAuth } from '../../contexts/AuthContext';
import { organizationAPI } from '../../services/api';
import { takePendingLogo } from '../../lib/pendingLogo';

function FullPageSpinner() {
  return (
    <div className="flex min-h-screen items-center justify-center app-bg" role="status" aria-label="Loading">
      <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-blue-600" />
    </div>
  );
}

// The server's decision (session.access); older payloads only had emailVerified.
const accessOf = (access, user) => access || (user && user.emailVerified ? 'ok' : 'email_unverified');

// Shown instead of the workspace when the account may not open it yet.
function AccessGate({ access }) {
  if (access === 'pending_approval' || access === 'rejected') return <AccountApprovalPending />;
  return <VerifyEmailPending />;
}

// Uploads a logo chosen at registration once the owner's workspace is open.
function usePendingLogoUpload() {
  const { user, access, organization, can, refresh } = useAuth();
  const ready = Boolean(user && accessOf(access, user) === 'ok' && organization && can('organization:manage'));
  const email = user ? user.email : null;

  useEffect(() => {
    if (!ready) return;
    const file = takePendingLogo(email);
    if (!file) return;
    organizationAPI.uploadLogo(file).then(() => refresh()).catch(() => {});
  }, [ready, email, refresh]);
}

// Requires a signed-in user whose account may open workspaces (verified email,
// or approved registration on staging) and an active hospital workspace.
export function RequireAuth() {
  const { status, organization, user, access, memberships, switchOrganization, logout } = useAuth();
  const location = useLocation();
  usePendingLogoUpload();

  if (status === 'loading') return <FullPageSpinner />;
  if (status !== 'authenticated') {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }

  // The API refuses workspace data until then; say why here.
  const state = accessOf(access, user);
  if (state !== 'ok') return <AccessGate access={state} />;

  if (!organization) {
    // A platform administrator with no hospital of their own works from the console.
    if (user.isPlatformAdmin && memberships.length === 0) return <Navigate to="/platform" replace />;
    return (
      <AuthShell title="No active workspace" subtitle={`Signed in as ${user.email}`}>
        {memberships.length > 0 ? (
          <div className="space-y-2">
            <p className="text-sm text-gray-600">Choose a workspace:</p>
            {memberships.map((m) => (
              <Button key={m.organizationId} variant="outline" className="w-full justify-start" onClick={() => switchOrganization(m.organizationId)}>
                {m.name}
              </Button>
            ))}
          </div>
        ) : (
          <p className="text-sm text-gray-600">
            Your account is not an active member of any hospital workspace. Ask your hospital administrator for an invitation.
          </p>
        )}
        {user.isPlatformAdmin && (
          <Button asChild variant="outline" className="mt-4 w-full"><Link to="/platform">Open the platform console</Link></Button>
        )}
        <Button variant="ghost" className="mt-4 w-full" onClick={() => logout()}>Sign out</Button>
      </AuthShell>
    );
  }

  return <Outlet />;
}

// Pages that only make sense when signed out (login, register).
export function PublicOnly() {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <FullPageSpinner />;
  if (status === 'authenticated') {
    return <Navigate to={(location.state && location.state.from) || '/'} replace />;
  }
  return <Outlet />;
}

// The platform console: signed-in platform administrators whose own account may
// open workspaces. No hospital workspace is needed. The API enforces this too.
export function RequirePlatformAdmin({ children }) {
  const { status, user, access } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <FullPageSpinner />;
  if (status !== 'authenticated') {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }
  const state = accessOf(access, user);
  if (state !== 'ok') return <AccessGate access={state} />;
  if (!user.isPlatformAdmin) return <Navigate to="/" replace />;
  return children;
}

// Hides a page from roles that lack the permission (the API enforces it regardless).
export function RequirePermission({ permission, children }) {
  const { can } = useAuth();
  if (!can(permission)) return <Navigate to="/" replace />;
  return children;
}
