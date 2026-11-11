import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, MailPlus, UserCog, Users, X } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { FormError, FormField, inputClass, isEmail } from '../components/auth/AuthShell';
import { useAuth, ROLE_LABELS } from '../contexts/AuthContext';
import { useToast } from '../hooks/use-toast';
import { organizationAPI } from '../services/api';

const ROLE_RANK = { viewer: 1, rotation_manager: 2, admin: 3, owner: 4 };
const ROLE_HELP = {
  owner: 'Full control, including hospital details and other owners.',
  admin: 'Manages interns, units, rotations and staff below administrator.',
  rotation_manager: 'Confirms movements and manages rotations.',
  viewer: 'Read-only access.',
};

// Mirrors server rules: owners assign any role, others only roles below their own.
function assignableRoles(myRole) {
  return Object.keys(ROLE_RANK).filter((r) => myRole === 'owner' || ROLE_RANK[myRole] > ROLE_RANK[r]);
}

const formatDate = (value) => (value ? new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');

export default function Staff() {
  const { role: myRole, organization } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('viewer');
  const [inviteError, setInviteError] = useState('');
  const [lastInvite, setLastInvite] = useState(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['members'],
    queryFn: organizationAPI.getMembers,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['members'] });

  const inviteMutation = useMutation({
    mutationFn: organizationAPI.invite,
    onSuccess: (res) => {
      setLastInvite(res);
      setInviteEmail('');
      setInviteError('');
      invalidate();
      toast({
        title: 'Invitation created',
        description: res.emailDelivery === 'sent' ? `An email was sent to ${res.invitation.email}.` : 'Email is not configured. Share the link below with the person directly.',
      });
    },
    onError: (err) => setInviteError(err.message || 'Could not create the invitation'),
  });

  const updateMutation = useMutation({
    mutationFn: ({ membershipId, changes }) => organizationAPI.updateMember(membershipId, changes),
    onSuccess: () => {
      invalidate();
      toast({ title: 'Member updated' });
    },
    onError: (err) => toast({ title: 'Update failed', description: err.message, variant: 'destructive' }),
  });

  const revokeMutation = useMutation({
    mutationFn: organizationAPI.revokeInvitation,
    onSuccess: () => {
      invalidate();
      toast({ title: 'Invitation revoked' });
    },
    onError: (err) => toast({ title: 'Could not revoke', description: err.message, variant: 'destructive' }),
  });

  const roles = assignableRoles(myRole);
  const canManage = (member) => !member.isSelf && (myRole === 'owner' || ROLE_RANK[myRole] > ROLE_RANK[member.role]);

  const submitInvite = (event) => {
    event.preventDefault();
    if (inviteMutation.isPending) return;
    if (!isEmail(inviteEmail)) {
      setInviteError('Enter a valid email address');
      return;
    }
    inviteMutation.mutate({ email: inviteEmail.trim(), role: inviteRole });
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(lastInvite.inviteLink);
      toast({ title: 'Link copied' });
    } catch (err) {
      toast({ title: 'Copy failed', description: 'Select the link and copy it manually.' });
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl flex-col px-4 sm:px-6">
      <div className="flex-shrink-0 pb-6">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-900 sm:text-3xl"><Users className="h-7 w-7" /> Staff</h1>
        <p className="text-sm text-gray-600">People with access to the {organization && organization.shortName} workspace.</p>
      </div>

      <div className="flex-1 min-h-0 space-y-6 overflow-y-auto pb-10">
        <Card className="border-0 bg-white/70 shadow-sm backdrop-blur">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><MailPlus className="h-5 w-5" /> Invite a staff member</CardTitle>
            <CardDescription>Invitations are single-use and expire after 7 days.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={submitInvite} className="grid gap-3 sm:grid-cols-[1fr_220px_auto] sm:items-end" noValidate>
              <FormField id="inviteEmail" label="Email">
                <input id="inviteEmail" type="email" className={inputClass(Boolean(inviteError))} value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} />
              </FormField>
              <FormField id="inviteRole" label="Role">
                <select id="inviteRole" className={inputClass(false)} value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
                  {roles.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                </select>
              </FormField>
              <Button type="submit" variant="hospital" disabled={inviteMutation.isPending}>
                {inviteMutation.isPending ? 'Inviting…' : 'Send invitation'}
              </Button>
            </form>
            <p className="text-xs text-gray-500">{ROLE_HELP[inviteRole]}</p>
            <FormError message={inviteError} />
            {lastInvite && lastInvite.inviteLink && (
              <div className="space-y-2 rounded-md border border-blue-200 bg-blue-50 p-3 text-sm">
                <p className="text-blue-900">
                  Invitation link for <strong>{lastInvite.invitation.email}</strong>. Share it only with that person; it is shown once.
                </p>
                <div className="flex gap-2">
                  <input readOnly className={`${inputClass(false)} font-mono text-xs`} value={lastInvite.inviteLink} onFocus={(e) => e.target.select()} />
                  <Button type="button" variant="outline" onClick={copyLink}><Copy className="h-4 w-4" /></Button>
                  <Button type="button" variant="ghost" onClick={() => setLastInvite(null)} aria-label="Dismiss"><X className="h-4 w-4" /></Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-0 bg-white/70 shadow-sm backdrop-blur">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><UserCog className="h-5 w-5" /> Members</CardTitle>
          </CardHeader>
          <CardContent>
            {isLoading && <p className="text-sm text-gray-500">Loading members…</p>}
            {error && <FormError message={error.message} />}
            {data && (
              <ul className="divide-y divide-gray-100">
                {data.members.map((member) => (
                  <li key={member.membershipId} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-gray-900">
                        {member.fullName} {member.isSelf && <span className="text-xs font-normal text-gray-500">(you)</span>}
                      </p>
                      <p className="truncate text-sm text-gray-600">{member.email}</p>
                      <p className="text-xs text-gray-500">
                        Last sign-in {formatDate(member.lastLoginAt)}
                        {member.status !== 'active' && <span className="ml-2 rounded bg-gray-200 px-1.5 py-0.5 text-gray-700">Deactivated</span>}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {canManage(member) ? (
                        <>
                          <select
                            aria-label={`Role for ${member.fullName}`}
                            className={`${inputClass(false)} h-9 w-auto`}
                            value={member.role}
                            disabled={updateMutation.isPending}
                            onChange={(e) => updateMutation.mutate({ membershipId: member.membershipId, changes: { role: e.target.value } })}
                          >
                            {Array.from(new Set([member.role, ...roles])).map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                          </select>
                          <Button
                            variant={member.status === 'active' ? 'outline' : 'hospital'}
                            size="sm"
                            disabled={updateMutation.isPending}
                            onClick={() => {
                              const next = member.status === 'active' ? 'deactivated' : 'active';
                              if (next === 'deactivated' && !window.confirm(`Deactivate ${member.fullName}? They will be signed out immediately.`)) return;
                              updateMutation.mutate({ membershipId: member.membershipId, changes: { status: next } });
                            }}
                          >
                            {member.status === 'active' ? 'Deactivate' : 'Reactivate'}
                          </Button>
                        </>
                      ) : (
                        <span className="rounded bg-gray-100 px-2 py-1 text-sm text-gray-700">{ROLE_LABELS[member.role]}</span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {data && data.invitations.length > 0 && (
          <Card className="border-0 bg-white/70 shadow-sm backdrop-blur">
            <CardHeader>
              <CardTitle>Pending invitations</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="divide-y divide-gray-100">
                {data.invitations.map((inv) => (
                  <li key={inv.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <p className="font-medium text-gray-900">{inv.email}</p>
                      <p className="text-xs text-gray-500">{ROLE_LABELS[inv.role]} · expires {formatDate(inv.expiresAt)}</p>
                    </div>
                    <Button variant="ghost" size="sm" disabled={revokeMutation.isPending} onClick={() => revokeMutation.mutate(inv.id)}>Revoke</Button>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
