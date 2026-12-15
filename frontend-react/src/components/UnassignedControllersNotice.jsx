import { useState } from 'react';
import { ArrowRight, Cpu, Plus } from 'lucide-react';

const SHOW = 8;

/**
 * Controllers / CIOCs on the PM's equipment list that are in no cabinet yet,
 * usually new ones from a fresh registry import.
 */
export default function UnassignedControllersNotice({ controllers, cabinets, onAddCabinet, onOpenCabinet }) {
  const [cabinetId, setCabinetId] = useState('');
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? controllers : controllers.slice(0, SHOW);
  const n = controllers.length;

  return (
    <div className="section-card mb-6 border-sky-600/40 bg-sky-950/25 px-4 py-3.5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sky-500/15 text-sky-300">
          <Cpu className="h-5 w-5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-medium text-sky-100">
            {n} controller{n === 1 ? '' : 's'} {n === 1 ? "isn't" : "aren't"} in a cabinet yet
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {shown.map((c) => (
              <span key={c.id} className="rounded-md border border-sky-500/30 bg-sky-900/30 px-2 py-0.5 font-mono text-xs text-sky-100">
                {c.name}
              </span>
            ))}
            {!expanded && n > SHOW && (
              <button type="button" className="text-xs font-medium text-sky-300 underline" onClick={() => setExpanded(true)}>
                +{n - SHOW} more
              </button>
            )}
          </div>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 sm:pl-12">
        {cabinets.length > 0 && (
          <>
            <select
              className="form-select !w-auto min-w-[12rem] max-w-full"
              value={cabinetId}
              onChange={(e) => setCabinetId(e.target.value)}
              aria-label="Cabinet to assign controllers in"
            >
              <option value="">Choose a cabinet…</option>
              {cabinets.map((c) => (
                <option key={c.id} value={c.id}>{c.cabinet_name}</option>
              ))}
            </select>
            <button type="button" className="btn btn-primary btn-sm min-h-10" disabled={!cabinetId} onClick={() => onOpenCabinet(cabinetId)}>
              Assign there
              <ArrowRight className="h-4 w-4" aria-hidden />
            </button>
          </>
        )}
        <button type="button" className="btn btn-secondary btn-sm min-h-10" onClick={onAddCabinet}>
          <Plus className="h-4 w-4" aria-hidden />
          Add cabinet
        </button>
      </div>
    </div>
  );
}
