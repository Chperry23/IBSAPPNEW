export default function EmptyState({ icon: Icon, title, message, action, className = '' }) {
  return (
    <div className={`flex flex-col items-center px-6 py-10 text-center ${className}`}>
      {Icon && (
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white/5 text-gray-400">
          <Icon className="h-6 w-6" aria-hidden />
        </div>
      )}
      {title && <p className="font-medium text-gray-200">{title}</p>}
      {message && <p className="mt-1 max-w-sm text-sm text-gray-400">{message}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
