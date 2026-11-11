import React, { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '../../components/ui/button';
import AuthShell, { FormError, FormField, FormSuccess, inputClass, passwordProblem } from '../../components/auth/AuthShell';
import { authAPI } from '../../services/api';

export default function ResetPassword() {
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [errors, setErrors] = useState({});
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;
    setError('');
    const found = {};
    const pw = passwordProblem(password);
    if (pw) found.password = pw;
    else if (password !== passwordConfirm) found.passwordConfirm = 'Passwords do not match';
    setErrors(found);
    if (Object.keys(found).length) return;

    setSubmitting(true);
    try {
      await authAPI.resetPassword({ token, password, passwordConfirm });
      setDone(true);
    } catch (err) {
      setErrors(err.fieldErrors || {});
      setError(err.message || 'Could not reset your password.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!token) {
    return (
      <AuthShell title="Reset link missing" footer={<Link to="/forgot-password" className="font-medium text-blue-700 hover:underline">Request a new link</Link>}>
        <FormError message="This page needs the link from your reset email." />
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Choose a new password"
      footer={<Link to="/login" className="font-medium text-blue-700 hover:underline">Back to sign in</Link>}
    >
      {done ? (
        <div className="space-y-4">
          <FormSuccess message="Your password has been changed. All other sessions were signed out." />
          <Button asChild variant="hospital" className="w-full"><Link to="/login">Sign in</Link></Button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <FormError message={error} />
          {error && /expired|invalid/i.test(error) && (
            <p className="text-sm"><Link to="/forgot-password" className="text-blue-700 hover:underline">Request a new reset link</Link></p>
          )}
          <FormField id="password" label="New password" error={errors.password} hint="At least 10 characters, with letters and numbers.">
            <input id="password" type="password" autoComplete="new-password" className={inputClass(Boolean(errors.password))} value={password} onChange={(e) => setPassword(e.target.value)} />
          </FormField>
          <FormField id="passwordConfirm" label="Confirm new password" error={errors.passwordConfirm}>
            <input id="passwordConfirm" type="password" autoComplete="new-password" className={inputClass(Boolean(errors.passwordConfirm))} value={passwordConfirm} onChange={(e) => setPasswordConfirm(e.target.value)} />
          </FormField>
          <Button type="submit" variant="hospital" className="w-full" disabled={submitting}>
            {submitting ? 'Saving…' : 'Set new password'}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
