'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, getToken, setToken } from './api';
import type { User } from './types';

interface AuthCtx {
  user: User | null;
  ready: boolean;
  login: (email: string, password: string) => Promise<void>;
  signup: (name: string, email: string, password: string) => Promise<void>;
  logout: () => void;
  /** Opens the sign-in sheet; resolves when the fan signs in or closes it. */
  requireAuth: () => boolean;
  sheetOpen: boolean;
  setSheetOpen: (v: boolean) => void;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  useEffect(() => {
    if (!getToken()) {
      // the token lives in localStorage, which only exists on the client
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setReady(true);
      return;
    }
    api<{ user: User }>('/auth/me', { auth: true })
      .then((r) => setUser(r.user))
      .catch(() => setToken(null))
      .finally(() => setReady(true));
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const r = await api<{ token: string; user: User }>('/auth/login', { method: 'POST', body: { email, password } });
    setToken(r.token);
    setUser(r.user);
    setSheetOpen(false);
  }, []);

  const signup = useCallback(async (name: string, email: string, password: string) => {
    const r = await api<{ token: string; user: User }>('/auth/signup', { method: 'POST', body: { name, email, password } });
    setToken(r.token);
    setUser(r.user);
    setSheetOpen(false);
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
  }, []);

  const requireAuth = useCallback(() => {
    if (user) return true;
    setSheetOpen(true);
    return false;
  }, [user]);

  return (
    <Ctx.Provider value={{ user, ready, login, signup, logout, requireAuth, sheetOpen, setSheetOpen }}>{children}</Ctx.Provider>
  );
}

export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAuth must be used inside AuthProvider');
  return c;
}
