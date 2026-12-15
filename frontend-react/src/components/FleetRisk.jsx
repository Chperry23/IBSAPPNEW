import { Link } from 'react-router-dom';
import { Cpu, Monitor, Zap } from 'lucide-react';

function fmtDate(value) {
  if (!value) return '—';
  const d = new Date(String(value).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? String(value).slice(0, 10) : d.toLocaleDateString();
}

function Panel({ Icon, title, count, shown, empty, children }) {
  return (
    <div className="card flex flex-col">
      <div className="card-header flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold text-gray-100">
          <Icon className="h-4 w-4 text-amber-300" aria-hidden />
          {title}
        </h3>
        <span className={`badge ${count ? 'badge-yellow' : 'badge-green'}`}>{count}</span>
      </div>
      <div className="max-h-80 overflow-y-auto">
        {count === 0 ? <p className="px-4 py-6 text-sm text-gray-400">{empty}</p> : children}
      </div>
      {count > shown && <p className="px-4 py-2 text-xs text-gray-400">Showing the {shown} most urgent.</p>}
    </div>
  );
}

/**
 * Risk across all customers, from each customer's most recent completed PM.
 */
export default function FleetRisk({ fleet }) {
  if (!fleet) return null;
  const stateLabel = { dead: 'PSU dead', out: 'Out of range', near: 'Near limit' };
  const stateClass = { dead: 'badge-red', out: 'badge-red', near: 'badge-yellow' };
  return (
    <section className="mb-8">
      <div className="mb-3">
        <h2 className="text-lg font-semibold text-gray-100">Fleet risk</h2>
        <p className="text-xs text-gray-400">
          From the most recent completed PM at each of {fleet.customersReviewed} customers. Use it to plan parts and follow-up visits.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel Icon={Zap} title="Power supplies" count={fleet.psuCount} shown={fleet.psus.length} empty="No power supplies near or past their limits.">
          <ul className="divide-y divide-[var(--border-subtle)]">
            {fleet.psus.map((p) => (
              <li key={`${p.session_id}-${p.cabinet}-${p.psu}`} className="flex items-start justify-between gap-2 px-4 py-2 text-sm">
                <div className="min-w-0">
                  <Link to={`/customer/${p.customer_id}?tab=power`} className="block truncate text-gray-100 hover:text-blue-300">{p.customer}</Link>
                  <div className="truncate text-xs text-gray-400">{p.cabinet} · PSU {p.psu} · {p.voltage_type} · {fmtDate(p.pm_date)}</div>
                </div>
                <div className="shrink-0 text-right">
                  <span className={`badge ${stateClass[p.state]}`}>{stateLabel[p.state]}</span>
                  {p.dc_reading !== null && p.dc_reading !== '' && <div className="mt-0.5 text-xs text-gray-300">{p.dc_reading} V</div>}
                </div>
              </li>
            ))}
          </ul>
        </Panel>
        <Panel Icon={Cpu} title="Controllers below minimum" count={fleet.controllerCount} shown={fleet.controllers.length} empty="Every controller met the recommended free time / performance index.">
          <ul className="divide-y divide-[var(--border-subtle)]">
            {fleet.controllers.map((c) => (
              <li key={`${c.session_id}-${c.name}`} className="flex items-start justify-between gap-2 px-4 py-2 text-sm">
                <div className="min-w-0">
                  <div className="truncate font-medium text-gray-100">{c.name}</div>
                  <Link to={`/customer/${c.customer_id}?tab=controllers`} className="block truncate text-xs text-gray-400 hover:text-blue-300">{c.customer} · {fmtDate(c.pm_date)}</Link>
                </div>
                <span className="badge badge-red shrink-0">
                  {c.type === 'perf_index' ? `Perf ${c.value}/5` : `${c.value}% free`}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
        <Panel Icon={Monitor} title="Dell warranty ending" count={fleet.warranties.length} shown={fleet.warranties.length} empty="No workstation warranties end in the next 120 days.">
          <ul className="divide-y divide-[var(--border-subtle)]">
            {fleet.warranties.map((w) => (
              <li key={`${w.customer_id}-${w.name}`} className="flex items-start justify-between gap-2 px-4 py-2 text-sm">
                <div className="min-w-0">
                  <div className="truncate font-medium text-gray-100">{w.name}</div>
                  <Link to={`/customer/${w.customer_id}?tab=parts`} className="block truncate text-xs text-gray-400 hover:text-blue-300">{w.customer}{w.service_tag && !/not available/i.test(w.service_tag) ? ` · ${w.service_tag}` : ''}</Link>
                </div>
                <span className={`badge shrink-0 ${w.expired ? 'badge-red' : 'badge-yellow'}`}>
                  {w.expired ? 'Expired' : 'Ends'} {fmtDate(w.warranty_ends)}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </section>
  );
}
