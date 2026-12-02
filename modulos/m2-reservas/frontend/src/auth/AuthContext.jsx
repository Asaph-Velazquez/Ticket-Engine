/**
 * Contexto de autenticación (RF-02..RF-04). El estado vive en api/session.js; aquí solo se expone a
 * React y se reacciona a cambios (p. ej. refresh fallido ⇒ sesión expirada ⇒ volver a login).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import * as authApi from '../api/auth.js';
import { getSession, subscribe } from '../api/session.js';
import { clearUserData } from '../crypto/storage.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [session, setSessionState] = useState(getSession());
  const [expired, setExpired] = useState(false);

  useEffect(
    () =>
      subscribe((s, reason) => {
        setSessionState(s);
        if (reason === 'expired') setExpired(true);
        if (reason === 'login') setExpired(false);
      }),
    [],
  );

  const login = useCallback((email, password) => authApi.login(email, password), []);

  const logout = useCallback(async () => {
    const uid = getSession()?.user?.id;
    await authApi.logout();
    // RF-21: al cerrar sesión explícitamente se borra la copia local de la wallet y la llave del QR.
    if (uid) await clearUserData(uid).catch(() => {});
  }, []);

  const value = useMemo(() => {
    const user = session?.user || null;
    const role = user?.role || null;
    return {
      session,
      user,
      role,
      isAuthenticated: !!session?.access_token,
      expired,
      dismissExpired: () => setExpired(false),
      login,
      logout,
      register: authApi.register,
      hasRole: (...roles) => !!role && roles.includes(role),
    };
  }, [session, expired, login, logout]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth fuera de AuthProvider');
  return ctx;
}
