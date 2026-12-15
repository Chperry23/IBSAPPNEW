import { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import soundSystem from '../utils/sounds';
import SaveStatus from './SaveStatus';
import { confirmDialog } from './ConfirmDialog';
import FlashMessage, { useFlashMessage } from './FlashMessage';
import useSaveStatus from '../hooks/useSaveStatus';

/** Model values stored for custom workstations (Add Custom Workstation). */
const CUSTOM_WORKSTATION_MODEL = {
  DELTAV: 'Deltav Workstation',
  NON_DELTAV: 'Non deltav workstation',
};
const CUSTOM_WORKSTATION_MODEL_LIST = Object.values(CUSTOM_WORKSTATION_MODEL);

const ID_WORKSTATION = 1000000;
const ID_CONTROLLER = 2000000;

const WORKSTATION_TYPES = [
  'Local Operator',
  'Local Application',
  'Local Professional Plus',
  'Local Pro',
  'Local ProfessionalPlus',
  'Professional Plus',
  'Application Station',
  'Local Safety',
  'VRTX Chassis (Virtual)',
  'Host (Virtual)',
  'File Witness (Virtual)',
  'Non-DV Node',
  'Workstation',
];

function normalizeSessionNodeTypes(nodes) {
  return nodes.map((node) => {
    const id = Number(node.id);
    if (!Number.isFinite(id) || id < ID_WORKSTATION || id >= ID_CONTROLLER) {
      if (node.node_category === 'workstation' && !node.node_type) {
        const model = String(node.model || '').toLowerCase();
        return {
          ...node,
          node_type: model.includes('non deltav') || model.includes('non-deltav') || model.includes('non dv')
            ? 'Non-DV Node'
            : 'Workstation',
        };
      }
      return node;
    }

    const type = String(node.node_type || '').trim();
    const model = String(node.model || '').toLowerCase();
    if (!type) {
      return {
        ...node,
        node_type: model.includes('non deltav') || model.includes('non-deltav') || model.includes('non dv')
          ? 'Non-DV Node'
          : 'Workstation',
      };
    }
    if (
      type.toLowerCase().includes('non-dv') ||
      model.includes('non deltav') ||
      model.includes('non-deltav')
    ) {
      return { ...node, node_type: 'Non-DV Node' };
    }
    return node;
  });
}

function isControllerNode(n) {
  // A computer id (1,000,000 to 1,999,999) is never a controller, even if its saved type says so.
  const nodeId = Number(n.id);
  if (Number.isFinite(nodeId) && nodeId >= ID_WORKSTATION && nodeId < ID_CONTROLLER) return false;
  return (
    ['Controller', 'CIOC', 'CSLS', 'DeltaV EIOC', 'SIS'].includes(n.node_type) ||
    (n.node_name || '').toLowerCase().includes('csls') ||
    (n.node_name || '').toLowerCase().includes('charms logic solver') ||
    (n.node_name || '').toLowerCase().includes('smart logic solver') ||
    (n.model || '').toLowerCase().includes('csls') ||
    (n.model || '').toLowerCase().includes('logic solver')
  );
}

function isWorkstationNode(n) {
  if (isControllerNode(n)) return false;
  if (n.node_type === 'Smart Network Devices') return false;
  if (WORKSTATION_TYPES.includes(n.node_type)) return true;
  if (n.node_category === 'workstation' || n.node_category === 'legacy') return true;
  const id = Number(n.id);
  if (Number.isFinite(id) && id >= ID_WORKSTATION && id < ID_CONTROLLER) return true;
  const model = String(n.model || '').toLowerCase();
  return model.includes('non deltav') || model.includes('non-deltav') || model.includes('non dv') || model.includes('workstation');
}

export default function NodeMaintenance({ sessionId, customerId, isCompleted }) {
  const [nodes, setNodes] = useState([]);
  const [maintenanceData, setMaintenanceData] = useState({});
  const [loading, setLoading] = useState(true);
  const { message, showMessage, dismiss: dismissMessage } = useFlashMessage(3000);
  const [searchTerm, setSearchTerm] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveTimeout, setSaveTimeout] = useState(null);
  const [showCustomController, setShowCustomController] = useState(false);
  const [showCustomComputer, setShowCustomComputer] = useState(false);
  const [showCustomSwitch, setShowCustomSwitch] = useState(false);
  const [customNode, setCustomNode] = useState({ node_name: '', node_type: '', model: '', serial: '' });
  const [removedNodes, setRemovedNodes] = useState([]);
  const [showRemoved, setShowRemoved] = useState(false);
  const [restorePickController, setRestorePickController] = useState('');
  const [restorePickComputer, setRestorePickComputer] = useState('');
  const [restorePickSwitch, setRestorePickSwitch] = useState('');
  const latestMaintRef = useRef({});
  const maintSaveGenRef = useRef(0);
  const maintSaveChainRef = useRef(Promise.resolve());
  const maintDirtyRef = useRef(false);
  const performSaveRef = useRef(null);
  const saveState = useSaveStatus(() => performSaveRef.current && performSaveRef.current());

  useEffect(() => {
    loadData();
  }, [sessionId, customerId]);

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === 'hidden' && maintDirtyRef.current && performSaveRef.current) {
        performSaveRef.current();
      }
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      if (!maintDirtyRef.current || !sessionId) return;
      const snapshot = latestMaintRef.current;
      if (!snapshot || !Object.keys(snapshot).length) return;
      fetch(`/api/sessions/${sessionId}/node-maintenance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(snapshot),
      }).catch(() => {});
    };
  }, [sessionId]);

  const loadRemovedNodes = async () => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/removed-nodes`, { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setRemovedNodes(Array.isArray(data) ? data : []);
      }
    } catch (e) {
      console.error('Error loading removed nodes:', e);
    }
  };

  const loadData = async () => {
    try {
      let maintenanceMap = {};
      // Load maintenance data first (we need it to show rows for old PMs with no snapshot)
      const maintenanceResponse = await fetch(`/api/sessions/${sessionId}/node-maintenance`);
      if (maintenanceResponse.ok) {
        const data = await maintenanceResponse.json();
        if (typeof data === 'object' && !Array.isArray(data)) {
          maintenanceMap = Object.fromEntries(
            Object.entries(data).map(([key, value]) => [String(key), value])
          );
          setMaintenanceData(maintenanceMap);
        } else if (Array.isArray(data)) {
          data.forEach((item) => {
            maintenanceMap[String(item.node_id)] = item;
          });
          setMaintenanceData(maintenanceMap);
        } else {
          setMaintenanceData({});
        }
        if (!maintDirtyRef.current) latestMaintRef.current = maintenanceMap;
      }

      // Load nodes (for completed sessions this returns snapshot; if empty, fall back to current nodes so we can show maintenance data)
      let nodesArray = [];
      const nodesResponse = await fetch(`/api/customers/${customerId}/nodes?sessionId=${sessionId}`);
      if (nodesResponse.ok) {
        const nodesData = await nodesResponse.json();
        nodesArray = Array.isArray(nodesData) ? nodesData : [];
      }
      let filtered = nodesArray.filter((n) => !n.node_name?.endsWith('-partner'));
      filtered = normalizeSessionNodeTypes(filtered);
      filtered = filtered.map((n) => {
        const m = maintenanceMap[String(n.id)] ?? maintenanceMap[n.id];
        if (
          m?.node_name &&
          (!n.node_name || String(n.node_name).startsWith('Node '))
        ) {
          return {
            ...n,
            node_name: m.node_name,
            node_type: m.node_type || n.node_type,
          };
        }
        return n;
      });
      filtered = filtered.filter((n) => {
        const name = String(n.node_name || '').trim();
        return name && !/^Node \d+$/i.test(name);
      });
      setNodes(filtered);
      await loadRemovedNodes();
    } catch (error) {
      console.error('Error loading:', error);
    } finally {
      setLoading(false);
    }
  };

  const autoSave = (nodeId, field, value, debounce = false) => {
    if (isCompleted) return;

    const existing = latestMaintRef.current[nodeId] || maintenanceData[nodeId] || {};
    const updatedNodeData = {
      has_io_errors: true,
      ...existing,
      [field]: value,
    };
    const allMaintenanceData = {
      ...latestMaintRef.current,
      [nodeId]: updatedNodeData,
    };
    latestMaintRef.current = allMaintenanceData;
    maintDirtyRef.current = true;
    setMaintenanceData(allMaintenanceData);

    if (debounce) {
      if (saveTimeout) clearTimeout(saveTimeout);
      const timeout = setTimeout(() => {
        performSave();
      }, 400);
      setSaveTimeout(timeout);
      return;
    }

    if (saveTimeout) clearTimeout(saveTimeout);
    performSave();
  };

  /** Attach display names so synced tablets can show controllers without full registry. */
  const enrichMaintenancePayload = (dataToSave) => {
    const nodeById = new Map(nodes.map((n) => [String(n.id), n]));
    const out = {};
    for (const [key, val] of Object.entries(dataToSave || {})) {
      const node = nodeById.get(String(key));
      out[key] = {
        ...val,
        ...(node?.node_name
          ? { node_name: node.node_name, node_type: node.node_type || 'Controller' }
          : {}),
      };
    }
    return out;
  };

  const performSave = () => {
    const gen = ++maintSaveGenRef.current;
    maintSaveChainRef.current = maintSaveChainRef.current.then(async () => {
      if (gen !== maintSaveGenRef.current) return;
      const snapshot = latestMaintRef.current;
      setSaving(true);
      saveState.begin();
      try {
        const response = await fetch(`/api/sessions/${sessionId}/node-maintenance`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(enrichMaintenancePayload(snapshot)),
        });
        if (response.ok) {
          if (gen === maintSaveGenRef.current) {
            maintDirtyRef.current = false;
            saveState.succeed();
          }
        } else if (response.status === 401) {
          saveState.fail(new Error('You were signed out. Sign in again, then tap Retry.'));
        } else {
          let detail = '';
          try {
            const body = await response.json();
            detail = body.error || body.message || '';
          } catch (_) { /* not JSON */ }
          console.error('Save failed:', response.status, detail);
          saveState.fail(new Error(detail || `The server answered ${response.status}.`));
        }
      } catch (error) {
        console.error('Auto-save error:', error);
        saveState.fail(new Error('The tablet app is not responding. Your changes are still on screen.'));
      } finally {
        setSaving(false);
      }
    });
    return maintSaveChainRef.current;
  };
  performSaveRef.current = () => {
    if (!maintDirtyRef.current) return Promise.resolve();
    return performSave();
  };

  const bulkFieldApplicableControllers = (field) =>
    filteredControllers.filter(
      (controller) =>
        !(field === 'redundancy_checked' && getControllerType(controller).supportsRedundancy === false)
    );

  const allMaintenanceFieldChecked = (items, field) =>
    items.length > 0 && items.every((item) => maintenanceData[item.id]?.[field] === true);

  // Bulk action functions (click again to clear all in the filtered table)
  const bulkCheckControllers = async (field) => {
    if (isCompleted) return;

    const targets = bulkFieldApplicableControllers(field);
    const nextValue = !allMaintenanceFieldChecked(targets, field);

    // Create completely new object to force re-render
    const updatedData = {};
    // Copy all existing data
    Object.keys(maintenanceData).forEach(key => {
      updatedData[key] = { ...maintenanceData[key] };
    });
    
    // Update all filtered controllers
    for (const controller of targets) {
      if (!updatedData[controller.id]) {
        updatedData[controller.id] = {};
      }
      updatedData[controller.id][field] = nextValue;
    }
    
    // Force state update
    latestMaintRef.current = updatedData;
    maintDirtyRef.current = true;
    setMaintenanceData(updatedData);
    
    // Save ALL maintenance data to backend (backend expects complete data)
    console.log('💾 Saving bulk action:', field, 'for', filteredControllers.length, 'controllers');
    try {
      const response = await fetch(`/api/sessions/${sessionId}/node-maintenance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(enrichMaintenancePayload(updatedData)),
      });
      
      if (response.ok) {
        console.log('✅ Bulk save successful!');
      } else {
        const errorText = await response.text();
        console.error('Bulk save failed:', response.status, errorText);
        showMessage('Save failed. Check console for details.', 'error');
      }
    } catch (err) {
      console.error('Bulk save error:', err);
      showMessage('Save failed. Check console for details.', 'error');
    }
    
    soundSystem.playSuccess();
    showMessage(
      nextValue
        ? `All controllers ${field.replace(/_/g, ' ')} checked!`
        : `All controllers ${field.replace(/_/g, ' ')} cleared.`,
      'success'
    );
  };

  const bulkCheckComputers = async (field) => {
    if (isCompleted) return;

    const nextValue = !allMaintenanceFieldChecked(filteredComputers, field);

    // Create completely new object to force re-render
    const updatedData = {};
    // Copy all existing data
    Object.keys(maintenanceData).forEach(key => {
      updatedData[key] = { ...maintenanceData[key] };
    });
    
    // Update all filtered computers
    for (const computer of filteredComputers) {
      if (!updatedData[computer.id]) {
        updatedData[computer.id] = {};
      }
      updatedData[computer.id][field] = nextValue;
    }
    
    // Force state update
    latestMaintRef.current = updatedData;
    maintDirtyRef.current = true;
    setMaintenanceData(updatedData);
    
    // Save ALL maintenance data to backend (backend expects complete data)
    console.log('💾 Saving bulk action:', field, 'for', filteredComputers.length, 'computers');
    try {
      const response = await fetch(`/api/sessions/${sessionId}/node-maintenance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(enrichMaintenancePayload(updatedData)),
      });
      
      if (response.ok) {
        console.log('✅ Bulk save successful!');
      } else {
        const errorText = await response.text();
        console.error('Bulk save failed:', response.status, errorText);
        showMessage('Save failed. Check console for details.', 'error');
      }
    } catch (err) {
      console.error('Bulk save error:', err);
      showMessage('Save failed. Check console for details.', 'error');
    }
    
    soundSystem.playSuccess();
    showMessage(
      nextValue
        ? `All computers ${field.replace(/_/g, ' ')} checked!`
        : `All computers ${field.replace(/_/g, ' ')} cleared.`,
      'success'
    );
  };

  const bulkCheckSwitches = async (field) => {
    if (isCompleted) return;

    const nextValue = !allMaintenanceFieldChecked(filteredSwitches, field);
    const updatedData = { ...maintenanceData };
    for (const switchNode of filteredSwitches) {
      if (!updatedData[switchNode.id]) updatedData[switchNode.id] = {};
      updatedData[switchNode.id][field] = nextValue;
    }
    latestMaintRef.current = updatedData;
    maintDirtyRef.current = true;
    setMaintenanceData(updatedData);
    await performSave(updatedData);
    soundSystem.playSuccess();
    showMessage(
      nextValue
        ? `All switches ${field.replace(/_/g, ' ')} checked!`
        : `All switches ${field.replace(/_/g, ' ')} cleared.`,
      'success'
    );
  };

  const getControllerType = (node) => {
    const model = (node.model || '').toLowerCase();
    const nodeType = (node.node_type || '').toLowerCase();
    const nodeName = (node.node_name || '').toLowerCase();

    const isRio = model.includes('ve4021') ||
      model.includes('zone 2 remote') ||
      model.includes('remote i/o') ||
      model.includes('remote io') ||
      nodeType.includes('zone 2 remote') ||
      nodeType.includes('remote i/o');
    if (isRio) {
      return { displayType: node.model || 'RIU', perfType: 'free_time', min: 1, max: 100, supportsRedundancy: false };
    }

    // Free Time first pass: MD Plus and plain MD controllers → Free Time
    // (MD is DeltaV's primary controller but runs at 100% free-time scale)
    if (nodeType.startsWith('md') || model.startsWith('md') ||
        nodeType.includes('md plus') || model.includes('md plus')) {
      return { displayType: node.model || node.node_type, perfType: 'free_time', min: 1, max: 100, supportsRedundancy: true };
    }

    // Perf Index controllers: S-Series, CSLS, SIS, PK, EIOC, MQ, CIOC 2
    // CIOC 2 is a specific card type distinct from generic CIOC (which is free-time)
    if (nodeType.startsWith('se') || nodeType.startsWith('sz') || nodeType.startsWith('sx') ||
        nodeType.startsWith('sq') || nodeType.startsWith('mq') || nodeType.includes('csls') ||
        nodeType.includes('charms logic solver') || nodeType.includes('smart logic solver') ||
        nodeType.includes('pk') || nodeType.includes('eioc') || nodeType.includes('sis') ||
        nodeType.includes('cioc 2') || nodeType.includes('cioc2') ||
        (nodeType.includes('kl') && nodeType.includes('ba1')) ||
        nodeName.includes('csls') || nodeName.includes('charms logic solver') || nodeName.includes('eioc') ||
        model.includes('mq') || model.includes('pk') || model.includes('sq') ||
        model.includes('sz') || model.includes('sx') ||
        model.includes('csls') || model.includes('logic solver') ||
        model.includes('sis') || model.includes('pk controller') ||
        model.includes('cioc 2') || model.includes('cioc2')) {
      return { displayType: node.model || node.node_type, perfType: 'perf_index', min: 1, max: 5, supportsRedundancy: true };
    }

    // Free Time controllers: VE*, MX*, SD Plus, generic CIOC (Charm I/O Card)
    if (nodeType.startsWith('ve') || nodeType.startsWith('mx') ||
        nodeType.includes('sd plus') || nodeType.includes('cioc') ||
        model.includes('mx') || model.includes('ve') ||
        model.includes('sd plus') || model.includes('cioc')) {
      return { displayType: node.model || node.node_type, perfType: 'free_time', min: 1, max: 100, supportsRedundancy: true };
    }

    // Custom/unknown nodes default to free_time
    return { displayType: node.model || node.node_type, perfType: 'free_time', min: 1, max: 100, supportsRedundancy: true };
  };

  const getPerfConfig = (perfType) => {
    if (perfType === 'perf_index') return { label: 'Perf Index', min: 1, max: 5 };
    return { label: 'Free Time', min: 1, max: 100 };
  };

  const getMaintenanceForNode = (nodeId) =>
    maintenanceData[nodeId] ?? maintenanceData[String(nodeId)] ?? {};

  const removeSessionNode = async (node) => {
    const nodeId = typeof node === 'object' ? node.id : node;
    const nodeName = typeof node === 'object' ? node.node_name : null;
    const nodeType = typeof node === 'object' ? node.node_type : null;
    if (!(await confirmDialog({
      title: 'Remove equipment from this PM?',
      message: `${nodeName || 'This equipment'} will be hidden from this session. You can restore it from "Removed equipment".`,
      confirmLabel: 'Remove',
      danger: true,
    }))) {
      return;
    }

    try {
      const qs = new URLSearchParams();
      if (nodeName) qs.set('node_name', nodeName);
      if (nodeType) qs.set('node_type', nodeType);
      const q = qs.toString() ? `?${qs.toString()}` : '';
      const response = await fetch(`/api/sessions/${sessionId}/session-node/${nodeId}${q}`, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (response.ok) {
        const nameKey = String(nodeName || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '');
        setNodes((prev) =>
          prev.filter((n) => {
            if (String(n.id) === String(nodeId)) return false;
            if (!nameKey) return true;
            const nKey = String(n.node_name || '')
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '');
            return nKey !== nameKey;
          })
        );
        setMaintenanceData((prev) => {
          const updated = { ...prev };
          delete updated[nodeId];
          delete updated[String(nodeId)];
          return updated;
        });
        await loadRemovedNodes();
        soundSystem.playSuccess();
        showMessage('Equipment removed from session', 'success');
      } else {
        const errorData = await response.json();
        showMessage(errorData.error || 'Failed to remove equipment', 'error');
      }
    } catch (error) {
      console.error('Error removing session node:', error);
      showMessage('Error removing equipment', 'error');
    }
  };

  const restoreSessionNode = async (removed) => {
    if (!removed?.node_id && removed?.node_id !== 0) {
      showMessage('Select equipment to restore', 'error');
      return;
    }
    try {
      const response = await fetch(
        `/api/sessions/${sessionId}/session-node/${removed.node_id}/restore`,
        { method: 'POST', credentials: 'include' }
      );
      if (response.ok) {
        soundSystem.playSuccess();
        showMessage(`Restored ${removed.node_name || 'equipment'} to session`, 'success');
        setRestorePickController('');
        setRestorePickComputer('');
        setRestorePickSwitch('');
        setShowCustomController(false);
        setShowCustomComputer(false);
        setShowCustomSwitch(false);
        await loadData();
        await loadRemovedNodes();
      } else {
        const errorData = await response.json();
        showMessage(errorData.error || 'Failed to restore equipment', 'error');
      }
    } catch (error) {
      console.error('Error restoring session node:', error);
      showMessage('Error restoring equipment', 'error');
    }
  };

  const restoreByPick = async (pickValue) => {
    if (!pickValue) {
      showMessage('Select a removed node to restore', 'error');
      return;
    }
    const removed = removedNodes.find((r) => String(r.node_id) === String(pickValue));
    if (!removed) {
      showMessage('Removed node not found', 'error');
      return;
    }
    await restoreSessionNode(removed);
  };

  const addCustomNode = async (nodeType) => {
    if (!customNode.node_name.trim()) {
      showMessage('Please enter a node name', 'error');
      return;
    }

    if (WORKSTATION_TYPES.includes(nodeType)) {
      if (!CUSTOM_WORKSTATION_MODEL_LIST.includes(customNode.model)) {
        showMessage('Choose either Deltav Workstation or Non deltav workstation', 'error');
        return;
      }
    }

    try {
      const response = await fetch(`/api/sessions/${sessionId}/custom-node`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          ...customNode,
          node_type: nodeType,
          customer_id: customerId
        }),
      });

      if (response.ok) {
        const newNode = await response.json();
        
        // Add the node to the list
        setNodes([...nodes, newNode]);
        
        // Reload maintenance data to get the new entry with is_custom_node flag
        const maintenanceResponse = await fetch(`/api/sessions/${sessionId}/node-maintenance`, {
          credentials: 'include'
        });
        if (maintenanceResponse.ok) {
          const data = await maintenanceResponse.json();
          setMaintenanceData(data);
        }
        
        setCustomNode({ node_name: '', node_type: '', model: '', serial: '' });
        setShowCustomController(false);
        setShowCustomComputer(false);
        setShowCustomSwitch(false);
        soundSystem.playSuccess();
        showMessage('Custom node added successfully!', 'success');
      } else {
        const errorData = await response.json();
        showMessage(errorData.error || 'Failed to add custom node', 'error');
      }
    } catch (error) {
      console.error('Error adding custom node:', error);
      showMessage('Error adding custom node', 'error');
    }
  };

  // Separate equipment types
  const controllers = nodes.filter(isControllerNode);
  const computers = nodes.filter(isWorkstationNode);
  const switches = nodes.filter((n) => n.node_type === 'Smart Network Devices');

  const removedControllers = removedNodes.filter((r) =>
    isControllerNode({
      node_name: r.node_name,
      node_type: r.node_type || 'Controller',
      model: '',
    })
  );
  const removedComputers = removedNodes.filter((r) =>
    isWorkstationNode({
      node_name: r.node_name,
      node_type: r.node_type || 'Workstation',
      model: '',
      id: r.node_id,
    })
  );
  const removedSwitches = removedNodes.filter(
    (r) => (r.node_type || '') === 'Smart Network Devices'
  );

  const filteredControllers = controllers.filter((c) =>
    c.node_name.toLowerCase().includes(searchTerm.toLowerCase())
  );
  const filteredComputers = computers.filter((c) =>
    c.node_name.toLowerCase().includes(searchTerm.toLowerCase())
  );
  const filteredSwitches = switches.filter((s) =>
    s.node_name.toLowerCase().includes(searchTerm.toLowerCase())
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="spinner h-12 w-12"></div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex justify-between items-center py-3">
        <div>
          <h3 className="text-2xl font-bold text-gray-100">Equipment Maintenance Checklist</h3>
        </div>
        {!isCompleted && <SaveStatus {...saveState} onRetry={saveState.retryNow} />}
      </div>
      {!isCompleted && saveState.status === 'error' && (
        <div className="fixed bottom-6 left-4 right-4 z-40 flex justify-center sm:left-auto sm:right-8">
          <SaveStatus {...saveState} onRetry={saveState.retryNow} />
        </div>
      )}

      {/* Message */}
      <FlashMessage message={message} onDismiss={dismissMessage} />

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

      {nodes.length === 0 && isCompleted ? (
        <div className="card">
          <div className="card-body text-center py-12">
            <div className="text-6xl mb-4">🖥️</div>
            <p className="text-gray-400">No equipment found. Import nodes from customer profile.</p>
          </div>
        </div>
      ) : (
        <>
          {/* Controllers Table */}
          {(filteredControllers.length > 0 || !isCompleted) && (
            <div className="bg-gray-800 rounded-lg border border-gray-700 shadow-xl">
              <div className="flex justify-between items-center px-4 py-3 border-b border-gray-700">
                <h4 className="text-lg font-semibold text-gray-100">Controllers ({filteredControllers.length})</h4>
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
                    onClick={() => bulkCheckControllers('has_io_errors')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                    title="Mark all controllers as having I/O errors (Diagnostics checklist)"
                  >
                    All: Has errors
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
              <div className="overflow-auto" style={{ maxHeight: '70vh' }}>
                <table className="relative w-full text-sm border-collapse">
                  <thead>
                    <tr>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Controller</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Type</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Serial</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Performance</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">DV HF</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Redundancy</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Cold Restart</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Errors</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Notes/Reason</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-green-400 bg-gray-700">Done</th>
                      {!isCompleted && <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-700">
                    {filteredControllers.map((controller) => {
                      const maint = getMaintenanceForNode(controller.id);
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
                            {(() => {
                              const activePerfType = maint.performance_type || typeInfo.perfType;
                              const cfg = getPerfConfig(activePerfType);
                              return (
                                <div className="flex flex-col gap-1">
                                  <select
                                    value={activePerfType}
                                    onChange={(e) => {
                                      const newType = e.target.value;
                                      autoSave(controller.id, 'performance_type', newType);
                                      autoSave(controller.id, 'performance_value', '');
                                    }}
                                    disabled={isCompleted}
                                    className="w-full px-1 py-0.5 text-xs bg-gray-700 border border-gray-600 rounded text-gray-300"
                                  >
                                    <option value="free_time">Free Time</option>
                                    <option value="perf_index">Perf Index</option>
                                  </select>
                                  <input
                                    type="number"
                                    min={cfg.min}
                                    max={cfg.max}
                                    value={maint.performance_value ?? maint.free_time ?? ''}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      const val = raw === '' ? '' : parseInt(raw, 10);
                                      autoSave(controller.id, 'performance_type', activePerfType, true);
                                      autoSave(controller.id, 'performance_value', Number.isNaN(val) ? '' : val, true);
                                    }}
                                    onBlur={(e) => {
                                      const raw = e.target.value;
                                      const val = raw === '' ? '' : parseInt(raw, 10);
                                      autoSave(controller.id, 'performance_type', activePerfType);
                                      autoSave(controller.id, 'performance_value', Number.isNaN(val) ? '' : val);
                                    }}
                                    disabled={isCompleted}
                                    className="w-16 px-2 py-1 text-center bg-gray-700 border border-gray-600 rounded text-gray-200 text-sm"
                                    placeholder={`${cfg.min}-${cfg.max}`}
                                  />
                                </div>
                              );
                            })()}
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.hf_updated || false}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[controller.id]) updated[controller.id] = {};
                                updated[controller.id].hf_updated = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(controller.id, 'hf_updated', e.target.checked);
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            {typeInfo.supportsRedundancy === false ? (
                              <span className="text-xs text-gray-500" title="RIO — not redundant-capable">N/A</span>
                            ) : (
                              <input
                                type="checkbox"
                                checked={maint.redundancy_checked || false}
                                onChange={(e) => {
                                  const updated = { ...maintenanceData };
                                  if (!updated[controller.id]) updated[controller.id] = {};
                                  updated[controller.id].redundancy_checked = e.target.checked;
                                  setMaintenanceData(updated);
                                  autoSave(controller.id, 'redundancy_checked', e.target.checked);
                                }}
                                disabled={isCompleted}
                                className="touch-check"
                              />
                            )}
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.cold_restart_checked || false}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[controller.id]) updated[controller.id] = {};
                                updated[controller.id].cold_restart_checked = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(controller.id, 'cold_restart_checked', e.target.checked);
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            {(() => {
                              const hasIoErrors = maint.has_io_errors !== false && maint.has_io_errors !== 0;

                              return (
                                <input
                                  type="checkbox"
                                  checked={!!hasIoErrors}
                                  onChange={(e) => {
                                    const hasIo = e.target.checked;
                                    const updated = { ...maintenanceData };
                                    if (!updated[controller.id]) updated[controller.id] = {};
                                    updated[controller.id].has_io_errors = hasIo;
                                    setMaintenanceData(updated);
                                    autoSave(controller.id, 'has_io_errors', hasIo);
                                  }}
                                  disabled={isCompleted}
                                  className="touch-check"
                                />
                              );
                            })()}
                          </td>
                          <td className="px-3 py-2">
                            <input
                              type="text"
                              placeholder="Add notes/reason..."
                              value={maint.notes || ''}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[controller.id]) updated[controller.id] = {};
                                updated[controller.id].notes = e.target.value;
                                setMaintenanceData(updated);
                              }}
                              onBlur={(e) => autoSave(controller.id, 'notes', e.target.value, true)}
                              disabled={isCompleted}
                              className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded text-gray-200 text-xs"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.completed || false}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[controller.id]) updated[controller.id] = {};
                                updated[controller.id].completed = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(controller.id, 'completed', e.target.checked);
                                if (e.target.checked) soundSystem.playSuccess();
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          {!isCompleted && (
                            <td className="px-3 py-2 text-center">
                              <button
                                onClick={() => removeSessionNode(controller)}
                                className="text-red-400 hover:text-red-300 text-xs"
                                title="Remove from session"
                              >
                                🗑️
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {!isCompleted && (
                <div className="card-footer">
                  {!showCustomController ? (
                    <button
                      onClick={() => setShowCustomController(true)}
                      className="btn btn-secondary btn-sm"
                    >
                      + Add Controller
                    </button>
                  ) : (
                    <div className="bg-gray-700 p-4 rounded-lg space-y-4">
                      {removedControllers.length > 0 && (
                        <div>
                          <h5 className="text-sm font-semibold text-gray-200 mb-2">
                            Restore removed controller
                          </h5>
                          <div className="flex flex-wrap gap-2 items-center">
                            <select
                              value={restorePickController}
                              onChange={(e) => setRestorePickController(e.target.value)}
                              className="form-select text-sm flex-1 min-w-[12rem]"
                            >
                              <option value="">Select removed controller…</option>
                              {removedControllers.map((r) => (
                                <option key={r.node_id} value={String(r.node_id)}>
                                  {r.node_name}
                                  {r.node_type ? ` (${r.node_type})` : ''}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              onClick={() => restoreByPick(restorePickController)}
                              className="btn btn-success btn-sm"
                              disabled={!restorePickController}
                            >
                              Restore
                            </button>
                          </div>
                        </div>
                      )}
                      <div>
                        <h5 className="text-sm font-semibold text-gray-200 mb-3">
                          {removedControllers.length > 0 ? 'Or add custom controller' : 'Add custom controller'}
                        </h5>
                        <div className="grid grid-cols-2 gap-3">
                          <input
                            type="text"
                            placeholder="Controller Name *"
                            value={customNode.node_name}
                            onChange={(e) => setCustomNode({...customNode, node_name: e.target.value})}
                            className="form-input text-sm"
                          />
                          <input
                            type="text"
                            placeholder="Model"
                            value={customNode.model}
                            onChange={(e) => setCustomNode({...customNode, model: e.target.value})}
                            className="form-input text-sm"
                          />
                          <input
                            type="text"
                            placeholder="Serial Number"
                            value={customNode.serial}
                            onChange={(e) => setCustomNode({...customNode, serial: e.target.value})}
                            className="form-input text-sm"
                          />
                        </div>
                        <div className="flex gap-2 mt-3">
                          <button
                            onClick={() => addCustomNode('Controller')}
                            className="btn btn-success btn-sm"
                          >
                            Add Custom
                          </button>
                          <button
                            onClick={() => {
                              setShowCustomController(false);
                              setRestorePickController('');
                              setCustomNode({ node_name: '', node_type: '', model: '', serial: '' });
                            }}
                            className="btn btn-secondary btn-sm"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Computers Table */}
          {(filteredComputers.length > 0 || !isCompleted) && (
            <div className="bg-gray-800 rounded-lg border border-gray-700 shadow-xl">
              <div className="flex justify-between items-center px-4 py-3 border-b border-gray-700">
                <h4 className="text-lg font-semibold text-gray-100">Computers & Workstations ({filteredComputers.length})</h4>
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
              <div className="overflow-auto" style={{ maxHeight: '70vh' }}>
                <table className="relative w-full text-sm border-collapse">
                  <thead>
                    <tr>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Computer</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Type</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Model</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">DV HF</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">OS Update</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">McAfee</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">HDD Replaced</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Notes/Reason</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-green-400 bg-gray-700">Done</th>
                      {!isCompleted && <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-700">
                    {filteredComputers.map((computer) => {
                      const maint = getMaintenanceForNode(computer.id);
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
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[computer.id]) updated[computer.id] = {};
                                updated[computer.id].dv_checked = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(computer.id, 'dv_checked', e.target.checked);
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.os_checked || false}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[computer.id]) updated[computer.id] = {};
                                updated[computer.id].os_checked = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(computer.id, 'os_checked', e.target.checked);
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.macafee_checked || false}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[computer.id]) updated[computer.id] = {};
                                updated[computer.id].macafee_checked = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(computer.id, 'macafee_checked', e.target.checked);
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <div className="flex flex-col items-center gap-1">
                              <input
                                type="checkbox"
                                checked={maint.hdd_replaced || false}
                                onChange={(e) => {
                                  const updated = { ...maintenanceData };
                                  if (!updated[computer.id]) updated[computer.id] = {};
                                  updated[computer.id].hdd_replaced = e.target.checked;
                                  setMaintenanceData(updated);
                                  autoSave(computer.id, 'hdd_replaced', e.target.checked);
                                }}
                                disabled={isCompleted}
                                className="touch-check"
                              />
                              {maint.hdd_replaced && customerId && (
                                <Link
                                  to={`/customer/${customerId}?tab=parts&node=${computer.id}`}
                                  className="text-[10px] text-orange-400 hover:text-orange-300 underline whitespace-nowrap"
                                  title="Open Dell parts request on customer profile"
                                >
                                  Request
                                </Link>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2">
                            <input
                              type="text"
                              placeholder="Add notes/reason..."
                              value={maint.notes || ''}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[computer.id]) updated[computer.id] = {};
                                updated[computer.id].notes = e.target.value;
                                setMaintenanceData(updated);
                              }}
                              onBlur={(e) => autoSave(computer.id, 'notes', e.target.value, true)}
                              disabled={isCompleted}
                              className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded text-gray-200 text-xs"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.completed || false}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[computer.id]) updated[computer.id] = {};
                                updated[computer.id].completed = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(computer.id, 'completed', e.target.checked);
                                if (e.target.checked) soundSystem.playSuccess();
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          {!isCompleted && (
                            <td className="px-3 py-2 text-center">
                              <button
                                onClick={() => removeSessionNode(computer)}
                                className="text-red-400 hover:text-red-300 text-xs"
                                title="Remove from session"
                              >
                                🗑️
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {!isCompleted && (
                <div className="card-footer">
                  {!showCustomComputer ? (
                    <button
                      onClick={() => {
                        setShowCustomComputer(true);
                        setCustomNode({
                          node_name: '',
                          node_type: 'Local Operator',
                          model: CUSTOM_WORKSTATION_MODEL.DELTAV,
                          serial: '',
                        });
                      }}
                      className="btn btn-secondary btn-sm"
                    >
                      + Add Workstation
                    </button>
                  ) : (
                    <div className="rounded-lg border border-[#3d3d5c] bg-[#252542] p-4 ring-1 ring-[#3d3d5c]/80 space-y-4">
                      {removedComputers.length > 0 && (
                        <div>
                          <h5 className="mb-2 text-sm font-semibold text-gray-100">
                            Restore removed workstation
                          </h5>
                          <div className="flex flex-wrap gap-2 items-center">
                            <select
                              value={restorePickComputer}
                              onChange={(e) => setRestorePickComputer(e.target.value)}
                              className="form-select text-sm flex-1 min-w-[12rem]"
                            >
                              <option value="">Select removed workstation…</option>
                              {removedComputers.map((r) => (
                                <option key={r.node_id} value={String(r.node_id)}>
                                  {r.node_name}
                                  {r.node_type ? ` (${r.node_type})` : ''}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              onClick={() => restoreByPick(restorePickComputer)}
                              className="btn btn-success btn-sm"
                              disabled={!restorePickComputer}
                            >
                              Restore
                            </button>
                          </div>
                        </div>
                      )}
                      <div>
                        <h5 className="mb-3 text-sm font-semibold text-gray-100">
                          {removedComputers.length > 0 ? 'Or add custom workstation' : 'Add custom workstation'}
                        </h5>
                        <div className="grid grid-cols-2 gap-3">
                          <input
                            type="text"
                            placeholder="Workstation Name *"
                            value={customNode.node_name}
                            onChange={(e) => setCustomNode({ ...customNode, node_name: e.target.value })}
                            className="form-input text-sm"
                          />
                          <select
                            value={customNode.node_type || 'Local Operator'}
                            onChange={(e) => setCustomNode({ ...customNode, node_type: e.target.value })}
                            className="form-select text-sm"
                          >
                            {[
                              'Local Operator',
                              'Local Application',
                              'Local Professional Plus',
                              'Local Pro',
                              'VRTX Chassis (Virtual)',
                              'Host (Virtual)',
                              'File Witness (Virtual)',
                              'Non-DV Node',
                            ].map((t) => (
                              <option key={t} value={t}>
                                {t}
                              </option>
                            ))}
                          </select>
                          <div className="col-span-2">
                            <p className="form-label mb-1.5 text-xs uppercase tracking-wide text-gray-400">Workstation model</p>
                            <div className="flex gap-2 rounded-lg border border-[#3d3d5c] bg-[#1b1b2f] p-1">
                              <button
                                type="button"
                                onClick={() => setCustomNode({ ...customNode, model: CUSTOM_WORKSTATION_MODEL.DELTAV })}
                                className={`flex-1 rounded-md px-3 py-2.5 text-sm font-semibold transition-all ${
                                  customNode.model === CUSTOM_WORKSTATION_MODEL.DELTAV
                                    ? 'bg-blue-600 text-white shadow-md shadow-blue-600/40 ring-2 ring-blue-400/50'
                                    : 'text-gray-400 hover:bg-[#252542] hover:text-gray-100'
                                }`}
                              >
                                Deltav Workstation
                              </button>
                              <button
                                type="button"
                                onClick={() => setCustomNode({ ...customNode, model: CUSTOM_WORKSTATION_MODEL.NON_DELTAV })}
                                className={`flex-1 rounded-md px-3 py-2.5 text-sm font-semibold transition-all ${
                                  customNode.model === CUSTOM_WORKSTATION_MODEL.NON_DELTAV
                                    ? 'bg-blue-600 text-white shadow-md shadow-blue-600/40 ring-2 ring-blue-400/50'
                                    : 'text-gray-400 hover:bg-[#252542] hover:text-gray-100'
                                }`}
                              >
                                Non deltav workstation
                              </button>
                            </div>
                          </div>
                        </div>
                        <div className="mt-3 flex gap-2">
                          <button
                            onClick={() => addCustomNode(customNode.node_type || 'Local Operator')}
                            className="btn btn-success btn-sm"
                          >
                            Add Custom
                          </button>
                          <button
                            onClick={() => {
                              setShowCustomComputer(false);
                              setRestorePickComputer('');
                              setCustomNode({ node_name: '', node_type: '', model: '', serial: '' });
                            }}
                            className="btn btn-secondary btn-sm"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Switches Table */}
          {(filteredSwitches.length > 0 || !isCompleted) && (
            <div className="bg-gray-800 rounded-lg border border-gray-700 shadow-xl">
              <div className="flex justify-between items-center px-4 py-3 border-b border-gray-700">
                <h4 className="text-lg font-semibold text-gray-100">Network Switches ({filteredSwitches.length})</h4>
                <div className="flex gap-2">
                  <button
                    onClick={() => bulkCheckSwitches('firmware_updated_checked')}
                    disabled={isCompleted}
                    className="btn btn-secondary btn-sm text-xs"
                  >
                    All Version
                  </button>
                  <button
                    onClick={() => bulkCheckSwitches('completed')}
                    disabled={isCompleted}
                    className="btn btn-success btn-sm text-xs"
                  >
                    All Done
                  </button>
                </div>
              </div>
              <div className="overflow-auto" style={{ maxHeight: '70vh' }}>
                <table className="relative w-full text-sm border-collapse">
                  <thead>
                    <tr>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Name</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Model</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Software Rev</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Hardware Rev</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Serial Number</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Version Updated</th>
                      <th className="sticky top-0 px-3 py-2 text-left text-xs text-gray-300 bg-gray-700">Notes/Reason</th>
                      <th className="sticky top-0 px-3 py-2 text-center text-xs text-green-400 bg-gray-700">Done</th>
                      {!isCompleted && <th className="sticky top-0 px-3 py-2 text-center text-xs text-gray-300 bg-gray-700">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-700">
                    {filteredSwitches.map((switchNode) => {
                      const maint = getMaintenanceForNode(switchNode.id);
                      const isDone = maint.completed;
                      
                      return (
                        <tr key={switchNode.id} className={isDone ? 'bg-green-900/20' : 'bg-gray-800 hover:bg-gray-700/50'}>
                          <td className="px-3 py-2 text-gray-200 font-medium">{switchNode.node_name}</td>
                          <td className="px-3 py-2 text-gray-400 text-xs">{switchNode.model || 'N/A'}</td>
                          <td className="px-3 py-2 text-gray-400 text-xs">{switchNode.firmware || 'N/A'}</td>
                          <td className="px-3 py-2 text-gray-400 text-xs">{switchNode.version || 'N/A'}</td>
                          <td className="px-3 py-2 text-gray-400 text-xs">{switchNode.serial || 'N/A'}</td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.firmware_updated_checked || false}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[switchNode.id]) updated[switchNode.id] = {};
                                updated[switchNode.id].firmware_updated_checked = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(switchNode.id, 'firmware_updated_checked', e.target.checked);
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          <td className="px-3 py-2">
                            <input
                              type="text"
                              placeholder="Add notes/reason..."
                              value={maint.notes || ''}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[switchNode.id]) updated[switchNode.id] = {};
                                updated[switchNode.id].notes = e.target.value;
                                setMaintenanceData(updated);
                              }}
                              onBlur={(e) => autoSave(switchNode.id, 'notes', e.target.value, true)}
                              disabled={isCompleted}
                              className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded text-gray-200 text-xs"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={maint.completed || false}
                              onChange={(e) => {
                                const updated = { ...maintenanceData };
                                if (!updated[switchNode.id]) updated[switchNode.id] = {};
                                updated[switchNode.id].completed = e.target.checked;
                                setMaintenanceData(updated);
                                autoSave(switchNode.id, 'completed', e.target.checked);
                                if (e.target.checked) soundSystem.playSuccess();
                              }}
                              disabled={isCompleted}
                              className="touch-check"
                            />
                          </td>
                          {!isCompleted && (
                            <td className="px-3 py-2 text-center">
                              <button
                                onClick={() => removeSessionNode(switchNode)}
                                className="text-red-400 hover:text-red-300 text-xs"
                                title="Remove from session"
                              >
                                🗑️
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {!isCompleted && (
                <div className="card-footer">
                  {!showCustomSwitch ? (
                    <button
                      onClick={() => setShowCustomSwitch(true)}
                      className="btn btn-secondary btn-sm"
                    >
                      + Add Switch
                    </button>
                  ) : (
                    <div className="bg-gray-700 p-4 rounded-lg space-y-4">
                      {removedSwitches.length > 0 && (
                        <div>
                          <h5 className="text-sm font-semibold text-gray-200 mb-2">
                            Restore removed switch
                          </h5>
                          <div className="flex flex-wrap gap-2 items-center">
                            <select
                              value={restorePickSwitch}
                              onChange={(e) => setRestorePickSwitch(e.target.value)}
                              className="form-select text-sm flex-1 min-w-[12rem]"
                            >
                              <option value="">Select removed switch…</option>
                              {removedSwitches.map((r) => (
                                <option key={r.node_id} value={String(r.node_id)}>
                                  {r.node_name}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              onClick={() => restoreByPick(restorePickSwitch)}
                              className="btn btn-success btn-sm"
                              disabled={!restorePickSwitch}
                            >
                              Restore
                            </button>
                          </div>
                        </div>
                      )}
                      <div>
                        <h5 className="text-sm font-semibold text-gray-200 mb-3">
                          {removedSwitches.length > 0 ? 'Or add custom switch' : 'Add custom network switch'}
                        </h5>
                        <div className="grid grid-cols-2 gap-3">
                          <input
                            type="text"
                            placeholder="Switch Name *"
                            value={customNode.node_name}
                            onChange={(e) => setCustomNode({...customNode, node_name: e.target.value})}
                            className="form-input text-sm"
                          />
                          <input
                            type="text"
                            placeholder="Serial Number"
                            value={customNode.serial}
                            onChange={(e) => setCustomNode({...customNode, serial: e.target.value})}
                            className="form-input text-sm"
                          />
                        </div>
                        <div className="flex gap-2 mt-3">
                          <button
                            onClick={() => addCustomNode('Smart Network Devices')}
                            className="btn btn-success btn-sm"
                          >
                            Add Custom
                          </button>
                          <button
                            onClick={() => {
                              setShowCustomSwitch(false);
                              setRestorePickSwitch('');
                              setCustomNode({ node_name: '', node_type: '', model: '', serial: '' });
                            }}
                            className="btn btn-secondary btn-sm"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {removedNodes.length > 0 && (
            <div className="card mt-4">
              <div className="card-header flex items-center justify-between">
                <h4 className="text-sm font-semibold text-gray-200">
                  Removed from this session ({removedNodes.length})
                </h4>
                <button
                  type="button"
                  onClick={() => setShowRemoved((v) => !v)}
                  className="btn btn-secondary btn-sm"
                >
                  {showRemoved ? 'Hide' : 'Show / Restore'}
                </button>
              </div>
              {showRemoved && (
                <div className="overflow-auto p-3" style={{ maxHeight: '40vh' }}>
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-xs text-gray-400">
                        <th className="px-2 py-1 text-left">Name</th>
                        <th className="px-2 py-1 text-left">Type</th>
                        <th className="px-2 py-1 text-center">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-700">
                      {removedNodes.map((r) => (
                        <tr key={`${r.node_id}-${r.node_name}`} className="bg-gray-800/60">
                          <td className="px-2 py-2 text-gray-200">{r.node_name}</td>
                          <td className="px-2 py-2 text-gray-400 text-xs">{r.node_type || '—'}</td>
                          <td className="px-2 py-2 text-center">
                            {!isCompleted ? (
                              <button
                                type="button"
                                onClick={() => restoreSessionNode(r)}
                                className="btn btn-success btn-sm text-xs"
                              >
                                Restore
                              </button>
                            ) : (
                              <span className="text-xs text-gray-500">Locked</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
