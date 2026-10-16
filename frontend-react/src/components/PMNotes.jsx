import { useState, useEffect, useRef } from 'react';
import api from '../services/api';
import soundSystem from '../utils/sounds';

function notesSnapshot(payload) {
  const tasks = Array.isArray(payload?.common_tasks) ? payload.common_tasks : [];
  return JSON.stringify({
    common_tasks: tasks,
    additional_work_notes: payload?.additional_work_notes || '',
    troubleshooting_notes: payload?.troubleshooting_notes || '',
    recommendations_notes: payload?.recommendations_notes || '',
  });
}

function payloadHasContent(payload) {
  const tasks = Array.isArray(payload?.common_tasks) ? payload.common_tasks : [];
  return tasks.length > 0
    || String(payload?.additional_work_notes || '').trim()
    || String(payload?.troubleshooting_notes || '').trim()
    || String(payload?.recommendations_notes || '').trim();
}

function postNotes(sessionId, payload) {
  if (!sessionId || !payload) return Promise.resolve(false);
  return fetch(`/api/sessions/${sessionId}/pm-notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ ...payload, loaded: payloadHasContent(payload) }),
  })
    .then((response) => response.ok)
    .catch((error) => {
      console.error('Auto-save error:', error);
      return false;
    });
}

export default function PMNotes({ sessionId, isCompleted }) {
  const [notes, setNotes] = useState({
    common_tasks: [],
    additional_work_notes: '',
    troubleshooting_notes: '',
    recommendations_notes: '',
  });
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const notesRef = useRef(notes);
  const notesDirtyRef = useRef(false);
  const notesLoadedRef = useRef(false);
  const savedSnapshotRef = useRef(notesSnapshot(notes));
  const loadGenRef = useRef(0);
  const notesTimerRef = useRef(null);
  const isCompletedRef = useRef(isCompleted);
  isCompletedRef.current = isCompleted;

  // Single PM checklist: Backups + cleaning (stored in common_tasks)
  const checklistTasks = [
    { id: 'backup_database', label: 'Database' },
    { id: 'backup_sound', label: 'Sound' },
    { id: 'backup_powerup', label: 'Power-up' },
    { id: 'backup_charts', label: 'Charts' },
    { id: 'backup_event_chronicle', label: 'Event Chronicle' },
    { id: 'backup_srs', label: 'SRS' },
    { id: 'backup_graphics', label: 'Graphics' },
    { id: 'backup_maintenance_tool', label: 'Maintenance tool' },
    { id: 'backup_ddc', label: 'DDC' },
    { id: 'backup_uploaded_sys_reg', label: 'Uploaded Sys Reg' },
    { id: 'all_machines_blown_out', label: 'All machines blown out' },
    { id: 'keyboards_cleaned', label: 'Keyboards cleaned' },
    { id: 'monitors_cleaned', label: 'Monitors cleaned' },
  ];

  useEffect(() => {
    const gen = ++loadGenRef.current;
    notesLoadedRef.current = false;
    setLoaded(false);
    loadNotes(gen).finally(() => {
      if (gen !== loadGenRef.current) return;
      notesLoadedRef.current = true;
      setLoaded(true);
    });
  }, [sessionId]);

  useEffect(() => {
    notesRef.current = notes;
    if (!notesLoadedRef.current || isCompletedRef.current) return;
    if (notesSnapshot(notes) === savedSnapshotRef.current) return;
    notesDirtyRef.current = true;
    if (notesTimerRef.current) clearTimeout(notesTimerRef.current);
    notesTimerRef.current = setTimeout(() => {
      notesTimerRef.current = null;
      autoSaveNotes(notesRef.current);
    }, 400);
  }, [notes]);

  useEffect(() => {
    return () => {
      if (notesTimerRef.current) {
        clearTimeout(notesTimerRef.current);
        notesTimerRef.current = null;
      }
      if (!notesLoadedRef.current || !notesDirtyRef.current || !sessionId || isCompletedRef.current) return;
      const payload = notesRef.current;
      postNotes(sessionId, payload).then((ok) => {
        if (ok) {
          notesDirtyRef.current = false;
          savedSnapshotRef.current = notesSnapshot(payload);
        }
      });
    };
  }, [sessionId]);

  useEffect(() => {
    if (!isCompleted || !notesLoadedRef.current || !notesDirtyRef.current || !sessionId) return;
    if (notesTimerRef.current) {
      clearTimeout(notesTimerRef.current);
      notesTimerRef.current = null;
    }
    const payload = notesRef.current;
    postNotes(sessionId, payload).then((ok) => {
      if (ok) {
        notesDirtyRef.current = false;
        savedSnapshotRef.current = notesSnapshot(payload);
      }
    });
  }, [isCompleted, sessionId]);

  const loadNotes = async (gen) => {
    try {
      const response = await fetch(`/api/sessions/${sessionId}/pm-notes`, {
        credentials: 'include',
      });
      if (response.status === 404) return;
      if (!response.ok) return;
      const data = await response.json();
      if (gen !== loadGenRef.current) return;
      if (data && data.id) {
        let tasks = data.common_tasks;
        if (!Array.isArray(tasks)) {
          try {
            tasks = JSON.parse(tasks || '[]');
          } catch {
            tasks = [];
          }
        }
        const next = {
          common_tasks: Array.isArray(tasks) ? tasks : [],
          additional_work_notes: data.additional_work_notes || '',
          troubleshooting_notes: data.troubleshooting_notes || '',
          recommendations_notes: data.recommendations_notes || '',
        };
        savedSnapshotRef.current = notesSnapshot(next);
        notesRef.current = next;
        setNotes(next);
      }
    } catch (error) {
      console.log('No notes found or error loading:', error);
    }
  };

  const handleSave = async () => {
    if (!notesLoadedRef.current) return;
    if (isCompleted) {
      setMessage({ text: 'Cannot save - session is completed', type: 'error' });
      return;
    }

    setSaving(true);
    try {
      const result = await api.request(`/api/sessions/${sessionId}/pm-notes`, {
        method: 'POST',
        body: JSON.stringify({ ...notes, loaded: true }),
      });

      if (result.success) {
        notesDirtyRef.current = false;
        savedSnapshotRef.current = notesSnapshot(notes);
        soundSystem.playSuccess();
        setMessage({ text: 'PM Notes saved successfully', type: 'success' });
        setTimeout(() => setMessage(null), 3000);
      } else {
        soundSystem.playError();
        setMessage({ text: result.error || 'Error saving notes', type: 'error' });
      }
    } catch (error) {
      soundSystem.playError();
      setMessage({ text: 'Error saving notes', type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const toggleTask = async (taskId) => {
    if (!notesLoadedRef.current || isCompleted) return;
    const currentTasks = Array.isArray(notes.common_tasks) ? notes.common_tasks : [];
    const updated = currentTasks.includes(taskId)
      ? currentTasks.filter((t) => t !== taskId)
      : [...currentTasks, taskId];
    const next = { ...notes, common_tasks: updated };
    notesRef.current = next;
    notesDirtyRef.current = true;
    setNotes(next);
    await autoSaveNotes(next);
  };

  const autoSaveNotes = async (notesToSave) => {
    if (!notesLoadedRef.current || isCompletedRef.current) return;
    const payload = notesToSave || notesRef.current;
    const ok = await postNotes(sessionId, payload);
    if (ok) {
      notesDirtyRef.current = false;
      savedSnapshotRef.current = notesSnapshot(payload);
    }
  };

  const tasks = Array.isArray(notes.common_tasks) ? notes.common_tasks : [];
  const hasAnyNotes = notes.additional_work_notes?.trim() || notes.troubleshooting_notes?.trim() || notes.recommendations_notes?.trim() || tasks.length > 0;
  const fieldsLocked = isCompleted || !loaded;

  return (
    <div className="space-y-6">
      {isCompleted && !hasAnyNotes && (
        <div className="px-4 py-3 rounded-lg bg-gray-700/50 text-gray-400 border border-gray-600">
          No PM notes were recorded for this session.
        </div>
      )}
      {/* Message */}
      {message && (
        <div
          className={`px-4 py-3 rounded-lg ${
            message.type === 'success'
              ? 'bg-green-900/50 text-green-200 border border-green-500'
              : message.type === 'error'
              ? 'bg-red-900/50 text-red-200 border border-red-500'
              : 'bg-blue-900/50 text-blue-200 border border-blue-500'
          }`}
        >
          {message.text}
        </div>
      )}

      {/* PM Checklist: Backups + cleaning */}
      <div className="card">
        <div className="card-header">
          <h3 className="text-lg font-semibold text-gray-100">✅ PM Checklist</h3>
        </div>
        <div className="card-body">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {checklistTasks.map((task) => (
              <label
                key={task.id}
                className={`flex items-center gap-3 p-3 rounded-lg border transition-all cursor-pointer ${
                  tasks.includes(task.id)
                    ? 'bg-blue-900/30 border-blue-500'
                    : 'bg-gray-700/30 border-gray-600 hover:border-gray-500'
                } ${fieldsLocked ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <input
                  type="checkbox"
                  checked={tasks.includes(task.id)}
                  onChange={() => toggleTask(task.id)}
                  disabled={fieldsLocked}
                  className="w-5 h-5 rounded"
                />
                <span className="text-sm text-gray-300">{task.label}</span>
              </label>
            ))}
          </div>
        </div>
      </div>

      {/* Additional Work Performed */}
      <div className="card">
        <div className="card-header">
          <h3 className="text-lg font-semibold text-gray-100">🔧 Additional Work Performed</h3>
        </div>
        <div className="card-body">
          <textarea
            value={notes.additional_work_notes}
            onChange={(e) => setNotes({ ...notes, additional_work_notes: e.target.value })}
            onBlur={() => autoSaveNotes(notesRef.current)}
            rows="6"
            disabled={fieldsLocked}
            className="form-textarea"
            placeholder="Describe any additional work performed during this PM session..."
          ></textarea>
        </div>
      </div>

      {/* Troubleshooting & Issues */}
      <div className="card">
        <div className="card-header">
          <h3 className="text-lg font-semibold text-gray-100">⚠️ Troubleshooting & Issues Found</h3>
        </div>
        <div className="card-body">
          <textarea
            value={notes.troubleshooting_notes}
            onChange={(e) => setNotes({ ...notes, troubleshooting_notes: e.target.value })}
            onBlur={() => autoSaveNotes(notesRef.current)}
            rows="6"
            disabled={fieldsLocked}
            className="form-textarea"
            placeholder="Document any issues found and troubleshooting steps taken..."
          ></textarea>
        </div>
      </div>

      {/* Recommendations */}
      <div className="card">
        <div className="card-header">
          <h3 className="text-lg font-semibold text-gray-100">💡 Recommendations for Future Work</h3>
        </div>
        <div className="card-body">
          <textarea
            value={notes.recommendations_notes}
            onChange={(e) => setNotes({ ...notes, recommendations_notes: e.target.value })}
            onBlur={() => autoSaveNotes(notesRef.current)}
            rows="6"
            disabled={fieldsLocked}
            className="form-textarea"
            placeholder="Recommendations for future maintenance or improvements..."
          ></textarea>
        </div>
      </div>

      {/* Save Button */}
      {!isCompleted && (
        <div className="flex justify-end">
          <button
            onClick={handleSave}
            disabled={saving}
            className="btn btn-success"
          >
            {saving ? '💾 Saving...' : '💾 Save PM Notes'}
          </button>
        </div>
      )}
    </div>
  );
}
