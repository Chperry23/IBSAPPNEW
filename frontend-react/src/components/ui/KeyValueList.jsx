/** Label / value pairs. Items with an empty value are skipped. */
export default function KeyValueList({ items, columns = 2, className = '' }) {
  const shown = (items || []).filter((item) => item && item.value != null && item.value !== '');
  if (!shown.length) return null;
  const cols = { 1: 'sm:grid-cols-1', 2: 'sm:grid-cols-2', 3: 'sm:grid-cols-3', 4: 'sm:grid-cols-2 lg:grid-cols-4' };
  return (
    <dl className={`grid grid-cols-1 gap-x-6 gap-y-3 ${cols[columns] || cols[2]} ${className}`}>
      {shown.map((item) => (
        <div key={item.label} className="min-w-0">
          <dt className="eyebrow">{item.label}</dt>
          <dd className="mt-0.5 truncate text-sm text-gray-100" title={typeof item.value === 'string' ? item.value : undefined}>
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
