import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, LogOut, UserCircle } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import { FormError, FormField, FormSuccess, inputClass, passwordProblem } from '../auth/AuthShell';
import { useAuth, ROLE_LABELS } from '../../contexts/AuthContext';
import { authAPI } from '../../services/api';

const EMPTY = { currentPassword: '', password: '', passwordConfirm: '' };

export default function AccountSection() {
  const { user, role, organization, session, logout } = useAuth();
  // Staging manual approval does not verify emails, so the chip would be noise there.
  const emailMode = !session || session.verificationMode !== 'manual_approval';
  const navigate = useNavigate();
  const [values, setValues] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [saving, setSaving] = useState(false);

  const set = (field) => (e) => setValues((prev) => ({ ...prev, [field]: e.target.value }));

  const changePassword = async (event) => {
    event.preventDefault();
    if (saving) return;
    setError('');
    setSuccess('');
    const found = {};
    if (!values.currentPassword) found.currentPassword = 'Enter your current password';
    const pw = passwordProblem(values.password);
    if (pw) found.password = pw;
    else if (values.password !== values.passwordConfirm) found.passwordConfirm = 'Passwords do not match';
    setErrors(found);
    if (Object.keys(found).length) return;

    setSaving(true);
    try {
      await authAPI.changePassword(values);
      setValues(EMPTY);
      setSuccess('Password changed. Your other sessions were signed out.');
    } catch (err) {
      setErrors(err.fieldErrors || {});
      setError(err.message || 'Could not change your password.');
    } finally {
      setSaving(false);
    }
  };

  if (!user) return null;

  return (
    <Card className="border-0 shadow-sm bg-white/70 backdrop-blur">
      <CardHeader>
        <CardTitle className="flex items-center space-x-2">
          <UserCircle className="h-5 w-5" />
          <span>Account</span>
        </CardTitle>
        <CardDescription>Your individual SPIN account</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="text-gray-500">Name</dt><dd className="font-medium text-gray-900">{user.fullName}</dd></div>
          <div>
            <dt className="text-gray-500">Email</dt>
            <dd className="font-medium text-gray-900">
              {user.email}
              {emailMode && !user.emailVerified && <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800">unverified</span>}
            </dd>
          </div>
          <div><dt className="text-gray-500">Hospital</dt><dd className="font-medium text-gray-900">{organization && organization.name}</dd></div>
          <div><dt className="text-gray-500">Role</dt><dd className="font-medium text-gray-900">{ROLE_LABELS[role] || role}</dd></div>
        </dl>

        <form onSubmit={changePassword} className="space-y-3 rounded-lg bg-gray-50 p-4" noValidate>
          <p className="flex items-center gap-2 font-medium text-gray-900"><KeyRound className="h-4 w-4" /> Change password</p>
          <FormError message={error} />
          <FormSuccess message={success} />
          <div className="grid gap-3 sm:grid-cols-3">
            <FormField id="currentPassword" label="Current password" error={errors.currentPassword}>
              <input id="currentPassword" type="password" autoComplete="current-password" className={inputClass(Boolean(errors.currentPassword))} value={values.currentPassword} onChange={set('currentPassword')} />
            </FormField>
            <FormField id="newPassword" label="New password" error={errors.password}>
              <input id="newPassword" type="password" autoComplete="new-password" className={inputClass(Boolean(errors.password))} value={values.password} onChange={set('password')} />
            </FormField>
            <FormField id="newPasswordConfirm" label="Confirm new password" error={errors.passwordConfirm}>
              <input id="newPasswordConfirm" type="password" autoComplete="new-password" className={inputClass(Boolean(errors.passwordConfirm))} value={values.passwordConfirm} onChange={set('passwordConfirm')} />
            </FormField>
          </div>
          <Button type="submit" variant="outline" disabled={saving}>{saving ? 'Saving…' : 'Update password'}</Button>
        </form>

        <Button
          variant="destructive"
          onClick={async () => {
            await logout();
            navigate('/login', { replace: true });
          }}
        >
          <LogOut className="h-4 w-4 mr-2" /> Sign Out
        </Button>
      </CardContent>
    </Card>
  );
}
