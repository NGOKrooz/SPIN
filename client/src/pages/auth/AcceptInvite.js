import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '../../components/ui/button';
import AuthShell, { FormError, FormField, inputClass, passwordProblem } from '../../components/auth/AuthShell';
import { invitationAPI, resolveApiAssetUrl } from '../../services/api';
import { useAuth, ROLE_LABELS } from '../../contexts/AuthContext';

export default function AcceptInvite() {
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const navigate = useNavigate();
  const { status, user, applySession, logout } = useAuth();
  const [invite, setInvite] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [values, setValues] = useState({ fullName: '', password: '', passwordConfirm: '' });
  const [errors, setErrors] = useState({});
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!token) {
      setLoadError('This page needs the link from your invitation email.');
      return;
    }
    if (status === 'loading') return;
    invitationAPI.lookup(token)
      .then(setInvite)
      .catch((err) => setLoadError(err.message || 'This invitation is not valid.'));
  }, [token, status]);

  const accept = async (body) => {
    setSubmitting(true);
    setError('');
    try {
      const payload = await invitationAPI.accept({ token, ...body });
      applySession(payload);
      navigate('/', { replace: true });
    } catch (err) {
      setErrors(err.fieldErrors || {});
      setError(err.message || 'Could not accept the invitation.');
      setSubmitting(false);
    }
  };

  const handleCreate = (event) => {
    event.preventDefault();
    if (submitting) return;
    const found = {};
    if (values.fullName.trim().length < 2) found.fullName = 'Enter your full name';
    const pw = passwordProblem(values.password);
    if (pw) found.password = pw;
    else if (values.password !== values.passwordConfirm) found.passwordConfirm = 'Passwords do not match';
    setErrors(found);
    if (Object.keys(found).length) return;
    accept(values);
  };

  if (loadError) {
    return (
      <AuthShell title="Invitation unavailable" footer={<Link to="/login" className="font-medium text-blue-700 hover:underline">Go to sign in</Link>}>
        <FormError message={loadError} />
        <p className="mt-3 text-sm text-gray-600">Ask your hospital administrator to send a new invitation.</p>
      </AuthShell>
    );
  }

  if (!invite) {
    return <AuthShell title="Loading invitation…"><p className="text-sm text-gray-600">Please wait.</p></AuthShell>;
  }

  const logo = resolveApiAssetUrl(invite.organization.logoUrl);
  const heading = (
    <div className="mb-5 flex items-center gap-3 rounded-lg bg-gray-50 p-3">
      {logo && <img src={logo} alt="" className="h-10 w-10 rounded object-contain" />}
      <div>
        <p className="font-semibold text-gray-900">{invite.organization.name}</p>
        <p className="text-sm text-gray-600">Role: {ROLE_LABELS[invite.role] || invite.role} · {invite.email}</p>
      </div>
    </div>
  );

  // Existing account: must be signed in as the invited email.
  if (invite.accountExists) {
    const signedInAsInvitee = status === 'authenticated' && user && user.email === invite.email;
    return (
      <AuthShell title="Join workspace">
        {heading}
        <FormError message={error} />
        {signedInAsInvitee ? (
          <Button variant="hospital" className="mt-2 w-full" disabled={submitting} onClick={() => accept({})}>
            {submitting ? 'Joining…' : `Join ${invite.organization.shortName}`}
          </Button>
        ) : (
          <div className="space-y-3 text-sm text-gray-700">
            <p>An account already exists for <strong>{invite.email}</strong>. Sign in as that account, then open this invitation link again.</p>
            {status === 'authenticated' && (
              <p>You are currently signed in as {user.email}.{' '}
                <button type="button" className="text-blue-700 hover:underline" onClick={() => logout()}>Sign out</button>
              </p>
            )}
            <Button asChild variant="hospital" className="w-full">
              <Link to="/login" state={{ from: `/accept-invite?token=${encodeURIComponent(token)}` }}>Sign in</Link>
            </Button>
          </div>
        )}
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Create your account" subtitle="You've been invited to join a hospital workspace on SPIN.">
      {heading}
      <form onSubmit={handleCreate} className="space-y-4" noValidate>
        <FormError message={error} />
        <FormField id="email" label="Email">
          <input id="email" type="email" className={`${inputClass(false)} bg-gray-50`} value={invite.email} readOnly />
        </FormField>
        <FormField id="fullName" label="Full name" error={errors.fullName} required>
          <input id="fullName" autoComplete="name" className={inputClass(Boolean(errors.fullName))} value={values.fullName} onChange={(e) => setValues({ ...values, fullName: e.target.value })} />
        </FormField>
        <FormField id="password" label="Password" error={errors.password} required hint="At least 10 characters, with letters and numbers.">
          <input id="password" type="password" autoComplete="new-password" className={inputClass(Boolean(errors.password))} value={values.password} onChange={(e) => setValues({ ...values, password: e.target.value })} />
        </FormField>
        <FormField id="passwordConfirm" label="Confirm password" error={errors.passwordConfirm} required>
          <input id="passwordConfirm" type="password" autoComplete="new-password" className={inputClass(Boolean(errors.passwordConfirm))} value={values.passwordConfirm} onChange={(e) => setValues({ ...values, passwordConfirm: e.target.value })} />
        </FormField>
        <Button type="submit" variant="hospital" className="w-full" disabled={submitting}>
          {submitting ? 'Creating account…' : 'Create account and join'}
        </Button>
      </form>
    </AuthShell>
  );
}
