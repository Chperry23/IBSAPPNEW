const TONES = {
  blue: 'bg-blue-600/15 text-blue-300',
  green: 'bg-emerald-600/15 text-emerald-300',
  amber: 'bg-amber-500/15 text-amber-300',
  red: 'bg-red-600/15 text-red-300',
  gray: 'bg-white/5 text-gray-300',
};

/** Compact number tile. Pass `to`/`onClick` through `as` for a clickable tile. */
export default function StatCard({ icon: Icon, label, value, hint, tone = 'blue', as: Tag = 'div', className = '', ...rest }) {
  const clickable = Tag !== 'div';
  return (
    <Tag
      className={`stat-tile ${clickable ? 'transition-colors hover:border-blue-500/40 hover:bg-[var(--surface-elevated)]' : ''} ${className}`}
      {...rest}
    >
      {Icon && (
        <div className={`stat-tile-icon ${TONES[tone] || TONES.blue}`}>
          <Icon className="h-5 w-5" aria-hidden />
        </div>
      )}
      <div className="min-w-0">
        <div className="text-2xl font-bold leading-none tabular-nums text-white">{value}</div>
        <div className="mt-1 truncate text-sm text-gray-400">{label}</div>
        {hint && <div className="mt-0.5 truncate text-xs text-gray-500">{hint}</div>}
      </div>
    </Tag>
  );
}
