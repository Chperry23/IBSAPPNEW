const STYLES = {
  success: 'bg-green-900/50 text-green-200 border border-green-500',
  error: 'bg-red-900/50 text-red-200 border border-red-500',
  warning: 'bg-yellow-900/50 text-yellow-200 border border-yellow-500',
  info: 'bg-blue-900/50 text-blue-200 border border-blue-500',
};

export default function FlashMessage({ message, onDismiss, className = 'mb-6' }) {
  if (!message) return null;
  return (
    <div
      role={message.type === 'error' ? 'alert' : 'status'}
      className={`${className} px-4 py-3 rounded-lg flex items-start justify-between gap-4 ${
        STYLES[message.type] || STYLES.info
      }`}
    >
      <div className="whitespace-pre-line">{message.text}</div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="opacity-70 hover:opacity-100 text-lg leading-none"
          aria-label="Dismiss message"
        >
          ×
        </button>
      )}
    </div>
  );
}
