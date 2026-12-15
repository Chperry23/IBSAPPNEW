/** Card with a title row and optional action; `flush` drops body padding for lists and tables. */
export default function SectionCard({ title, subtitle, icon: Icon, action, flush = false, className = '', bodyClassName = '', children }) {
  return (
    <section className={`section-card ${className}`}>
      {(title || action) && (
        <div className="section-card-header">
          <div className="flex min-w-0 items-center gap-2.5">
            {Icon && <Icon className="h-[18px] w-[18px] shrink-0 text-blue-300" aria-hidden />}
            <div className="min-w-0">
              {title && <h2 className="section-card-title truncate">{title}</h2>}
              {subtitle && <p className="text-xs text-gray-400">{subtitle}</p>}
            </div>
          </div>
          {action && <div className="flex flex-wrap items-center gap-2">{action}</div>}
        </div>
      )}
      <div className={`${flush ? '' : 'section-card-body'} ${bodyClassName}`}>{children}</div>
    </section>
  );
}
