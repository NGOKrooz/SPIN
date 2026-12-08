import React, { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../../components/ui/button';
import AuthShell, { FormError, FormField, inputClass } from '../../components/auth/AuthShell';
import { useAuth, homePathFor } from '../../contexts/AuthContext';
import { usePublicConfig, isInviteOnly } from '../../hooks/usePublicConfig';

export default function Login() {
  const { login } = useAuth();
  const { data: config } = usePublicConfig();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const requested = location.state && location.state.from;

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;
    setError('');
    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }
    setSubmitting(true);
    try {
      const payload = await login(email.trim(), password);
      navigate(homePathFor(payload, requested), { replace: true });
    } catch (err) {
      setError(err.message || 'Sign-in failed. Please try again.');
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      title="Sign in to SPIN"
      subtitle="Use your individual staff account."
      footer={isInviteOnly(config) ? (
        <span>New staff join through an invitation from their hospital administrator.</span>
      ) : (
        <span>
          Registering a new hospital?{' '}
          <Link to="/register" className="font-medium text-blue-700 hover:underline">Create a workspace</Link>
        </span>
      )}
    >
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <FormError message={error} />
        <FormField id="email" label="Email">
          <input id="email" type="email" autoComplete="email" className={inputClass(false)} value={email} onChange={(e) => setEmail(e.target.value)} />
        </FormField>
        <FormField id="password" label="Password">
          <input id="password" type="password" autoComplete="current-password" className={inputClass(false)} value={password} onChange={(e) => setPassword(e.target.value)} />
        </FormField>
        <div className="flex justify-end">
          <Link to="/forgot-password" className="text-sm text-blue-700 hover:underline">Forgot password?</Link>
        </div>
        <Button type="submit" variant="hospital" className="w-full" disabled={submitting}>
          {submitting ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
    </AuthShell>
  );
}
