import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { authAPI, setCsrfToken } from '../services/api';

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
      setSession(payload);
      setStatus('authenticated');
    } else {
      setCsrfToken(null);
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
    can,
    refresh,
    applySession,
    login,
    register,
    logout,
    switchOrganization,
  }), [status, session, can, refresh, applySession, login, register, logout, switchOrganization]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

export const ROLE_LABELS = {
  owner: 'Owner',
  admin: 'Hospital administrator',
  rotation_manager: 'Rotation manager',
  viewer: 'Viewer',
};
