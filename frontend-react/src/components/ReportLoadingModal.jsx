export default function ReportLoadingModal({ open, title, detail, error, onClose }) {
  if (!open) return null;

  return (
    <div
      className="modal-backdrop modal-backdrop-priority"
      role="dialog"
      aria-modal="true"
      aria-busy={!error}
      aria-label={error ? 'Report failed' : title || 'Generating report'}
    >
      <div className="bg-gray-800 border border-gray-600 rounded-2xl shadow-2xl p-10 max-w-md w-full mx-4 text-center">
        {error ? (
          <>
            <div className="text-5xl mb-4 text-red-400" aria-hidden>
              ✕
            </div>
            <h2 className="text-xl font-semibold text-red-300 mb-2">Report failed</h2>
            <p className="text-gray-300 mb-6">{error}</p>
            <button
              type="button"
              className="px-4 py-2 rounded-lg bg-gray-700 text-white hover:bg-gray-600"
              onClick={onClose}
            >
              Close
            </button>
          </>
        ) : (
          <>
            <div className="w-20 h-20 mx-auto mb-6 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
            <h2 className="text-xl font-semibold text-gray-100 mb-2">{title || 'Generating report'}</h2>
            <p className="text-gray-400 mb-4">
              {detail || 'This can take a minute. Leave this window open.'}
            </p>
            <div className="h-2 w-full rounded-full bg-gray-700 overflow-hidden">
              <div className="h-full w-1/3 bg-blue-500 rounded-full animate-pulse" />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
