import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/ui/button';
import AuthShell, { FormError, FormField, FormSuccess, inputClass, isEmail } from '../../components/auth/AuthShell';
import { authAPI } from '../../services/api';
import { emailUnavailable, usePublicConfig } from '../../hooks/usePublicConfig';

export default function ForgotPassword() {
  const { data: config } = usePublicConfig();
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;
    setError('');
    if (!isEmail(email)) {
      setError('Enter a valid email address.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await authAPI.forgotPassword(email.trim());
      setDone(res.message || 'If an account exists for that email, a reset link has been sent.');
    } catch (err) {
      setError(err.message || 'Something went wrong. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  // Say so plainly rather than claim a link was sent.
  if (emailUnavailable(config)) {
    return (
      <AuthShell
        title="Reset your password"
        footer={<Link to="/login" className="font-medium text-blue-700 hover:underline">Back to sign in</Link>}
      >
        <p className="text-sm text-gray-700" data-testid="reset-unavailable">
          Password reset by email is not available on this deployment because it cannot send email.
          Contact the SPIN team for help with your account.
        </p>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Reset your password"
      subtitle="Enter the email you use for SPIN and we'll send a reset link."
      footer={<Link to="/login" className="font-medium text-blue-700 hover:underline">Back to sign in</Link>}
    >
      {done ? (
        <div className="space-y-4">
          <FormSuccess message={done} />
          <p className="text-sm text-gray-600">The link expires in 1 hour and can be used once. Check your spam folder if it doesn't arrive.</p>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <FormError message={error} />
          <FormField id="email" label="Email">
            <input id="email" type="email" autoComplete="email" className={inputClass(false)} value={email} onChange={(e) => setEmail(e.target.value)} />
          </FormField>
          <Button type="submit" variant="hospital" className="w-full" disabled={submitting}>
            {submitting ? 'Sending…' : 'Send reset link'}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
