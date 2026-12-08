import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { authAPI, platformAPI, setCsrfToken, setWorkspaceId } from '../services/api';
import { toast } from '../hooks/use-toast';

const AuthContext = createContext(null);

// Session lives in an HttpOnly cookie; this context only mirrors what
// /api/auth/me reports so the UI can render the right workspace.
export function AuthProvider({ children }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('loading'); // loading | authenticated | anonymous
  const [session, setSession] = useState(null);

  const applySession = useCallback((payload) => {
    if (payload && payload.user) {
      setCsrfToken(payload.csrfToken);
      setWorkspaceId(payload.organization ? payload.organization.id : null);
      setSession(payload);
      setStatus('authenticated');
    } else {
      setCsrfToken(null);
      setWorkspaceId(null);
      setSession(null);
      setStatus('anonymous');
    }
    return payload;
  }, []);

  const refresh = useCallback(async () => {
    try {
      return applySession(await authAPI.me());
    } catch (err) {
      return applySession(null);
    }
  }, [applySession]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Any API call answered with 401 means the session ended (expired, revoked,
  // or the account was deactivated).
  useEffect(() => {
    const onUnauthorized = () => {
      queryClient.clear();
      applySession(null);
    };
    window.addEventListener('spin:unauthorized', onUnauthorized);
    return () => window.removeEventListener('spin:unauthorized', onUnauthorized);
  }, [applySession, queryClient]);

  // The server refused a request because this page shows a hospital the
  // session no longer has open (changed in another tab) or one that has been
  // suspended. Reload the session and drop cached hospital data, so nothing
  // from one hospital is shown under another's name.
  useEffect(() => {
    let reloading = false;
    const onWorkspaceChanged = async (event) => {
      if (reloading) return;
      reloading = true;
      if (event && event.detail && event.detail.code === 'WORKSPACE_CHANGED') {
        // Replaces any earlier toast, so a stale 'Saved' cannot be mistaken for this request.
        toast({
          title: 'Workspace changed in another tab',
          description: 'Another tab opened a different hospital, so this request was not applied. This page now shows the hospital that is open.',
          variant: 'destructive',
        });
      }
      try {
        // Same order as switching hospitals: drop the old hospital's data, then
        // show the session the server reports.
        let payload;
        try {
          payload = await authAPI.me();
        } catch (err) {
          if (err.status !== 401) return; // offline: keep the page; the next request retries
          payload = null;
        }
        queryClient.clear();
        applySession(payload);
      } finally {
        reloading = false;
      }
    };
    window.addEventListener('spin:workspace-changed', onWorkspaceChanged);
    return () => window.removeEventListener('spin:workspace-changed', onWorkspaceChanged);
  }, [applySession, queryClient]);

  const login = useCallback(async (email, password) => {
    queryClient.clear();
    return applySession(await authAPI.login(email, password));
  }, [applySession, queryClient]);

  const register = useCallback(async (data) => {
    queryClient.clear();
    return applySession(await authAPI.register(data));
  }, [applySession, queryClient]);

  const logout = useCallback(async () => {
    try {
      await authAPI.logout();
    } finally {
      queryClient.clear();
      applySession(null);
    }
  }, [applySession, queryClient]);

  const switchOrganization = useCallback(async (organizationId) => {
    const payload = await authAPI.switchOrganization(organizationId);
    queryClient.clear();
    return applySession(payload);
  }, [applySession, queryClient]);

  // Platform Superusers: make any active hospital the session's workspace.
  const openHospital = useCallback(async (organizationId) => {
    const payload = await platformAPI.openHospital(organizationId);
    queryClient.clear();
    return applySession(payload);
  }, [applySession, queryClient]);

  const can = useCallback(
    (permission) => Boolean(session && session.permissions && session.permissions.includes(permission)),
    [session]
  );

  const value = useMemo(() => ({
    status,
    session,
    user: session ? session.user : null,
    // Server-decided: ok | email_unverified | pending_approval | rejected.
    access: session ? session.access : null,
    organization: session ? session.organization : null,
    role: session ? session.role : null,
    memberships: session ? session.memberships : [],
    // 'membership', or 'platform' when a Platform Superuser opened this hospital.
    accessMode: session ? session.accessMode || null : null,
    can,
    refresh,
    applySession,
    login,
    register,
    logout,
    switchOrganization,
    openHospital,
  }), [status, session, can, refresh, applySession, login, register, logout, switchOrganization, openHospital]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

// Where a freshly signed-in account starts: Platform Superusers in the platform
// console, everyone else in their hospital workspace. An explicit destination
// (e.g. an invitation link that sent them to sign in) still wins.
export function homePathFor(payload, requested) {
  if (requested && requested !== '/') return requested;
  return payload && payload.user && payload.user.isPlatformAdmin && payload.access === 'ok' ? '/platform' : '/';
}

export const ROLE_LABELS = {
  owner: 'Owner',
  admin: 'Hospital administrator',
  rotation_manager: 'Rotation manager',
  viewer: 'Viewer',
};
