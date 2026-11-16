import React from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from './components/ui/toaster';
import Layout from './components/Layout';
import { RequireAuth, PublicOnly, RequirePermission, RequirePlatformAdmin } from './components/auth/RouteGuards';
import PlatformAdmin from './pages/PlatformAdmin';
import Dashboard from './pages/Dashboard';
import Interns from './pages/Interns';
import Units from './pages/Units';
import Rotations from './pages/Rotations';
import Spun from './pages/Spun';
import Settings from './pages/Settings';
import History from './pages/History';
import Welcome from './pages/Welcome';
import Staff from './pages/Staff';
import OrganizationSettings from './pages/OrganizationSettings';
import Login from './pages/auth/Login';
import Register from './pages/auth/Register';
import ForgotPassword from './pages/auth/ForgotPassword';
import ResetPassword from './pages/auth/ResetPassword';
import VerifyEmail from './pages/auth/VerifyEmail';
import AcceptInvite from './pages/auth/AcceptInvite';

function App() {
  return (
    <div className="min-h-screen bg-gray-50">
      <Routes>
        <Route element={<PublicOnly />}>
          <Route path="login" element={<Login />} />
          <Route path="register" element={<Register />} />
          <Route path="forgot-password" element={<ForgotPassword />} />
        </Route>
        {/* Reachable whether or not someone is signed in. */}
        <Route path="reset-password" element={<ResetPassword />} />
        <Route path="verify-email" element={<VerifyEmail />} />
        <Route path="accept-invite" element={<AcceptInvite />} />

        {/* Platform console: no hospital workspace required. */}
        <Route path="platform" element={<RequirePlatformAdmin><PlatformAdmin /></RequirePlatformAdmin>} />

        <Route element={<RequireAuth />}>
          <Route path="/" element={<Layout />}>
            <Route index element={<Dashboard />} />
            <Route path="welcome" element={<Welcome />} />
            <Route path="interns" element={<Interns />} />
            <Route path="units" element={<Units />} />
            <Route path="rotations" element={<Rotations />} />
            <Route path="spun" element={<Spun />} />
            {/* Manual assignment route removed */}
            <Route path="settings" element={<Settings />} />
            <Route path="history" element={<History />} />
            <Route path="organization" element={<OrganizationSettings />} />
            <Route
              path="staff"
              element={<RequirePermission permission="members:read"><Staff /></RequirePermission>}
            />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <Toaster />
    </div>
  );
}

export default App;
