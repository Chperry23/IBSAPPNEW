import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { isSessionExpired } from '../services/authState';

export default function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-900">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600"></div>
      </div>
    );
  }

  if (!user) {
    const next = location.pathname + location.search;
    const expired = isSessionExpired() ? 'expired=1&' : '';
    return <Navigate to={`/?${expired}next=${encodeURIComponent(next)}`} replace />;
  }

  return children;
}
