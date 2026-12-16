import { useCallback, useEffect, useRef, useState } from 'react';
import api, { errorMessage } from '../services/api';
import useFlash from '../hooks/useFlash';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import soundSystem from '../utils/sounds';
import FlashMessage from './FlashMessage';

const TEXT_SAVE_DELAY_MS = 800;

export default function NodeMaintenance({ sessionId, customerId, isCompleted }) {
  const [nodes, setNodes] = useState([]);
  const [maintenanceData, setMaintenanceState] = useState({});
  const maintRef = useRef({});
  const [loadState, setLoadState] = useState('loading');
  const loadedRef = useRef(false);
  const [message, showMessage, dismissMessage] = useFlash(3000);
  const [searchTerm, setSearchTerm] = useState('');
  const [saveState, setSaveState] = useState({ status: 'idle', error: null });
  const [pendingCount, setPendingCount] = useState(0);

  // Save queue (UI-21/22): only changed nodes are sent, always with their
  // latest values, one request at a time.
  const pendingNodesRef = useRef(new Set());
  const saveLoopRef = useRef(null);
  const timerRef = useRef(null);

  const loadData = useCallback(async () => {
    loadedRef.current = false;
    try {
      const [nodesData, maintenance] = await Promise.all([
        api.getNodes(customerId, sessionId),
        api.getNodeMaintenance(sessionId),
      ]);
      const nodesArray = Array.isArray(nodesData) ? nodesData : [];
      // Filter out partner controllers
      setNodes(nodesArray.filter((n) => !String(n.node_name || '').endsWith('-partner')));

      let mapped = {};
      if (Array.isArray(maintenance)) {
        maintenance.forEach((item) => {
          mapped[item.node_id] = item;
        });
      } else if (maintenance && typeof maintenance === 'object') {
        mapped = maintenance;
      }
      maintRef.current = mapped;
      setMaintenanceState(mapped);
      loadedRef.current = true;
      setLoadState('loaded');
    } catch (error) {
      setLoadState('error');
      showMessage(`Could not load equipment checklist: ${errorMessage(error)}`, 'error');
    }
  }, [customerId, sessionId, showMessage]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const flush = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = null;
    if (saveLoopRef.current) return saveLoopRef.current;
    if (pendingNodesRef.current.size === 0) return Promise.resolve();
    const loop = (async () => {
      setSaveState({ status: 'saving', error: null });
      try {
        while (pendingNodesRef.current.size > 0) {
          const ids = [...pendingNodesRef.current];
          pendingNodesRef.current.clear();
          const partial = {};
          ids.forEach((nodeId) => {
            partial[nodeId] = maintRef.current[nodeId] || {};
          });
          try {
            await api.saveNodeMaintenance(sessionId, partial);
          } catch (error) {
            ids.forEach((nodeId) => pendingNodesRef.current.add(nodeId));
            throw error;
          }
        }
        setSaveState({ status: 'idle', error: null });
      } catch (error) {
        setSaveState({ status: 'error', error: errorMessage(error, 'Save failed') });
        showMessage(`Equipment checklist not saved: ${errorMessage(error)}`, 'error');
        throw error;
      } finally {
        saveLoopRef.current = null;
        setPendingCount(pendingNodesRef.current.size);
      }
    })();
    saveLoopRef.current = loop;
    return loop;
  }, [sessionId, showMessage]);

  /** Apply `patch` to the given nodes and queue them for saving. */
  const updateNodes = useCallback(
    (nodeIds, patch, { debounce = false } = {}) => {
      if (isCompleted || !loadedRef.current) return Promise.resolve();
      const next = { ...maintRef.current };
      nodeIds.forEach((nodeId) => {
        next[nodeId] = { ...(next[nodeId] || {}), ...patch };
        pendingNodesRef.current.add(String(nodeId));
      });
      maintRef.current = next;
      setMaintenanceState(next);
      setPendingCount(pendingNodesRef.current.size);
      if (debounce) {
        clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          flush().catch((error) => console.error('Node maintenance save failed:', error));
        }, TEXT_SAVE_DELAY_MS);
        return Promise.resolve();
      }
      return flush();
    },
    [isCompleted, flush]
  );

  const autoSave = (nodeId, field, value) => {
    updateNodes([nodeId], { [field]: value }).catch((error) => console.error('Node maintenance save failed:', error));
  };

  // Flush pending text edits when the tab is switched (component unmounts).
  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);
  useEffect(
    () => () => {
      if (pendingNodesRef.current.size > 0) {
        flushRef.current().catch((error) => console.error('Node maintenance save on leave failed:', error));
      }
    },
    []
  );

  const hasPendingWork = pendingCount > 0 || saveState.status === 'saving';
  useUnsavedChangesGuard(hasPendingWork && !isCompleted, {
    message: 'Some equipment checklist changes could not be saved. Leave anyway?',
    flush,
  });

  const bulkSet = async (items, field, label) => {
    if (isCompleted || items.length === 0) return;
    try {
      await updateNodes(
        items.map((n) => n.id),
        { [field]: true }
      );
      soundSystem.playSuccess();
      showMessage(`All ${label} ${field.replace(/_/g, ' ')} checked!`, 'success');
    } catch {
      soundSystem.playError();
      // error message already shown by flush()
    }
  };

  const bulkCheckControllers = (field) => bulkSet(filteredControllers, field, 'controllers');
  const bulkCheckComputers = (field) => bulkSet(filteredComputers, field, 'computers');

  const getControllerType = (node) => {
    const model = (node.model || '').toLowerCase();
    if (model.includes('mq') || model.includes('pk') || model.includes('sq') || model.includes('sz') || model.includes('sx'))
      return { displayType: node.model, perfType: 'perf_index', min: 1, max: 5 };
    if (model.includes('md') || model.includes('mx') || model.includes('ve'))
      return { displayType: node.model, perfType: 'free_time', min: 1, max: 100 };
    return { displayType: node.node_type, perfType: 'free_time', min: 1, max: 100 };
  };

  // Separate equipment types
  const controllers = nodes.filter((n) =>
    ['Controller', 'CIOC', 'CSLS', 'DeltaV EIOC', 'SIS'].includes(n.node_type)
  );
  
  const computers = nodes.filter((n) =>
    ['Local Operator', 'Local ProfessionalPlus', 'Local Application', 'Professional Plus', 'Application Station'].includes(n.node_type)
  );
  
  const switches = nodes.filter((n) => n.node_type === 'Smart Network Devices');

  const filteredControllers = controllers.filter((c) =>
    String(c.node_name || '').toLowerCase().includes(searchTerm.toLowerCase())
  );
  const filteredComputers = computers.filter((c) =>
    String(c.node_name || '').toLowerCase().includes(searchTerm.toLowerCase())
  );
  const filteredSwitches = switches.filter((s) =>
    String(s.node_name || '').toLowerCase().includes(searchTerm.toLowerCase())
  );

  if (loadState === 'loading') {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="spinner h-12 w-12"></div>
      </div>
    );
  }

  if (loadState === 'error') {
    return (
      <div className="space-y-4">
        <FlashMessage message={message} onDismiss={dismissMessage} className="" />
        <button type="button" className="btn btn-primary" onClick={loadData}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex justify-between items-center">
        <div>
          <h3 className="text-2xl font-bold text-gray-100">🖥️ Equipment Maintenance Checklist</h3>
          <p className="text-sm mt-1" data-testid="node-maint-save-state">
            {saveState.status === 'saving' ? (
              <span className="text-blue-300">💾 Saving…</span>
            ) : saveState.status === 'error' ? (
              <span className="text-red-300">❌ Not saved: {saveState.error}</span>
            ) : pendingCount > 0 ? (
              <span className="text-yellow-300">✏️ Unsaved changes</span>
            ) : null}
          </p>
        </div>
      </div>

      <FlashMessage message={message} onDismiss={dismissMessage} className="" />

      {/* Search */}
      <div className="card">
        <div className="card-body py-3">
          <input
            type="text"
            placeholder="🔍 Search equipment..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="form-input"
          />
        </div>
      </div>

      {nodes.length === 0 ? (
        <div className="card">
          <div className="card-body text-center py-12">
            <div className="text-6xl mb-4">🖥️</div>
            <p className="text-gray-400">No equipment found. Import nodes from customer profile.</p>
          </div>
        </div>
      ) : (
        <>
          {/* Controllers Table */}
          {filteredControllers.length > 0 && (
            <div className="card">
              <div className="card-header flex justify-between">
                <h4 className="text-lg font-semibold text-gray-100">🎛️ Controllers</h4>
                <div className="flex gap-2">
                  <button
                    onClick={() => bulkCheckControllers('hf_updated')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All HF
                  </button>
                  <button
                    onClick={() => bulkCheckControllers('redundancy_checked')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All Redundancy
                  </button>
                  <button
                    onClick={() => bulkCheckControllers('cold_restart_checked')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All Restart
                  </button>
                  <button
                    onClick={() => bulkCheckControllers('no_errors_checked')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All Errors
                  </button>
                  <button
                    onClick={() => bulkCheckControllers('completed')}
                    disabled={isCompleted}
                    className="btn btn-success btn-sm text-xs"
                  >
                    All Done
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto relative">
                <table className="w-full text-sm">
                  <thead className="bg-gray-700 sticky top-0 z-10 shadow-lg">
                    <tr>
                      <th className="px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Controller</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Type</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Serial</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Performance</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">DV HF</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Redundancy</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Cold Restart</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Errors</th>
                      <th className="px-3 py-2 text-center text-xs text-green-400 bg-gray-700">✓ Done</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-700">
                    {filteredControllers.map((controller) => {
                      const maint = maintenanceData[controller.id] || {};
                      const typeInfo = getControllerType(controller);
                      const isDone = maint.completed;
                      
                      return (
                        <tr key={controller.id} className={isDone ? 'bg-green-900/20' : 'bg-gray-800 hover:bg-gray-700/50'}>
                          <td className="px-3 py-2 text-gray-200 font-medium">{controller.node_name}</td>
                          <td className="px-3 py-2 text-gray-300 text-xs">
                            <span className="badge badge-blue text-xs">{typeInfo.displayType}</span>
                          </td>
                          <td className="px-3 py-2 text-gray-400 text-xs">{controller.serial || 'N/A'}</td>
                          <td className="px-3 py-2">
                            <div className="flex flex-col gap-1">
                              <div className="text-xs text-center text-gray-400">
                                {typeInfo.perfType === 'perf_index' ? 'Perf Index' : 'Free Time'}
                              </div>
                              <input
                                type="number"
                                min={typeInfo.min}
                                max={typeInfo.max}
                                value={maint.performance_value ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value === '' ? null : parseInt(e.target.value, 10);
                                  updateNodes([controller.id], { performance_value: Number.isNaN(val) ? null : val }, { debounce: true });
                                }}
                                onBlur={() => flush().catch(() => {})}
                                disabled={isCompleted}
                                className="w-16 px-2 py-1 text-center bg-gray-700 border border-gray-600 rounded text-gray-200 text-sm"
                                placeholder={`${typeInfo.min}-${typeInfo.max}`}
                              />
                            </div>
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.hf_updated || false}
                              onChange={(e) => autoSave(controller.id, 'hf_updated', e.target.checked)}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.redundancy_checked || false}
                              onChange={(e) => autoSave(controller.id, 'redundancy_checked', e.target.checked)}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.cold_restart_checked || false}
                              onChange={(e) => autoSave(controller.id, 'cold_restart_checked', e.target.checked)}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.no_errors_checked === false}
                              onChange={(e) => {
                                // Invert: Checking "Errors" box means HAS errors, so no_errors_checked = false
                                autoSave(controller.id, 'no_errors_checked', !e.target.checked);
                              }}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.completed || false}
                              onChange={(e) => {
                                autoSave(controller.id, 'completed', e.target.checked);
                                if (e.target.checked) soundSystem.playSuccess();
                              }}
                              disabled={isCompleted}
                              className="w-5 h-5"
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Computers Table */}
          {filteredComputers.length > 0 && (
            <div className="card">
              <div className="card-header flex justify-between">
                <h4 className="text-lg font-semibold text-gray-100">💻 Computers & Workstations</h4>
                <div className="flex gap-2">
                  <button
                    onClick={() => bulkCheckComputers('dv_checked')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All DV HF
                  </button>
                  <button
                    onClick={() => bulkCheckComputers('os_checked')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All OS
                  </button>
                  <button
                    onClick={() => bulkCheckComputers('macafee_checked')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All McAfee
                  </button>
                  <button
                    onClick={() => bulkCheckComputers('hdd_replaced')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All HDD
                  </button>
                  <button
                    onClick={() => bulkCheckComputers('completed')}
                    disabled={isCompleted}
                    className="btn btn-success btn-sm text-xs"
                  >
                    All Done
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto relative">
                <table className="w-full text-sm">
                  <thead className="bg-gray-700 sticky top-0 z-10 shadow-lg">
                    <tr>
                      <th className="px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Computer</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Type</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Model</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">DV HF</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">OS Update</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">McAfee</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">HDD Replaced</th>
                      <th className="px-3 py-2 text-center text-xs text-green-400 bg-gray-700">✓ Done</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-700">
                    {filteredComputers.map((computer) => {
                      const maint = maintenanceData[computer.id] || {};
                      const isDone = maint.completed;
                      
                      return (
                        <tr key={computer.id} className={isDone ? 'bg-green-900/20' : 'bg-gray-800 hover:bg-gray-700/50'}>
                          <td className="px-3 py-2 text-gray-200 font-medium">{computer.node_name}</td>
                          <td className="px-3 py-2 text-gray-400 text-xs">{computer.node_type}</td>
                          <td className="px-3 py-2 text-gray-400 text-xs">{computer.model || 'N/A'}</td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.dv_checked || false}
                              onChange={(e) => autoSave(computer.id, 'dv_checked', e.target.checked)}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.os_checked || false}
                              onChange={(e) => autoSave(computer.id, 'os_checked', e.target.checked)}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.macafee_checked || false}
                              onChange={(e) => autoSave(computer.id, 'macafee_checked', e.target.checked)}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.hdd_replaced || false}
                              onChange={(e) => autoSave(computer.id, 'hdd_replaced', e.target.checked)}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.completed || false}
                              onChange={(e) => {
                                autoSave(computer.id, 'completed', e.target.checked);
                                if (e.target.checked) soundSystem.playSuccess();
                              }}
                              disabled={isCompleted}
                              className="w-5 h-5"
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Switches Table */}
          {filteredSwitches.length > 0 && (
            <div className="card">
              <div className="card-header flex justify-between">
                <h4 className="text-lg font-semibold text-gray-100">🔌 Network Switches</h4>
                <div className="flex gap-2">
                  <button
                    onClick={() => bulkSet(filteredSwitches, 'firmware_updated_checked', 'switches')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All Firmware
                  </button>
                  <button
                    onClick={() => bulkSet(filteredSwitches, 'completed', 'switches')}
                    disabled={isCompleted}
                    className="btn btn-success btn-sm text-xs"
                  >
                    All Done
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto relative">
                <table className="w-full text-sm">
                  <thead className="bg-gray-700 sticky top-0 z-10 shadow-lg">
                    <tr>
                      <th className="px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Switch</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Serial</th>
                      <th className="px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Firmware Updated</th>
                      <th className="px-3 py-2 text-center text-xs text-green-400 bg-gray-700">✓ Done</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-700">
                    {filteredSwitches.map((switchNode) => {
                      const maint = maintenanceData[switchNode.id] || {};
                      const isDone = maint.completed;
                      
                      return (
                        <tr key={switchNode.id} className={isDone ? 'bg-green-900/20' : 'bg-gray-800 hover:bg-gray-700/50'}>
                          <td className="px-3 py-2 text-gray-200 font-medium">{switchNode.node_name}</td>
                          <td className="px-3 py-2 text-gray-400 text-xs">{switchNode.serial || 'N/A'}</td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.firmware_updated_checked || false}
                              onChange={(e) => autoSave(switchNode.id, 'firmware_updated_checked', e.target.checked)}
                              disabled={isCompleted}
                              className="w-4 h-4"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.completed || false}
                              onChange={(e) => {
                                autoSave(switchNode.id, 'completed', e.target.checked);
                                if (e.target.checked) soundSystem.playSuccess();
                              }}
                              disabled={isCompleted}
                              className="w-5 h-5"
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
