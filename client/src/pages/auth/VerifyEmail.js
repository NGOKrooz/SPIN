import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import AuthShell, { FormError, FormSuccess } from '../../components/auth/AuthShell';
import { ResendVerificationButton } from '../../components/auth/VerifyEmailPending';
import { authAPI } from '../../services/api';
import { useAuth } from '../../contexts/AuthContext';

export default function VerifyEmail() {
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const { status, user, refresh } = useAuth();
  const [state, setState] = useState({ phase: 'working', message: '', code: null });
  const started = useRef(false);

  useEffect(() => {
    // Tokens are single-use: make sure StrictMode's double effect only redeems once.
    if (started.current) return;
    started.current = true;
    if (!token) {
      setState({ phase: 'error', message: 'This page needs the link from your verification email.', code: 'TOKEN_INVALID' });
      return;
    }
    authAPI.verifyEmail(token)
      .then(() => {
        setState({ phase: 'done', message: 'Your email address has been verified.', code: null });
        refresh();
      })
      .catch((err) => setState({ phase: 'error', message: err.message || 'Verification failed.', code: err.code || null }));
  }, [token, refresh]);

  const signedIn = status === 'authenticated' && user;
  // A used link for an account that is verified anyway is not a problem.
  const alreadyVerified = state.phase === 'error' && state.code === 'TOKEN_USED' && signedIn && user.emailVerified;
  const canResend = state.phase === 'error' && signedIn && !user.emailVerified;

  return (
    <AuthShell
      title="Email verification"
      footer={<Link to={signedIn ? '/welcome' : '/login'} className="font-medium text-blue-700 hover:underline">Continue to SPIN</Link>}
    >
      <div className="space-y-4">
        {state.phase === 'working' && <p className="text-sm text-gray-600">Verifying…</p>}
        {state.phase === 'done' && <FormSuccess message={state.message} />}
        {alreadyVerified && <FormSuccess message="Your email address is already verified." />}
        {state.phase === 'error' && !alreadyVerified && <FormError message={state.message} />}
        {state.phase === 'error' && !signedIn && (
          <p className="text-sm text-gray-600">Sign in to request a new verification link.</p>
        )}
        {canResend && <ResendVerificationButton />}
      </div>
    </AuthShell>
  );
}
