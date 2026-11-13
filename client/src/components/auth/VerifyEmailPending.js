import React, { useState } from 'react';
import AuthShell, { FormError, FormSuccess } from './AuthShell';
import { Button } from '../ui/button';
import { useAuth } from '../../contexts/AuthContext';
import { authAPI } from '../../services/api';

// Requests a fresh verification email and reports what happened.
export function ResendVerificationButton() {
  const [state, setState] = useState({ phase: 'idle', message: '' });

  const resend = async () => {
    setState({ phase: 'sending', message: '' });
    try {
      const res = await authAPI.resendVerification();
      if (res.emailDelivery === 'not_needed') {
        setState({ phase: 'done', message: 'Your email address is already verified.' });
      } else {
        setState({ phase: 'done', message: 'A new verification link is on its way. Earlier links no longer work.' });
      }
    } catch (err) {
      setState({ phase: 'error', message: err.message || 'Could not send the email. Please try again later.' });
    }
  };

  return (
    <div className="space-y-3">
      <Button type="button" variant="outline" className="w-full" onClick={resend} disabled={state.phase === 'sending'}>
        {state.phase === 'sending' ? 'Sending…' : 'Send a new verification link'}
      </Button>
      {state.phase === 'done' && <FormSuccess message={state.message} />}
      {state.phase === 'error' && <FormError message={state.message} />}
    </div>
  );
}

// Shown instead of the workspace until the signed-in user has verified their email.
export default function VerifyEmailPending() {
  const { user, organization, refresh, logout } = useAuth();
  const [checking, setChecking] = useState(false);
  const [stillPending, setStillPending] = useState(false);

  const checkAgain = async () => {
    setChecking(true);
    const payload = await refresh();
    setChecking(false);
    setStillPending(Boolean(payload && payload.user && !payload.user.emailVerified));
  };

  return (
    <AuthShell
      title="Verify your email address"
      subtitle={organization ? `To open ${organization.shortName || organization.name} on SPIN` : undefined}
    >
      <div className="space-y-4">
        <p className="text-sm text-gray-700">
          We sent a verification link to <span className="font-medium">{user.email}</span>. Open it to confirm this address;
          the link expires in 48 hours and works once.
        </p>
        <p className="text-sm text-gray-600">Can't find it? Check your spam folder, or request a new link.</p>
        <ResendVerificationButton />
        <Button type="button" variant="hospital" className="w-full" onClick={checkAgain} disabled={checking}>
          {checking ? 'Checking…' : "I've verified my email"}
        </Button>
        {stillPending && <FormError message="This address is not verified yet. Open the link from the newest email." />}
        <Button type="button" variant="ghost" className="w-full" onClick={() => logout()}>Sign out</Button>
      </div>
    </AuthShell>
  );
}
