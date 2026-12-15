import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import { SettingsProvider } from './contexts/SettingsContext';
import ProtectedRoute from './components/ProtectedRoute';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Sessions from './pages/Sessions';
import { AppHeartbeat } from './components/AppLifetime';
import { ConfirmHost } from './components/ConfirmDialog';

// Pages load on first visit so the tablet does not parse charts, the
// diagnostics editor, and the sync tools just to show the login screen.
const Profile = lazy(() => import('./pages/Profile'));
const SessionDetailFull = lazy(() => import('./pages/SessionDetailFull'));
const IISession = lazy(() => import('./pages/IISession'));
const IIDocumentDetail = lazy(() => import('./pages/IIDocumentDetail'));
const Customers = lazy(() => import('./pages/Customers'));
const CustomerDetail = lazy(() => import('./pages/CustomerDetail'));
const CabinetInspectionFull = lazy(() => import('./pages/CabinetInspectionFull'));
const Nodes = lazy(() => import('./pages/Nodes'));
const SystemRegistry = lazy(() => import('./pages/SystemRegistry'));
const Sync = lazy(() => import('./pages/Sync'));
const CSVTracking = lazy(() => import('./pages/CSVTracking'));
const DellDispatches = lazy(() => import('./pages/DellDispatches'));
const Analytics = lazy(() => import('./pages/Analytics'));

function PageLoading() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[var(--app-bg)]">
      <div className="spinner h-12 w-12" />
    </div>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AppHeartbeat />
      <ConfirmHost />
      <SettingsProvider>
        <AuthProvider>
          <Suspense fallback={<PageLoading />}>
          <Routes>
          {/* Public Routes */}
          <Route path="/" element={<Login />} />
          
          {/* Protected Routes */}
          <Route
            path="/dashboard"
            element={
              <ProtectedRoute>
                <Dashboard />
              </ProtectedRoute>
            }
          />
          <Route
            path="/sessions"
            element={
              <ProtectedRoute>
                <Sessions />
              </ProtectedRoute>
            }
          />
          <Route
            path="/session/:id"
            element={
              <ProtectedRoute>
                <SessionDetailFull />
              </ProtectedRoute>
            }
          />
          <Route
            path="/ii-session/:id"
            element={
              <ProtectedRoute>
                <IISession />
              </ProtectedRoute>
            }
          />
          <Route
            path="/ii-document/:id"
            element={
              <ProtectedRoute>
                <IIDocumentDetail />
              </ProtectedRoute>
            }
          />
          <Route
            path="/customers"
            element={
              <ProtectedRoute>
                <Customers />
              </ProtectedRoute>
            }
          />
          <Route
            path="/customer/:id"
            element={
              <ProtectedRoute>
                <CustomerDetail />
              </ProtectedRoute>
            }
          />
          <Route
            path="/cabinet/:id"
            element={
              <ProtectedRoute>
                <CabinetInspectionFull />
              </ProtectedRoute>
            }
          />
          <Route
            path="/nodes/:customerId"
            element={
              <ProtectedRoute>
                <Nodes />
              </ProtectedRoute>
            }
          />
          <Route
            path="/system-registry/:customerId"
            element={
              <ProtectedRoute>
                <SystemRegistry />
              </ProtectedRoute>
            }
          />
          <Route
            path="/sync"
            element={
              <ProtectedRoute>
                <Sync />
              </ProtectedRoute>
            }
          />
          <Route
            path="/csv-tracking"
            element={
              <ProtectedRoute>
                <CSVTracking />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dispatches"
            element={
              <ProtectedRoute>
                <DellDispatches />
              </ProtectedRoute>
            }
          />
          <Route
            path="/analytics"
            element={
              <ProtectedRoute>
                <Analytics />
              </ProtectedRoute>
            }
          />
          <Route
            path="/profile"
            element={
              <ProtectedRoute>
                <Profile />
              </ProtectedRoute>
            }
          />

          {/* Catch all - redirect to login */}
          <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </Suspense>
        </AuthProvider>
      </SettingsProvider>
    </BrowserRouter>
  );
}

export default App;
