import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api, { errorMessage } from '../services/api';
import { markSessionExpired } from '../services/authState';
import { AuthContext, safeNextPath } from './useAuth';

const STORAGE_KEY = 'cabinet-pm-user';

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    const checkAuth = async () => {
      try {
        const savedUser = localStorage.getItem(STORAGE_KEY);
        if (savedUser) {
          // Verify the server session is still valid.
          const data = await api.checkAuth();
          if (cancelled) return;
          if (data && data.authenticated) {
            setUser(JSON.parse(savedUser));
          } else {
            localStorage.removeItem(STORAGE_KEY);
          }
        }
      } catch (error) {
        console.error('Auth check error:', error);
        // A 401 means logged out; anything else (server down) also means we
        // cannot trust the stored login.
        localStorage.removeItem(STORAGE_KEY);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    checkAuth();
    return () => {
      cancelled = true;
    };
  }, []);

  // Any API call answered with 401 (server restarted, cookie expired) sends
  // the user to the login page and brings them back afterwards.
  useEffect(() => {
    api.setUnauthorizedHandler(() => {
      const here = window.location.pathname + window.location.search;
      if (window.location.pathname === '/') return;
      markSessionExpired(true);
      localStorage.removeItem(STORAGE_KEY);
      setUser(null);
      navigate(`/?expired=1&next=${encodeURIComponent(here)}`, { replace: true });
    });
    return () => api.setUnauthorizedHandler(null);
  }, [navigate]);

  const completeLogin = useCallback(
    (username, next) => {
      const userData = { username };
      markSessionExpired(false);
      setUser(userData);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(userData));
      navigate(safeNextPath(next), { replace: true });
    },
    [navigate]
  );

  const login = useCallback(
    async (username, password, next) => {
      try {
        const result = await api.login(username, password);
        if (result && result.success) {
          completeLogin(username, next);
          return { success: true };
        }
        return { success: false, error: result?.error || 'Login failed' };
      } catch (error) {
        return { success: false, error: errorMessage(error, 'Network error') };
      }
    },
    [completeLogin]
  );

  const register = useCallback(
    async (userData, next) => {
      try {
        const result = await api.register(userData);
        if (result && result.success) {
          completeLogin(userData.username, next);
          return { success: true };
        }
        return { success: false, error: result?.error || 'Registration failed' };
      } catch (error) {
        return { success: false, error: errorMessage(error, 'Network error') };
      }
    },
    [completeLogin]
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch (error) {
      console.error('Logout error:', error);
    }
    setUser(null);
    localStorage.removeItem(STORAGE_KEY);
    navigate('/');
  }, [navigate]);

  const value = useMemo(
    () => ({ user, loading, login, register, logout }),
    [user, loading, login, register, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
