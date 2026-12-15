import { useEffect, useMemo, useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import api from '../services/api';

function formatDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? String(value).slice(0, 10) : d.toLocaleDateString();
}

function unit(type) {
  return type === 'perf_index' ? '' : '%';
}

/**
 * Free time / performance index per controller across PMs. A controller that
 * keeps losing headroom shows up here before it becomes a problem.
 */
export default function ControllerTrends({ customerId }) {
  const [controllers, setControllers] = useState([]);
  const [selectedKey, setSelectedKey] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.getControllerHistory(customerId)
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data?.controllers) ? data.controllers : [];
        setControllers(list);
        const worst = [...list].sort((a, b) => (a.change ?? 0) - (b.change ?? 0))[0];
        setSelectedKey(worst ? `${worst.name}|${worst.type}` : '');
        setError('');
      })
      .catch((e) => !cancelled && setError(e?.message || 'Could not load controller history'))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [customerId]);

  const selected = controllers.find((c) => `${c.name}|${c.type}` === selectedKey) || null;
  const chartData = useMemo(
    () => (selected ? selected.points.map((p) => ({ label: formatDate(p.date), session: p.session_name, value: p.value })) : []),
    [selected]
  );
  const domain = useMemo(() => {
    if (!selected) return [0, 100];
    if (selected.type === 'perf_index') return [0, 5];
    const values = selected.points.map((p) => p.value);
    const lo = Math.max(0, Math.min(...values, selected.minimum) - 5);
    const hi = Math.min(100, Math.max(...values) + 5);
    return [Math.floor(lo), Math.ceil(hi)];
  }, [selected]);

  if (loading) return <p className="p-6 text-sm text-gray-400">Loading controller history…</p>;
  if (error) return <p className="p-6 text-sm text-red-300">{error}</p>;
  if (!controllers.length) {
    return <p className="p-6 text-sm text-gray-400">No controller free time or performance index has been recorded for this customer yet.</p>;
  }

  return (
    <div className="space-y-4 p-4">
      <label className="block text-sm text-gray-300">
        Controller
        <select className="form-select mt-1 min-w-[18rem]" value={selectedKey} onChange={(e) => setSelectedKey(e.target.value)}>
          {controllers.map((c) => (
            <option key={`${c.name}|${c.type}`} value={`${c.name}|${c.type}`}>
              {c.name} · {c.type === 'perf_index' ? 'perf index' : 'free time'}
              {c.change != null ? ` (${c.change > 0 ? '+' : ''}${c.change}${unit(c.type)} over ${c.points.length} PMs)` : ''}
            </option>
          ))}
        </select>
      </label>

      {selected && (
        <div className="h-72 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={chartData} margin={{ top: 8, right: 16, left: 8, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
              <XAxis dataKey="label" stroke="#9ca3af" fontSize={12} />
              <YAxis stroke="#9ca3af" fontSize={12} width={56} domain={domain} tickFormatter={(v) => `${v}${unit(selected.type)}`} />
              <Tooltip
                contentStyle={{ background: '#1f2937', border: '1px solid #374151' }}
                labelFormatter={(label, payload) => payload?.[0]?.payload?.session || label}
                formatter={(v) => [`${v}${unit(selected.type)}`, selected.type === 'perf_index' ? 'Perf index' : 'Free time']}
              />
              <ReferenceLine y={selected.minimum} stroke="#f87171" strokeDasharray="4 4" label={{ value: 'Recommended minimum', fill: '#fca5a5', fontSize: 11, position: 'insideTopLeft' }} />
              <Line type="monotone" dataKey="value" stroke="#60a5fa" strokeWidth={2} dot={{ r: 4 }} connectNulls />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="table-dark text-sm">
          <thead>
            <tr>
              <th>Controller</th>
              <th>Measure</th>
              <th>Latest</th>
              <th>Change since first PM</th>
              <th>PMs</th>
            </tr>
          </thead>
          <tbody>
            {controllers.map((c) => (
              <tr key={`${c.name}|${c.type}`} className="cursor-pointer" onClick={() => setSelectedKey(`${c.name}|${c.type}`)}>
                <td className="font-medium text-gray-100">{c.name}</td>
                <td>{c.type === 'perf_index' ? 'Perf index' : 'Free time'}</td>
                <td className={c.below_minimum ? 'font-semibold text-red-300' : ''}>
                  {c.latest}{unit(c.type)}{c.below_minimum ? ' (below minimum)' : ''}
                </td>
                <td className={c.change != null && c.change < 0 ? 'text-amber-300' : ''}>
                  {c.change == null ? '—' : `${c.change > 0 ? '+' : ''}${c.change}${unit(c.type)}`}
                </td>
                <td>{c.points.length}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
