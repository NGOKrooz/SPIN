import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { FormError } from '../../components/auth/AuthShell';
import { platformAPI } from '../../services/api';
import { Loading } from './shared';

const LABELS = {
  open: 'Open: anyone can register a hospital',
  invite_only: 'Invite only: no public hospital registration',
  email: 'Email verification',
  manual_approval: 'Manual approval by a Platform Superuser (staging only)',
  manual: 'Link shown once to the inviting superuser (no email)',
};

// Read-only: these come from the server's environment variables and change
// only through the hosting dashboard and a redeploy.
export default function PlatformSettings() {
  const { data, isLoading, error } = useQuery({ queryKey: ['platform', 'settings'], queryFn: platformAPI.settings });
  if (isLoading) return <Loading>Loading settings…</Loading>;
  if (error) return <FormError message={error.message || 'Could not load settings'} />;

  const rows = [
    ['Environment', data.environment],
    ['App address', data.appOrigin || 'Not set'],
    ['Hospital registration', LABELS[data.registrationMode] || data.registrationMode],
    ['New account verification', LABELS[data.accountVerification] || data.accountVerification],
    ['Email provider', data.emailProviderConfigured ? 'Configured' : 'Not configured'],
    ['Superuser invitations', `${LABELS[data.superuserInvitationDelivery] || 'Emailed'}, valid ${data.superuserInvitationHours} hours`],
    ['Sessions', `Sign out after ${data.sessionIdleHours} hours idle, ${data.sessionMaxDays} days at most`],
  ];

  return (
    <div className="space-y-3">
      <p className="text-sm text-gray-600">
        These are set by the server's configuration and can only be changed by redeploying it. They are shown here for reference.
      </p>
      <dl className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
        {rows.map(([label, value]) => (
          <div key={label} className="grid gap-1 px-4 py-2 text-sm sm:grid-cols-3">
            <dt className="text-gray-500">{label}</dt>
            <dd className="text-gray-900 sm:col-span-2">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
