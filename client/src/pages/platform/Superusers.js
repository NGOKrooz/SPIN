import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { FormError, FormField, inputClass, isEmail } from '../../components/auth/AuthShell';
import { useToast } from '../../hooks/use-toast';
import { platformAPI } from '../../services/api';
import { Empty, Loading, StatusBadge, formatDateTime } from './shared';

// Shown once when email is unavailable (staging): the inviter hands it over.
function OneTimeLink({ email, link, onDismiss }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950" data-testid="one-time-link">
      <p className="font-medium">Email is not configured on this server, so no email was sent.</p>
      <p>
        Give this link to <strong>{email}</strong> yourself, over a channel you trust. It works once, expires in 48 hours,
        and is not shown again. Anyone holding it can become a Platform Superuser.
      </p>
      <input readOnly aria-label="One-time invitation link" className={`${inputClass(false)} font-mono text-xs`} value={link} onFocus={(e) => e.target.select()} />
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(link);
              setCopied(true);
            } catch (err) {
              setCopied(false);
            }
          }}
        >
          {copied ? 'Copied' : 'Copy link'}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDismiss}>I have handed it over</Button>
      </div>
    </div>
  );
}

function InviteForm({ onInvited }) {
  const { toast } = useToast();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState({});
  const [error, setError] = useState('');
  const [manual, setManual] = useState(null);

  const invite = useMutation({
    mutationFn: () => platformAPI.invite(email.trim(), password),
    onSuccess: (res) => {
      setPassword('');
      setErrors({});
      setError('');
      if (res.link) {
        setManual({ email: res.invitation.email, link: res.link });
      } else {
        toast({ title: 'Invitation sent', description: `An invitation email was sent to ${res.invitation.email}.` });
      }
      setEmail('');
      onInvited();
    },
    onError: (err) => {
      setPassword('');
      setErrors(err.fieldErrors || {});
      setError(err.message || 'Could not create the invitation');
    },
  });

  const submit = (event) => {
    event.preventDefault();
    if (invite.isPending) return;
    const found = {};
    if (!isEmail(email.trim())) found.email = 'Enter a valid email address';
    if (!password) found.currentPassword = 'Enter your own password to confirm';
    setErrors(found);
    if (Object.keys(found).length) return;
    invite.mutate();
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Invite a Platform Superuser</CardTitle>
        <CardDescription>
          They get the same full access to every hospital that you have. Only existing superusers can invite; there is no public sign-up.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {manual && <OneTimeLink email={manual.email} link={manual.link} onDismiss={() => setManual(null)} />}
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end" noValidate>
          <FormField id="invite-email" label="Their email" error={errors.email}>
            <input id="invite-email" type="email" autoComplete="off" className={inputClass(Boolean(errors.email))} value={email} onChange={(e) => setEmail(e.target.value)} />
          </FormField>
          <FormField id="invite-password" label="Your password (to confirm)" error={errors.currentPassword}>
            <input id="invite-password" type="password" autoComplete="current-password" className={inputClass(Boolean(errors.currentPassword))} value={password} onChange={(e) => setPassword(e.target.value)} />
          </FormField>
          <Button type="submit" variant="hospital" disabled={invite.isPending}>{invite.isPending ? 'Inviting…' : 'Send invitation'}</Button>
        </form>
        <FormError message={error && !Object.keys(errors).length ? error : ''} />
      </CardContent>
    </Card>
  );
}

export default function Superusers() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const superusers = useQuery({ queryKey: ['platform', 'superusers'], queryFn: platformAPI.listSuperusers });
  const invitations = useQuery({ queryKey: ['platform', 'invitations'], queryFn: platformAPI.listInvitations });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['platform'] });

  const revoke = useMutation({
    mutationFn: (inv) => platformAPI.revokeInvitation(inv.id),
    onSuccess: (_res, inv) => toast({ title: 'Invitation revoked', description: inv.email }),
    onError: (err) => toast({ title: 'Could not revoke', description: err.message, variant: 'destructive' }),
    onSettled: refresh,
  });

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h2 className="text-base font-semibold text-gray-900">Platform Superusers</h2>
        <p className="text-sm text-gray-600">
          All superusers have equal authority. None can be removed or deactivated from the console, so no superuser can lock another out.
        </p>
        {superusers.isLoading && <Loading />}
        {superusers.error && <FormError message={superusers.error.message} />}
        <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
          {((superusers.data && superusers.data.superusers) || []).map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm" data-testid="superuser-row">
              <span>
                <span className="font-medium text-gray-900">{s.fullName}</span> <span className="text-gray-600">{s.email}</span>
                {s.isSelf && <span className="ml-2 text-xs text-gray-500">(you)</span>}
              </span>
              <span className="text-xs text-gray-500">Last sign-in {formatDateTime(s.lastLoginAt)}</span>
            </li>
          ))}
        </ul>
      </section>

      <InviteForm onInvited={refresh} />

      <section className="space-y-2">
        <h2 className="text-base font-semibold text-gray-900">Invitations</h2>
        {invitations.isLoading && <Loading />}
        {invitations.error && <FormError message={invitations.error.message} />}
        {invitations.data && invitations.data.invitations.length === 0 && <Empty>No invitations yet.</Empty>}
        <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
          {((invitations.data && invitations.data.invitations) || []).map((inv) => (
            <li key={inv.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm">
              <span className="min-w-0">
                <span className="font-medium text-gray-900">{inv.email}</span> <StatusBadge status={inv.state} />
                <span className="block text-xs text-gray-500">
                  Invited by {inv.invitedBy ? inv.invitedBy.fullName : '—'} {formatDateTime(inv.createdAt)}
                  {' · '}{inv.delivery === 'manual' ? 'link handed over manually' : 'emailed'}
                  {inv.state === 'pending' ? ` · expires ${formatDateTime(inv.expiresAt)}` : ''}
                  {inv.acceptedBy ? ` · accepted by ${inv.acceptedBy.fullName}` : ''}
                </span>
              </span>
              {inv.state === 'pending' && (
                <Button type="button" size="sm" variant="outline" disabled={revoke.isPending} onClick={() => revoke.mutate(inv)}>Revoke</Button>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
