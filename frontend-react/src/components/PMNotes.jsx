import { useCallback, useEffect, useRef, useState } from 'react';
import api, { errorMessage } from '../services/api';
import useFlash from '../hooks/useFlash';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import soundSystem from '../utils/sounds';
import FlashMessage from './FlashMessage';

const EMPTY_NOTES = {
  common_tasks: [],
  additional_work_notes: '',
  troubleshooting_notes: '',
  recommendations_notes: '',
};

const AUTOSAVE_DELAY_MS = 1000;

export default function PMNotes({ sessionId, isCompleted }) {
  const [notes, setNotesState] = useState(EMPTY_NOTES);
  const notesRef = useRef(EMPTY_NOTES);
  const [loadState, setLoadState] = useState('loading'); // loading | loaded | error
  const loadedRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState({ status: 'idle', error: null });
  const [message, showMessage, dismissMessage] = useFlash(3000);
  const versionRef = useRef(0);
  const savedVersionRef = useRef(0);
  const saveLoopRef = useRef(null);
  const saveWantedRef = useRef(false);
  const timerRef = useRef(null);

  const commonTasks = [
    { id: 'inspect_status_leds', label: 'Inspected all status LEDs on controllers and I/O' },
    { id: 'inspect_terminals', label: 'Inspected all terminal connections for tightness' },
    { id: 'clean_enclosure', label: 'Cleaned all control enclosures' },
    { id: 'check_temperatures', label: 'Checked environmental temperatures' },
    { id: 'test_fans', label: 'Tested all cooling fans' },
    { id: 'inspect_wiring', label: 'Inspected wiring for damage or wear' },
    { id: 'check_power_supplies', label: 'Checked all power supply voltages' },
    { id: 'inspect_network', label: 'Inspected network equipment status' },
    { id: 'test_controllers', label: 'Tested controller communications' },
    { id: 'backup_configuration', label: 'Backed up controller configurations' },
    { id: 'update_firmware', label: 'Updated firmware if needed' },
    { id: 'document_changes', label: 'Documented all changes made' },
  ];

  const loadNotes = useCallback(async () => {
    loadedRef.current = false;
    try {
      const data = await api.getPMNotes(sessionId);
      let loaded = EMPTY_NOTES;
      if (data && typeof data === 'object' && (data.id || data.session_id)) {
        let tasks = data.common_tasks;
        if (!Array.isArray(tasks)) {
          try {
            tasks = JSON.parse(tasks || '[]');
          } catch {
            tasks = [];
          }
        }
        loaded = {
          common_tasks: Array.isArray(tasks) ? tasks : [],
          additional_work_notes: data.additional_work_notes || '',
          troubleshooting_notes: data.troubleshooting_notes || '',
          recommendations_notes: data.recommendations_notes || '',
        };
      }
      notesRef.current = loaded;
      setNotesState(loaded);
      loadedRef.current = true;
      setLoadState('loaded');
    } catch (error) {
      setLoadState('error');
      showMessage(`Could not load PM notes: ${errorMessage(error)}`, 'error');
    }
  }, [sessionId, showMessage]);

  useEffect(() => {
    loadNotes();
  }, [loadNotes]);

  /** Serialized save of the latest notes; resolves when everything is saved. */
  const requestSave = useCallback(
    (options = {}) => {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      if (!loadedRef.current) return Promise.reject(new Error('PM notes not loaded yet - nothing was saved'));
      if (isCompleted) return Promise.reject(new Error('Cannot save - session is completed'));
      saveWantedRef.current = true;
      if (saveLoopRef.current) return saveLoopRef.current;
      const loop = (async () => {
        setSaveState({ status: 'saving', error: null });
        try {
          while (saveWantedRef.current) {
            saveWantedRef.current = false;
            const version = versionRef.current;
            await api.savePMNotes(sessionId, notesRef.current, options);
            savedVersionRef.current = Math.max(savedVersionRef.current, version);
          }
          setSaveState({ status: 'idle', error: null });
        } catch (error) {
          saveWantedRef.current = false;
          setSaveState({ status: 'error', error: errorMessage(error, 'Save failed') });
          throw error;
        } finally {
          saveLoopRef.current = null;
          setDirty(versionRef.current !== savedVersionRef.current);
        }
      })();
      saveLoopRef.current = loop;
      return loop;
    },
    [sessionId, isCompleted]
  );

  const setNotes = useCallback(
    (updater) => {
      if (!loadedRef.current || isCompleted) return;
      const next = typeof updater === 'function' ? updater(notesRef.current) : updater;
      notesRef.current = next;
      versionRef.current += 1;
      setNotesState(next);
      setDirty(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        requestSave().catch((error) => console.error('PM notes autosave failed:', error));
      }, AUTOSAVE_DELAY_MS);
    },
    [isCompleted, requestSave]
  );

  // UI-29: flush unsaved notes when the tab/page is left (tab switch unmounts
  // this component; the request outlives it).
  const requestSaveRef = useRef(requestSave);
  useEffect(() => {
    requestSaveRef.current = requestSave;
  }, [requestSave]);
  useEffect(
    () => () => {
      if (timerRef.current || versionRef.current !== savedVersionRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
        requestSaveRef.current({ keepalive: true }).catch((error) => console.error('PM notes save on leave failed:', error));
      }
    },
    []
  );

  const hasPendingWork = dirty || saveState.status === 'saving';
  const flush = useCallback(() => (hasPendingWork ? requestSave() : Promise.resolve()), [hasPendingWork, requestSave]);
  useUnsavedChangesGuard(hasPendingWork && !isCompleted, {
    message: 'PM notes could not be saved. Leave anyway and lose them?',
    flush,
  });

  const handleSave = async () => {
    if (isCompleted) {
      showMessage('Cannot save - session is completed', 'error');
      return;
    }
    try {
      await requestSave();
      soundSystem.playSuccess();
      showMessage('PM Notes saved successfully', 'success');
    } catch (error) {
      soundSystem.playError();
      showMessage(`Error saving notes: ${errorMessage(error)}`, 'error');
    }
  };

  const toggleTask = (taskId) => {
    setNotes((prev) => ({
      ...prev,
      common_tasks: prev.common_tasks.includes(taskId)
        ? prev.common_tasks.filter((t) => t !== taskId)
        : [...prev.common_tasks, taskId],
    }));
  };

  if (loadState === 'loading') {
    return (
      <div className="flex items-center justify-center h-32">
        <div className="spinner h-10 w-10"></div>
      </div>
    );
  }

  if (loadState === 'error') {
    return (
      <div className="space-y-4">
        <FlashMessage message={message} onDismiss={dismissMessage} className="" />
        <button type="button" className="btn btn-primary" onClick={loadNotes}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <FlashMessage message={message} onDismiss={dismissMessage} className="" />

      {!isCompleted && (
        <div className="text-sm" data-testid="pm-notes-save-state">
          {saveState.status === 'saving' ? (
            <span className="text-blue-300">💾 Saving…</span>
          ) : saveState.status === 'error' ? (
            <span className="text-red-300">❌ Not saved: {saveState.error}</span>
          ) : dirty ? (
            <span className="text-yellow-300">✏️ Unsaved changes</span>
          ) : (
            <span className="text-green-400">✅ All changes saved</span>
          )}
        </div>
      )}

      {/* Common Tasks Checklist */}
      <div className="card">
        <div className="card-header">
          <h3 className="text-lg font-semibold text-gray-100">✅ Common PM Tasks</h3>
        </div>
        <div className="card-body">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {commonTasks.map((task) => (
              <label
                key={task.id}
                className={`flex items-center gap-3 p-3 rounded-lg border transition-all cursor-pointer ${
                  notes.common_tasks.includes(task.id)
                    ? 'bg-blue-900/30 border-blue-500'
                    : 'bg-gray-700/30 border-gray-600 hover:border-gray-500'
                } ${isCompleted ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <input
                  type="checkbox"
                  checked={notes.common_tasks.includes(task.id)}
                  onChange={() => toggleTask(task.id)}
                  disabled={isCompleted}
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
            onChange={(e) => {
              const value = e.target.value;
              setNotes((prev) => ({ ...prev, additional_work_notes: value }));
            }}
            rows="6"
            disabled={isCompleted}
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
            onChange={(e) => {
              const value = e.target.value;
              setNotes((prev) => ({ ...prev, troubleshooting_notes: value }));
            }}
            rows="6"
            disabled={isCompleted}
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
            onChange={(e) => {
              const value = e.target.value;
              setNotes((prev) => ({ ...prev, recommendations_notes: value }));
            }}
            rows="6"
            disabled={isCompleted}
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
            disabled={saveState.status === 'saving'}
            className="btn btn-success"
          >
            {saveState.status === 'saving' ? '💾 Saving...' : '💾 Save PM Notes'}
          </button>
        </div>
      )}
    </div>
  );
}
