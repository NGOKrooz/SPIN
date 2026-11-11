import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import AuthShell, { FormError, FormSuccess } from '../../components/auth/AuthShell';
import { authAPI } from '../../services/api';
import { useAuth } from '../../contexts/AuthContext';

export default function VerifyEmail() {
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const { status, refresh } = useAuth();
  const [state, setState] = useState({ phase: 'working', message: '' });
  const started = useRef(false);

  useEffect(() => {
    // Tokens are single-use: make sure StrictMode's double effect only redeems once.
    if (started.current) return;
    started.current = true;
    if (!token) {
      setState({ phase: 'error', message: 'This page needs the link from your verification email.' });
      return;
    }
    authAPI.verifyEmail(token)
      .then(() => {
        setState({ phase: 'done', message: 'Your email address has been verified.' });
        refresh();
      })
      .catch((err) => setState({ phase: 'error', message: err.message || 'Verification failed.' }));
  }, [token, refresh]);

  return (
    <AuthShell
      title="Email verification"
      footer={<Link to={status === 'authenticated' ? '/' : '/login'} className="font-medium text-blue-700 hover:underline">Continue to SPIN</Link>}
    >
      {state.phase === 'working' && <p className="text-sm text-gray-600">Verifying…</p>}
      {state.phase === 'done' && <FormSuccess message={state.message} />}
      {state.phase === 'error' && <FormError message={state.message} />}
    </AuthShell>
  );
}
