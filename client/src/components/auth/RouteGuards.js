import React, { useEffect } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import AuthShell from './AuthShell';
import VerifyEmailPending from './VerifyEmailPending';
import AccountApprovalPending from './AccountApprovalPending';
import { Button } from '../ui/button';
import { useAuth, homePathFor } from '../../contexts/AuthContext';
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
  const { status, session, organization, user, access, memberships, switchOrganization, logout } = useAuth();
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
    // A Platform Superuser with no workspace open works from the console.
    if (user.isPlatformAdmin) return <Navigate to="/platform" replace />;
    const suspended = session && session.suspendedOrganization;
    const open = memberships.filter((m) => m.status !== 'suspended');
    return (
      <AuthShell
        title={suspended ? 'Workspace suspended' : 'No active workspace'}
        subtitle={`Signed in as ${user.email}`}
      >
        {suspended && (
          <div className="mb-4 space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" data-testid="suspension-notice" role="alert">
            <p>
              The SPIN workspace for <strong>{suspended.name}</strong> has been suspended by the SPIN platform team, so it
              cannot be opened at the moment. Its records are kept and become available again if the workspace is reactivated.
            </p>
            {suspended.reason && <p><span className="font-medium">Reason given:</span> {suspended.reason}</p>}
            <p>Please contact your hospital administrator or SPIN support.</p>
          </div>
        )}
        {open.length > 0 ? (
          <div className="space-y-2">
            <p className="text-sm text-gray-600">{suspended ? 'You can open another workspace:' : 'Choose a workspace:'}</p>
            {open.map((m) => (
              <Button key={m.organizationId} variant="outline" className="w-full justify-start" onClick={() => switchOrganization(m.organizationId)}>
                {m.name}
              </Button>
            ))}
          </div>
        ) : suspended ? null : (
          <p className="text-sm text-gray-600">
            Your account is not an active member of any hospital workspace. Ask your hospital administrator for an invitation.
          </p>
        )}
        <Button variant="ghost" className="mt-4 w-full" onClick={() => logout()}>Sign out</Button>
      </AuthShell>
    );
  }

  return <Outlet />;
}

// Pages that only make sense when signed out (login, register).
export function PublicOnly() {
  const { status, session } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <FullPageSpinner />;
  if (status === 'authenticated') {
    return <Navigate to={homePathFor(session, location.state && location.state.from)} replace />;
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
