import React from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import AuthShell from './AuthShell';
import { Button } from '../ui/button';
import { useAuth } from '../../contexts/AuthContext';

function FullPageSpinner() {
  return (
    <div className="flex min-h-screen items-center justify-center app-bg" role="status" aria-label="Loading">
      <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-blue-600" />
    </div>
  );
}

// Requires a signed-in user with an active hospital workspace.
export function RequireAuth() {
  const { status, organization, user, memberships, switchOrganization, logout } = useAuth();
  const location = useLocation();

  if (status === 'loading') return <FullPageSpinner />;
  if (status !== 'authenticated') {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }

  if (!organization) {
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

// Hides a page from roles that lack the permission (the API enforces it regardless).
export function RequirePermission({ permission, children }) {
  const { can } = useAuth();
  if (!can(permission)) return <Navigate to="/" replace />;
  return children;
}
