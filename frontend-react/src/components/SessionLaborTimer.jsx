import { useEffect, useState } from 'react';
import { Pause, Play, RotateCcw, Square, Users } from 'lucide-react';
import api from '../services/api';
import { confirmDialog } from './ConfirmDialog';

function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function splitClock(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  return {
    h: Math.floor(s / 3600),
    m: Math.floor((s % 3600) / 60),
    s: s % 60,
  };
}

/**
 * PM labor timer + crew count.
 * Pause and Stop both freeze the clock. After it is stopped the logged time can be typed in or reset,
 * including on a completed session.
 */
export default function SessionLaborTimer({ session, onUpdated, showMessage }) {
  const [elapsed, setElapsed] = useState(0);
  const [running, setRunning] = useState(false);
  const [crew, setCrew] = useState(1);
  const [busy, setBusy] = useState(false);
  const [baseActive, setBaseActive] = useState(0);
  const [startedAtMs, setStartedAtMs] = useState(null);
  const [editing, setEditing] = useState(false);
  const [editH, setEditH] = useState(0);
  const [editM, setEditM] = useState(0);
  const [editS, setEditS] = useState(0);

  const completed = session?.status === 'completed';

  useEffect(() => {
    if (!session) return;
    const active = Math.max(0, Number(session.active_seconds) || 0);
    const isRunning = Number(session.timer_running) === 1;
    setBaseActive(active);
    setRunning(isRunning);
    setCrew(Math.max(1, Number(session.crew_count) || 1));
    if (isRunning && session.timer_started_at) {
      const raw = String(session.timer_started_at);
      const iso = /T|Z/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z';
      const t = new Date(iso).getTime();
      setStartedAtMs(Number.isNaN(t) ? Date.now() : t);
    } else {
      setStartedAtMs(null);
      setElapsed(active);
    }
  }, [
    session?.id,
    session?.active_seconds,
    session?.timer_running,
    session?.timer_started_at,
    session?.crew_count,
  ]);

  useEffect(() => {
    if (!running) return undefined;
    const tick = () => {
      const extra = startedAtMs ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)) : 0;
      setElapsed(baseActive + extra);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [running, baseActive, startedAtMs]);

  const syncFromResponse = (res) => {
    if (!res?.success) return;
    onUpdated?.(res.session);
    setElapsed(res.elapsed_seconds || 0);
    setRunning(!!res.timer_running);
    setCrew(res.crew_count || 1);
    setBaseActive(Math.max(0, Number(res.session?.active_seconds) || 0));
    if (res.timer_running && res.session?.timer_started_at) {
      const raw = String(res.session.timer_started_at);
      const iso = /T|Z/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z';
      setStartedAtMs(new Date(iso).getTime() || Date.now());
    } else {
      setStartedAtMs(null);
    }
  };

  const callTimer = async (action, extra = {}) => {
    if (!session?.id) return;
    setBusy(true);
    try {
      const res = await api.sessionTimer(session.id, { action, ...extra });
      if (res.success) syncFromResponse(res);
      else showMessage?.(res.error || 'Timer update failed', 'error');
    } catch (e) {
      showMessage?.(e?.message || 'Timer update failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  const openEdit = () => {
    const parts = splitClock(elapsed);
    setEditH(parts.h);
    setEditM(parts.m);
    setEditS(parts.s);
    setEditing(true);
  };

  const saveEdit = async () => {
    const h = Math.max(0, parseInt(editH, 10) || 0);
    const m = Math.min(59, Math.max(0, parseInt(editM, 10) || 0));
    const s = Math.min(59, Math.max(0, parseInt(editS, 10) || 0));
    await callTimer('set_time', { active_seconds: h * 3600 + m * 60 + s });
    setEditing(false);
  };

  const resetTimer = async () => {
    if (!(await confirmDialog({
      title: 'Reset the labor timer?',
      message: 'The logged time goes back to 00:00:00.',
      confirmLabel: 'Reset',
      danger: true,
    }))) return;
    callTimer('reset');
    setEditing(false);
  };

  const stopTimer = async () => {
    if (!(await confirmDialog({
      title: 'Stop the labor timer?',
      message: 'Time stops counting. You can start it again or edit the time later.',
      confirmLabel: 'Stop timer',
    }))) return;
    callTimer('stop');
  };

  if (!session) return null;

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] px-3 py-2">
      <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">Labor</span>
      <span
        className={`font-mono text-lg tabular-nums ${running ? 'text-emerald-300' : 'text-gray-100'}`}
        title="Elapsed PM time"
      >
        {formatClock(elapsed)}
      </span>
      {running && (
        <>
          <button type="button" className="btn btn-secondary min-h-11" disabled={busy} onClick={() => callTimer('pause')}>
            <Pause className="h-3.5 w-3.5" aria-hidden />
            Pause
          </button>
          <button type="button" className="btn btn-secondary min-h-11" disabled={busy} onClick={stopTimer}>
            <Square className="h-3.5 w-3.5" aria-hidden />
            Stop
          </button>
        </>
      )}
      {!running && !completed && (
        <button
          type="button"
          className="btn btn-primary min-h-11"
          disabled={busy}
          onClick={() => callTimer('start', { crew_count: crew })}
        >
          <Play className="h-3.5 w-3.5" aria-hidden />
          Start
        </button>
      )}
      {!running && !editing && (
        <button type="button" className="btn btn-secondary min-h-11" disabled={busy} onClick={openEdit}>
          Edit time
        </button>
      )}
      {!running && (
        <button type="button" className="btn btn-secondary min-h-11" disabled={busy} onClick={resetTimer}>
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          Reset
        </button>
      )}
      {editing && (
        <span className="flex items-center gap-1 text-xs text-gray-300">
          <input type="number" inputMode="numeric" min={0} className="form-input !min-h-11 w-16 !px-2 text-base" value={editH} onChange={(e) => setEditH(e.target.value)} aria-label="Hours" />
          h
          <input type="number" inputMode="numeric" min={0} max={59} className="form-input !min-h-11 w-16 !px-2 text-base" value={editM} onChange={(e) => setEditM(e.target.value)} aria-label="Minutes" />
          m
          <input type="number" inputMode="numeric" min={0} max={59} className="form-input !min-h-11 w-16 !px-2 text-base" value={editS} onChange={(e) => setEditS(e.target.value)} aria-label="Seconds" />
          s
          <button type="button" className="btn btn-primary min-h-11" disabled={busy} onClick={saveEdit}>Save</button>
          <button type="button" className="btn btn-ghost min-h-11" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
        </span>
      )}
      <label className="ml-1 flex items-center gap-1.5 text-xs text-gray-400">
        <Users className="h-3.5 w-3.5" aria-hidden />
        Crew
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={50}
          className="form-input !min-h-11 w-16 !px-2 text-base"
          value={crew}
          disabled={busy || completed}
          onChange={(e) => setCrew(Math.max(1, Math.min(50, parseInt(e.target.value, 10) || 1)))}
          onBlur={() => { if (!completed) callTimer('set_crew', { crew_count: crew }); }}
        />
      </label>
      <span className="text-xs text-gray-500">
        {((elapsed * Math.max(1, crew)) / 3600).toFixed(1)} person-hrs
        {completed ? ' · completed session' : ''}
      </span>
    </div>
  );
}
