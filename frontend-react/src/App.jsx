import { createBrowserRouter, Navigate, Outlet, RouterProvider } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import ProtectedRoute from './components/ProtectedRoute';
import ErrorBoundary, { RouteErrorPage } from './components/ErrorBoundary';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Sessions from './pages/Sessions';
import SessionDetailFull from './pages/SessionDetailFull';
import Customers from './pages/Customers';
import CustomerDetail from './pages/CustomerDetail';
import CabinetInspectionFull from './pages/CabinetInspectionFull';
import Nodes from './pages/Nodes';
import Sync from './pages/Sync';
import CSVTracking from './pages/CSVTracking';

function RootLayout() {
  return (
    <AuthProvider>
      <Outlet />
    </AuthProvider>
  );
}

const protect = (element) => <ProtectedRoute>{element}</ProtectedRoute>;

// A data router is required for useBlocker (unsaved-changes guard).
const router = createBrowserRouter([
  {
    element: <RootLayout />,
    errorElement: <RouteErrorPage />,
    children: [
      { path: '/', element: <Login /> },
      { path: '/dashboard', element: protect(<Dashboard />) },
      { path: '/sessions', element: protect(<Sessions />) },
      { path: '/session/:id', element: protect(<SessionDetailFull />) },
      { path: '/customers', element: protect(<Customers />) },
      { path: '/customer/:id', element: protect(<CustomerDetail />) },
      { path: '/cabinet/:id', element: protect(<CabinetInspectionFull />) },
      { path: '/nodes/:customerId', element: protect(<Nodes />) },
      { path: '/sync', element: protect(<Sync />) },
      { path: '/csv-tracking', element: protect(<CSVTracking />) },
      // Unknown paths go to the dashboard (or login if logged out)
      { path: '*', element: <Navigate to="/dashboard" replace /> },
    ],
  },
]);

function App() {
  return (
    <ErrorBoundary>
      <RouterProvider router={router} />
    </ErrorBoundary>
  );
}

export default App;
