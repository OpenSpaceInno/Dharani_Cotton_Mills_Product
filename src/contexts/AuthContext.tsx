import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { User, Role, LoginCredentials, hasPermission as checkPermission, canAccessRoute as checkRouteAccess } from '@/types/auth';
import { api } from '@/lib/api';
import { toast } from 'sonner';
import {
  getAuthToken,
  getStoredUser,
  getStoredRole,
  saveAuthSession,
  clearAuthSession,
} from '@/lib/authStorage';

interface AuthContextType {
  user: User | null;
  role: Role | null;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  login: (credentials: LoginCredentials) => Promise<{ success: boolean; error?: string }>;
  logout: () => Promise<void>;
  switchUser: (username: string, password?: string) => Promise<{ success: boolean; error?: string }>;
  reloadSession: () => Promise<void>;
  hasPermission: (permission: string) => boolean;
  canAccessRoute: (path: string) => boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(() => getStoredUser<User>());
  const [role, setRole] = useState<Role | null>(() => getStoredRole<Role>());
  const [token, setToken] = useState<string | null>(() => getAuthToken());
  const [isLoading, setIsLoading] = useState(true);

  // Validate session on mount
  useEffect(() => {
    async function initAuth() {
      const savedToken = getAuthToken();
      if (!savedToken) {
        clearAuthSession();
        setUser(null);
        setRole(null);
        setToken(null);
        setIsLoading(false);
        return;
      }

      try {
        const meRes = await api.getMe();
        if (meRes?.user && meRes?.role) {
          setUser(meRes.user);
          setRole(meRes.role);
          saveAuthSession(savedToken, meRes.user, meRes.role);
        } else {
          clearAuthSession();
          setToken(null);
          setUser(null);
          setRole(null);
        }
      } catch (err) {
        console.warn('Token validation failed, resetting session:', err);
        clearAuthSession();
        setToken(null);
        setUser(null);
        setRole(null);
      } finally {
        setIsLoading(false);
      }
    }

    initAuth();
  }, []);

  const login = useCallback(async (credentials: LoginCredentials) => {
    try {
      setIsLoading(true);
      const res = await api.login(credentials);
      if (res.success && res.token && res.user) {
        setToken(res.token);
        setUser(res.user);
        setRole(res.role);
        saveAuthSession(res.token, res.user, res.role);
        toast.success(`Welcome back, ${res.user.name}`);
        return { success: true };
      }
      return { success: false, error: res.message || 'Invalid username or password' };
    } catch (err: any) {
      const msg = err.message || 'Login failed';
      toast.error(msg);
      return { success: false, error: msg };
    } finally {
      setIsLoading(false);
    }
  }, []);

  const logout = useCallback(async () => {
    // Immediately abort any active camera stream loops & clear client session before network logout
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('rmc_stop_all_streams'));
    }
    const activeToken = getAuthToken();
    clearAuthSession();
    setToken(null);
    setUser(null);
    setRole(null);

    try {
      await Promise.race([
        fetch(`${api.getBaseUrl()}/auth/logout`, {
          method: 'POST',
          keepalive: true,
          headers: {
            'Content-Type': 'application/json',
            ...(activeToken ? { Authorization: `Bearer ${activeToken}` } : {}),
          },
        }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 800)),
      ]);
    } catch {}
    toast.info('Logged out from plant terminal');
  }, []);

  const reloadSession = useCallback(async () => {
    try {
      const meRes = await api.getMe();
      const activeToken = getAuthToken();
      if (meRes.user && meRes.role && activeToken) {
        const safeParse = (v: any): string[] => {
          if (Array.isArray(v)) return v;
          if (typeof v === 'string') {
            try {
              const p = JSON.parse(v);
              if (Array.isArray(p)) return p;
            } catch { }
          }
          return [];
        };
        const updatedRole = {
          ...meRes.role,
          modules: safeParse(meRes.role.modules),
          permissions: safeParse(meRes.role.permissions),
        };
        setUser(meRes.user);
        setRole(updatedRole);
        saveAuthSession(activeToken, meRes.user, updatedRole);
      }
    } catch (err) {
      console.warn('Failed to refresh session:', err);
    }
  }, []);

  // Listen to cross-component auth/role refresh & expiration events
  useEffect(() => {
    const handleAuthRefresh = () => {
      reloadSession();
    };
    const handleAuthExpired = () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('rmc_stop_all_streams'));
      }
      clearAuthSession();
      setToken(null);
      setUser(null);
      setRole(null);
    };
    window.addEventListener('rmc_auth_refresh', handleAuthRefresh);
    window.addEventListener('rmc_auth_expired', handleAuthExpired);
    return () => {
      window.removeEventListener('rmc_auth_refresh', handleAuthRefresh);
      window.removeEventListener('rmc_auth_expired', handleAuthExpired);
    };
  }, [reloadSession]);

  const switchUser = useCallback(async (username: string, password?: string) => {
    if (!password) {
      return { success: false, error: 'Password is required to switch accounts.' };
    }
    const result = await login({ username, password });
    if (result.success) {
      toast.success(`Switched account to ${username}`);
    }
    return result;
  }, [login]);

  const hasPerm = useCallback((permission: string) => {
    return checkPermission(role, permission);
  }, [role]);

  const canAccess = useCallback((path: string) => {
    return checkRouteAccess(role, path);
  }, [role]);

  return (
    <AuthContext.Provider
      value={{
        user,
        role,
        token,
        isAuthenticated: Boolean(user && token),
        isLoading,
        login,
        logout,
        switchUser,
        reloadSession,
        hasPermission: hasPerm,
        canAccessRoute: canAccess,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextType {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
