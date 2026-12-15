/**
 * Page title block: optional eyebrow, title, subtitle, badges, and actions.
 * `children` renders below the title row (chips, pickers, meta).
 */
export default function PageHeader({ eyebrow, title, subtitle, badges, actions, children, className = '' }) {
  return (
    <header className={`mb-6 animate-fadeIn ${className}`}>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1">
          {eyebrow && <div className="eyebrow mb-1.5">{eyebrow}</div>}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="break-words text-2xl font-bold tracking-tight text-white sm:text-3xl">{title}</h1>
            {badges}
          </div>
          {subtitle && <div className="mt-1.5 text-sm text-gray-400 sm:text-base">{subtitle}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2 lg:shrink-0 lg:justify-end">{actions}</div>}
      </div>
      {children && <div className="mt-4">{children}</div>}
    </header>
  );
}
