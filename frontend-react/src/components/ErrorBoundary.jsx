import { Component } from 'react';
import { isRouteErrorResponse, useRouteError } from 'react-router-dom';

function ErrorScreen({ title, detail }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-900 px-4">
      <div className="max-w-lg w-full bg-gray-800 border border-red-500 rounded-lg p-8 text-center">
        <div className="text-5xl mb-4">⚠️</div>
        <h1 className="text-2xl font-bold text-gray-100 mb-2">{title}</h1>
        <p className="text-gray-400 mb-4">
          Something went wrong while showing this page. Data that was already saved is safe.
        </p>
        {detail && (
          <pre className="text-left text-xs text-red-300 bg-gray-900/60 p-3 rounded mb-4 whitespace-pre-wrap break-words">
            {detail}
          </pre>
        )}
        <div className="flex gap-3 justify-center">
          <button type="button" className="btn btn-secondary" onClick={() => window.location.reload()}>
            Reload page
          </button>
          <a className="btn btn-primary" href="/dashboard">
            Go to Dashboard
          </a>
        </div>
      </div>
    </div>
  );
}

/** Router errorElement: catches render errors inside any route. */
export function RouteErrorPage() {
  const error = useRouteError();
  console.error('Route error:', error);
  if (isRouteErrorResponse(error)) {
    return <ErrorScreen title={`${error.status} ${error.statusText}`} detail={error.data?.message || null} />;
  }
  return <ErrorScreen title="Unexpected error" detail={error?.message || String(error)} />;
}

/** Last-resort boundary around the whole app (outside the router). */
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Uncaught UI error:', error, info?.componentStack);
  }

  render() {
    if (this.state.error) {
      return <ErrorScreen title="Unexpected error" detail={this.state.error?.message || String(this.state.error)} />;
    }
    return this.props.children;
  }
}
