import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import useSyncState from '../hooks/useSyncState';
import SoundToggle from './SoundToggle';

const NAV_ITEMS = [
  { to: '/dashboard', label: '📊 Dashboard', match: ['/dashboard'] },
  { to: '/customers', label: '👥 Customers', match: ['/customers', '/customer/', '/nodes/'] },
  { to: '/sessions', label: '📋 PM Sessions', match: ['/sessions', '/session/', '/cabinet/'] },
  { to: '/sync', label: '🔄 Sync', match: ['/sync'] },
  { to: '/csv-tracking', label: '📊 CSV History', match: ['/csv-tracking'] },
];

export default function Layout({ children }) {
  const { user, logout } = useAuth();
  const { pathname } = useLocation();
  const syncState = useSyncState();
  const [menuOpen, setMenuOpen] = useState(false);

  const isActive = (item) => item.match.some((m) => pathname === m || pathname.startsWith(m));

  const linkClass = (item, mobile = false) =>
    `${mobile ? 'block' : 'inline-flex items-center'} px-4 py-2 text-sm font-medium rounded-lg transition-all ${
      isActive(item)
        ? 'bg-blue-600 text-white shadow-lg shadow-blue-500/30'
        : 'text-gray-300 hover:text-white hover:bg-gray-700'
    }`;

  return (
    <div className="min-h-screen bg-gray-900">
      {/* Sound Toggle */}
      <SoundToggle />

      {/* Navigation Bar - Dark Mode */}
      <nav className="bg-gray-800 shadow-lg border-b border-gray-700">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between h-16">
            <div className="flex">
              <Link to="/dashboard" className="flex items-center px-2 text-xl font-bold gradient-text">
                ⚡ ECI Cabinet PM
              </Link>
              <div className="hidden md:ml-6 md:flex md:items-center md:space-x-1">
                {NAV_ITEMS.map((item) => (
                  <Link key={item.to} to={item.to} className={linkClass(item)}>
                    {item.label}
                  </Link>
                ))}
              </div>
            </div>
            <div className="flex items-center space-x-3">
              {syncState.running && (
                <Link to="/sync" className="badge badge-yellow text-xs animate-pulse" title="Sync in progress">
                  🔄 Syncing…
                </Link>
              )}
              {user && (
                <>
                  <span className="hidden sm:inline text-sm text-gray-400">👤 {user.username}</span>
                  <button onClick={logout} className="hidden md:inline-flex btn btn-secondary text-sm">
                    Logout
                  </button>
                </>
              )}
              <button
                type="button"
                className="md:hidden text-gray-200 text-2xl px-2"
                aria-label="Toggle navigation menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((open) => !open)}
              >
                {menuOpen ? '✕' : '☰'}
              </button>
            </div>
          </div>
        </div>
        {menuOpen && (
          <div className="md:hidden border-t border-gray-700 px-4 py-3 space-y-1" data-testid="mobile-nav">
            {NAV_ITEMS.map((item) => (
              <Link key={item.to} to={item.to} className={linkClass(item, true)} onClick={() => setMenuOpen(false)}>
                {item.label}
              </Link>
            ))}
            {user && (
              <button onClick={logout} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-gray-700 rounded-lg">
                Logout ({user.username})
              </button>
            )}
          </div>
        )}
      </nav>

      {/* Main Content */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">{children}</main>
    </div>
  );
}
