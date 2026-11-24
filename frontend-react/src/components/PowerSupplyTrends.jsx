import { useEffect, useMemo, useState } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import api from '../services/api';

function formatReading(value, digits) {
  if (value == null || value === '') return '—';
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : '—';
}

function formatDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  return d.toLocaleDateString();
}

const COLORS = ['#34d399', '#60a5fa', '#fbbf24', '#f87171', '#a78bfa', '#22d3ee'];

const MEASURES = [
  { key: 'dc_reading', label: 'DC voltage', unit: 'V', digits: 2 },
  { key: 'line_neutral', label: 'Line to neutral', unit: 'V', digits: 2 },
  { key: 'line_ground', label: 'Line to ground', unit: 'V', digits: 2 },
  { key: 'neutral_ground', label: 'Neutral to ground', unit: 'mV', digits: 0 },
];

/** Zoom the axis to the readings so a few tenths of a volt fill the chart. */
function tightDomain(values) {
  const nums = values.filter((n) => Number.isFinite(n));
  if (!nums.length) return [0, 1];
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min;
  const scale = Math.max(Math.abs(min), Math.abs(max), 1);
  const window = Math.max(span, scale * 0.02);
  const pad = Math.max(window * 0.2, span === 0 ? window / 2 : span * 0.35);
  return [min - pad, max + pad];
}

/**
 * Power-supply readings for one customer, one cabinet identity per series.
 * Cabinets are already grouped by the server using shared controller names.
 */
export default function PowerSupplyTrends({ customerId }) {
  const [cabinets, setCabinets] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [measureKey, setMeasureKey] = useState('dc_reading');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.getPowerSupplyHistory(customerId)
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data?.cabinets) ? data.cabinets : [];
        setCabinets(list);
        setSelectedId(list[0]?.id || '');
        setError('');
      })
      .catch((e) => {
        if (!cancelled) setError(e?.message || 'Could not load power supply history');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [customerId]);

  const selected = cabinets.find((c) => c.id === selectedId) || null;
  const measure = MEASURES.find((item) => item.key === measureKey) || MEASURES[0];

  const chartData = useMemo(() => {
    if (!selected) return [];
    return selected.visits.map((visit) => {
      const point = {
        label: formatDate(visit.date),
        session: visit.session_name,
      };
      visit.supplies.forEach((ps) => {
        const value = ps[measure.key];
        if (value != null) point[`PSU ${ps.index}`] = value;
      });
      return point;
    });
  }, [selected, measure.key]);

  const seriesKeys = useMemo(() => {
    const keys = new Set();
    chartData.forEach((point) => {
      Object.keys(point).forEach((key) => {
        if (key.startsWith('PSU ')) keys.add(key);
      });
    });
    return [...keys];
  }, [chartData]);

  const yDomain = useMemo(() => {
    const values = [];
    chartData.forEach((point) => {
      seriesKeys.forEach((key) => {
        if (Number.isFinite(point[key])) values.push(point[key]);
      });
    });
    return tightDomain(values);
  }, [chartData, seriesKeys]);

  if (loading) return <p className="p-6 text-sm text-gray-400">Loading power supply history…</p>;
  if (error) return <p className="p-6 text-sm text-red-300">{error}</p>;
  if (!cabinets.length) {
    return (
      <p className="p-6 text-sm text-gray-400">
        No power supply readings on this customer’s PM sessions yet.
      </p>
    );
  }

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
        <div className="flex flex-wrap gap-3">
          <label className="block text-sm text-gray-300">
            Cabinet
            <select
              className="form-select mt-1 min-w-[16rem]"
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
            >
              {cabinets.map((cab) => (
                <option key={cab.id} value={cab.id}>
                  {cab.name}
                  {cab.controllers?.length ? ` · ${cab.controllers.join(', ')}` : ''}
                  {' '}({cab.visits.length} PM{cab.visits.length === 1 ? '' : 's'})
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm text-gray-300">
            Reading
            <select
              className="form-select mt-1"
              value={measureKey}
              onChange={(e) => setMeasureKey(e.target.value)}
            >
              {MEASURES.map((item) => (
                <option key={item.key} value={item.key}>{item.label} ({item.unit})</option>
              ))}
            </select>
          </label>
        </div>
        {selected?.other_names?.length > 0 && (
          <p className="text-xs text-gray-500">
            Same cabinet as {selected.other_names.join(', ')} on earlier PMs
            {selected.matched_by === 'controllers' && selected.controllers?.length
              ? `, matched by ${selected.controllers.join(', ')}.`
              : '.'}
          </p>
        )}
      </div>

      {seriesKeys.length > 0 ? (
        <div className="h-72 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={chartData} margin={{ top: 8, right: 16, left: 8, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
              <XAxis dataKey="label" stroke="#9ca3af" fontSize={12} />
              <YAxis
                stroke="#9ca3af"
                fontSize={12}
                width={72}
                domain={yDomain}
                allowDataOverflow
                tickCount={6}
                tickFormatter={(value) => `${Number(value).toFixed(measure.digits)} ${measure.unit}`}
              />
              <Tooltip
                contentStyle={{ background: '#1f2937', border: '1px solid #374151' }}
                labelFormatter={(label, payload) => payload?.[0]?.payload?.session || label}
                formatter={(value, name) => [`${Number(value).toFixed(measure.digits)} ${measure.unit}`, name]}
              />
              <Legend />
              {seriesKeys.map((key, i) => (
                <Line
                  key={key}
                  type="monotone"
                  dataKey={key}
                  stroke={COLORS[i % COLORS.length]}
                  strokeWidth={2}
                  dot={{ r: 4 }}
                  connectNulls
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
          <p className="mt-1 text-xs text-gray-500">
            The scale is fit to these readings, so a small change fills the chart instead of sitting on a line that starts at zero.
          </p>
        </div>
      ) : (
        <p className="text-sm text-gray-500">No {measure.label.toLowerCase()} readings for this cabinet.</p>
      )}

      <div className="overflow-x-auto">
        <table className="table-dark text-sm">
          <thead>
            <tr>
              <th>PM date</th>
              <th>Session</th>
              <th>Cabinet name</th>
              <th>PSU</th>
              <th>Type</th>
              <th>L-N (V)</th>
              <th>L-G (V)</th>
              <th>N-G (mV)</th>
              <th>DC (V)</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {(selected?.visits || []).slice().reverse().flatMap((visit) => (
              visit.supplies.map((ps) => (
                <tr key={`${visit.session_id}-${visit.cabinet_name}-${ps.index}`}>
                  <td className="whitespace-nowrap">{formatDate(visit.date)}</td>
                  <td>{visit.session_name}</td>
                  <td>{visit.cabinet_name}</td>
                  <td>{ps.index}{ps.psu_dead ? ' · dead' : ''}</td>
                  <td>{ps.voltage_type || '—'}</td>
                  <td>{formatReading(ps.line_neutral, 2)}</td>
                  <td>{formatReading(ps.line_ground, 2)}</td>
                  <td>{formatReading(ps.neutral_ground, 0)}</td>
                  <td>{formatReading(ps.dc_reading, 2)}</td>
                  <td className="uppercase">{ps.status || '—'}</td>
                </tr>
              ))
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
