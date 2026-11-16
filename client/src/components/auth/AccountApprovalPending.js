import React, { useState } from 'react';
import AuthShell, { FormError } from './AuthShell';
import { Button } from '../ui/button';
import { useAuth } from '../../contexts/AuthContext';

// Shown instead of the workspace while a registration waits for a platform
// administrator (staging manual approval), or after it was rejected.
export default function AccountApprovalPending() {
  const { user, organization, access, refresh, logout } = useAuth();
  const [checking, setChecking] = useState(false);
  const [stillPending, setStillPending] = useState(false);
  const rejected = access === 'rejected';

  const checkAgain = async () => {
    setChecking(true);
    const payload = await refresh();
    setChecking(false);
    setStillPending(Boolean(payload && payload.access === 'pending_approval'));
  };

  if (rejected) {
    return (
      <AuthShell title="Registration not approved" subtitle={`Signed in as ${user.email}`}>
        <div className="space-y-4">
          <p className="text-sm text-gray-700">
            A SPIN administrator did not approve this registration, so its workspace cannot be opened.
            If you think this is a mistake, contact the SPIN team.
          </p>
          <Button type="button" variant="ghost" className="w-full" onClick={() => logout()}>Sign out</Button>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Waiting for approval"
      subtitle={organization ? `${organization.shortName || organization.name} on SPIN` : undefined}
    >
      <div className="space-y-4">
        <p className="text-sm text-gray-700">
          Your registration as <span className="font-medium">{user.email}</span> has been received. A SPIN administrator
          reviews every new account before it can open a hospital workspace.
        </p>
        <p className="text-sm text-gray-600">No email will be sent. Sign in again later, or check now.</p>
        <Button type="button" variant="hospital" className="w-full" onClick={checkAgain} disabled={checking}>
          {checking ? 'Checking…' : 'Check approval status'}
        </Button>
        {stillPending && <FormError message="Your registration has not been reviewed yet." />}
        <Button type="button" variant="ghost" className="w-full" onClick={() => logout()}>Sign out</Button>
      </div>
    </AuthShell>
  );
}
