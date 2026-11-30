import React, { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Building2, CheckCircle2, Image as ImageIcon, MailCheck, UserPlus } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { useAuth } from '../contexts/AuthContext';
import { authAPI } from '../services/api';

// Post-registration onboarding: the workspace exists; guide the owner through setup.
export default function Welcome() {
  const { organization, user, session, can } = useAuth();
  // Only email-verification mode sends verification links. Under staging manual
  // approval nothing is emailed, so nothing may claim a link was sent.
  const showVerifyEmail = Boolean(user && !user.emailVerified && session && session.verificationMode === 'email');
  const location = useLocation();
  const logoFailed = Boolean(location.state && location.state.logoFailed);
  const [resendState, setResendState] = useState('');

  const resend = async () => {
    setResendState('sending');
    try {
      const res = await authAPI.resendVerification();
      setResendState(res.emailDelivery === 'sent' ? 'sent' : 'unavailable');
    } catch (err) {
      setResendState('error');
    }
  };

  const steps = [
    {
      icon: Building2,
      title: 'Add your clinical units',
      body: 'Units are where interns rotate. Add each unit with its duration before adding interns.',
      to: '/units',
      cta: 'Set up units',
      show: can('units:write'),
    },
    {
      icon: UserPlus,
      title: 'Invite your staff',
      body: 'Give each colleague their own account and the role they need: administrator, rotation manager or viewer.',
      to: '/staff',
      cta: 'Invite staff',
      show: can('members:manage'),
    },
    {
      icon: ImageIcon,
      title: 'Check your hospital details and branding',
      body: 'Your hospital name and logo appear throughout the workspace.',
      to: '/organization',
      cta: 'Review details',
      show: can('organization:manage'),
    },
  ].filter((s) => s.show);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 overflow-y-auto px-4 pb-10 sm:px-6 md:h-full">
      <div className="rounded-2xl border border-gray-200 bg-white/70 p-6 shadow-sm backdrop-blur">
        <div className="flex items-start gap-3">
          <CheckCircle2 className="mt-0.5 h-6 w-6 flex-shrink-0 text-green-600" />
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Welcome to SPIN, {user && user.fullName.split(' ')[0]}</h1>
            <p className="mt-1 text-gray-600">
              The <strong>{organization && organization.name}</strong> workspace is ready. Only people you invite can see its data.
            </p>
          </div>
        </div>
      </div>

      {logoFailed && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          Your logo could not be uploaded. You can add it later from <Link to="/organization" className="underline">Hospital details</Link>.
        </div>
      )}

      {showVerifyEmail && (
        <Card className="border-0 bg-white/70 shadow-sm backdrop-blur">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base"><MailCheck className="h-5 w-5" /> Verify your email</CardTitle>
            <CardDescription>We sent a verification link to {user.email}. It expires in 48 hours.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-3">
            <Button variant="outline" onClick={resend} disabled={resendState === 'sending'}>
              {resendState === 'sending' ? 'Sending…' : 'Resend link'}
            </Button>
            {resendState === 'sent' && <span className="text-sm text-green-700">A new link was sent.</span>}
            {resendState === 'unavailable' && <span className="text-sm text-amber-700">Email delivery is not configured on this server yet.</span>}
            {resendState === 'error' && <span className="text-sm text-red-700">Could not send the link. Try again later.</span>}
          </CardContent>
        </Card>
      )}

      <div className="space-y-3">
        <h2 className="text-lg font-semibold text-gray-900">Next steps</h2>
        {steps.map((step, index) => (
          <Card key={step.title} className="border-0 bg-white/70 shadow-sm backdrop-blur">
            <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-blue-100 text-sm font-semibold text-blue-700">{index + 1}</span>
                <div>
                  <p className="flex items-center gap-2 font-medium text-gray-900"><step.icon className="h-4 w-4 text-gray-500" />{step.title}</p>
                  <p className="text-sm text-gray-600">{step.body}</p>
                </div>
              </div>
              <Button asChild variant="hospital" className="sm:flex-shrink-0"><Link to={step.to}>{step.cta}</Link></Button>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="text-center">
        <Link to="/" className="text-sm font-medium text-blue-700 hover:underline">Go to the dashboard</Link>
      </div>
    </div>
  );
}
