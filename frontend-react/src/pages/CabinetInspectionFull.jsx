import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import Layout from '../components/Layout';
import FlashMessage from '../components/FlashMessage';
import api, { errorMessage } from '../services/api';
import useFlash from '../hooks/useFlash';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import soundSystem from '../utils/sounds';
import { downloadBlob, safeFilename, today } from '../utils/download';
import { isRedundant } from '../utils/nodes';

const AUTOSAVE_DELAY_MS = 1500;

const ALL_SECTIONS = ['info', 'controllers', 'workstations', 'power_supplies', 'distribution', 'network', 'inspection', 'comments'];

const INSPECTION_KEYS = [
  'cabinet_fans',
  'controller_leds',
  'io_status',
  'network_status',
  'temperatures',
  'is_clean',
  'clean_filter_installed',
  'ground_inspection',
];

const EMPTY_INSPECTION = Object.fromEntries(INSPECTION_KEYS.map((k) => [k, '']));

const CONTROLLER_TYPES = ['Controller', 'CIOC', 'CSLS', 'SZ Controller', 'Charms Smart Logic Solver', 'DeltaV EIOC', 'SIS'];

const draftKey = (cabinetId) => `cabinet-pm-draft-cabinet-${cabinetId}`;

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function asObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Build the editable form from GET /api/cabinets/:id. */
function formFromCabinet(cabinetData) {
  // UI-01: the server already returns `inspection` as an object; fall back to
  // parsing the raw `inspection_data` column only if it is missing.
  const inspection = asObject(cabinetData.inspection) || asObject(cabinetData.inspection_data) || {};
  return {
    cabinet_name: cabinetData.cabinet_name || '',
    cabinet_date: cabinetData.cabinet_date || '',
    location_id: cabinetData.location_id == null ? '' : String(cabinetData.location_id),
    cabinet_type: cabinetData.cabinet_type || 'cabinet',
    status: cabinetData.status || 'active',
    controllers: asArray(cabinetData.controllers),
    workstations: asArray(cabinetData.workstations),
    power_supplies: asArray(cabinetData.power_supplies),
    distribution_blocks: asArray(cabinetData.distribution_blocks),
    diodes: asArray(cabinetData.diodes),
    network_equipment: asArray(cabinetData.network_equipment),
    inspection: { ...EMPTY_INSPECTION, ...inspection },
    comments: cabinetData.comments ?? inspection.comments ?? '',
  };
}

/** Payload for PUT /api/cabinets/:id. Only the fields the editor owns. */
function payloadFromForm(form) {
  return {
    cabinet_name: form.cabinet_name,
    cabinet_date: form.cabinet_date,
    cabinet_type: form.cabinet_type,
    status: form.status,
    location_id: form.location_id === '' ? null : form.location_id,
    controllers: form.controllers,
    workstations: form.workstations,
    power_supplies: form.power_supplies,
    distribution_blocks: form.distribution_blocks,
    diodes: form.diodes,
    network_equipment: form.network_equipment,
    // Comments are stored both top-level and inside inspection (where the
    // PDF and the legacy UI read them).
    inspection: { ...form.inspection, comments: form.comments },
    comments: form.comments,
  };
}

function assignedNodeIds(form) {
  const ids = new Set();
  [...form.controllers, ...form.workstations].forEach((item) => {
    if (item && item.node_id !== '' && item.node_id != null) ids.add(String(item.node_id));
  });
  return ids;
}

const newItemId = () => Date.now() + Math.floor(Math.random() * 1000);

export default function CabinetInspectionFull() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [loadState, setLoadState] = useState('loading'); // loading | loaded | notfound | error
  const [loadError, setLoadError] = useState(null);
  const [session, setSession] = useState(null);
  const [customer, setCustomer] = useState(null);
  const [message, showMessage, dismissMessage] = useFlash();

  // Available nodes for assignment
  const [availableControllers, setAvailableControllers] = useState([]);
  const [locations, setLocations] = useState([]);

  // Collapsed sections state
  const [collapsed, setCollapsed] = useState({});

  // Controller selection modal
  const [showControllerModal, setShowControllerModal] = useState(false);
  const [currentControllerIndex, setCurrentControllerIndex] = useState(null);
  const [selectedControllerId, setSelectedControllerId] = useState(null);
  const [controllerSearchTerm, setControllerSearchTerm] = useState('');
  const [controllerFilter, setControllerFilter] = useState('all');

  // Form state. formRef always holds the latest value so that saves never
  // send a stale snapshot captured by an old closure.
  const [formData, setFormDataState] = useState(() => formFromCabinet({}));
  const formRef = useRef(formData);
  const loadedRef = useRef(false); // true only after the initial load succeeded
  const readOnlyRef = useRef(false);
  const versionRef = useRef(0); // bumped on every edit
  const savedVersionRef = useRef(0); // version of the last successful save
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState({ status: 'idle', error: null }); // idle | saving | error
  const [draft, setDraft] = useState(null); // unsaved local draft found at load time

  // Save queue: at most one request in flight; further requests coalesce and
  // the next run sends the latest state.
  const saveLoopRef = useRef(null);
  const saveWantedRef = useRef(false);
  const autosaveTimerRef = useRef(null);
  // Node assignment bookkeeping (UI-18): nodes we believe are assigned to
  // this cabinet, and nodes we (re)assigned during this visit.
  const knownAssignedRef = useRef(new Set());
  const confirmedAssignedRef = useRef(new Set());
  const nodeIndexRef = useRef(new Map());

  const readOnly = session?.status === 'completed';

  const markDirtyFromVersion = useCallback(() => {
    setDirty(versionRef.current !== savedVersionRef.current);
  }, []);

  const doSave = useCallback(
    async (snapshot) => {
      await api.updateCabinet(id, payloadFromForm(snapshot));

      // Apply node assignment changes after the cabinet itself is saved.
      const wanted = assignedNodeIds(snapshot);
      const failures = [];
      for (const nodeId of wanted) {
        if (confirmedAssignedRef.current.has(nodeId)) continue;
        try {
          await api.assignNode(nodeId, id);
          confirmedAssignedRef.current.add(nodeId);
          knownAssignedRef.current.add(nodeId);
        } catch (error) {
          failures.push(`assign node ${nodeId}: ${errorMessage(error)}`);
        }
      }
      for (const nodeId of [...knownAssignedRef.current]) {
        if (wanted.has(nodeId)) continue;
        const node = nodeIndexRef.current.get(nodeId);
        // Don't steal a node that has since been assigned to another cabinet.
        if (node && node.assigned_cabinet_id && String(node.assigned_cabinet_id) !== String(id)) {
          knownAssignedRef.current.delete(nodeId);
          continue;
        }
        try {
          await api.unassignNode(nodeId);
          knownAssignedRef.current.delete(nodeId);
          confirmedAssignedRef.current.delete(nodeId);
        } catch (error) {
          failures.push(`unassign node ${nodeId}: ${errorMessage(error)}`);
        }
      }
      if (failures.length) {
        throw new Error(`Cabinet saved, but node assignment failed (${failures.join('; ')})`);
      }
    },
    [id]
  );

  /**
   * Save the latest form state. Resolves when everything requested so far is
   * saved; rejects with the error if a save failed.
   */
  const requestSave = useCallback(() => {
    clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = null;
    if (!loadedRef.current) return Promise.reject(new Error('Cabinet not loaded yet - nothing was saved'));
    if (readOnlyRef.current) return Promise.reject(new Error('Cannot save changes - PM session is completed'));
    saveWantedRef.current = true;
    if (saveLoopRef.current) return saveLoopRef.current;

    const loop = (async () => {
      setSaveState({ status: 'saving', error: null });
      try {
        while (saveWantedRef.current) {
          saveWantedRef.current = false;
          const version = versionRef.current;
          const snapshot = formRef.current;
          if (!snapshot.cabinet_name.trim()) {
            throw new Error('Cabinet name is required');
          }
          await doSave(snapshot);
          savedVersionRef.current = Math.max(savedVersionRef.current, version);
          if (savedVersionRef.current === versionRef.current) {
            localStorage.removeItem(draftKey(id));
          }
        }
        setSaveState({ status: 'idle', error: null });
      } catch (error) {
        saveWantedRef.current = false;
        setSaveState({ status: 'error', error: errorMessage(error, 'Save failed') });
        throw error;
      } finally {
        saveLoopRef.current = null;
        markDirtyFromVersion();
      }
    })();
    saveLoopRef.current = loop;
    return loop;
  }, [doSave, id, markDirtyFromVersion]);

  const scheduleAutosave = useCallback(() => {
    clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      requestSave().catch((error) => console.error('Autosave failed:', error));
    }, AUTOSAVE_DELAY_MS);
  }, [requestSave]);

  /** Apply an edit (object or updater fn) to the latest form state. */
  const setFormData = useCallback(
    (updater) => {
      if (!loadedRef.current || readOnlyRef.current) return;
      const next = typeof updater === 'function' ? updater(formRef.current) : updater;
      formRef.current = next;
      versionRef.current += 1;
      setFormDataState(next);
      setDirty(true);
      try {
        localStorage.setItem(draftKey(id), JSON.stringify({ savedAt: new Date().toISOString(), form: next }));
      } catch {
        // ignore storage errors; the server save is what matters
      }
      scheduleAutosave();
    },
    [id, scheduleAutosave]
  );

  const loadCabinetData = useCallback(async () => {
    loadedRef.current = false;
    setLoadState('loading');
    setLoadError(null);
    let cabinetData;
    try {
      cabinetData = await api.getCabinet(id);
    } catch (error) {
      if (error.status === 404) {
        setLoadState('notfound');
      } else {
        setLoadError(errorMessage(error, 'Error loading cabinet data'));
        setLoadState('error');
      }
      return;
    }
    if (!cabinetData || typeof cabinetData !== 'object' || !cabinetData.id) {
      setLoadState('notfound');
      return;
    }

    const form = formFromCabinet(cabinetData);
    formRef.current = form;
    versionRef.current = 0;
    savedVersionRef.current = 0;
    setFormDataState(form);
    setDirty(false);
    knownAssignedRef.current = assignedNodeIds(form);
    confirmedAssignedRef.current = new Set();

    // Local draft left by an earlier visit (e.g. login expired before save)?
    try {
      const raw = localStorage.getItem(draftKey(id));
      if (raw) {
        const stored = JSON.parse(raw);
        if (stored?.form && JSON.stringify(payloadFromForm(stored.form)) !== JSON.stringify(payloadFromForm(form))) {
          setDraft(stored);
        } else {
          localStorage.removeItem(draftKey(id));
        }
      }
    } catch {
      localStorage.removeItem(draftKey(id));
    }

    let sessionData = null;
    if (cabinetData.pm_session_id) {
      try {
        sessionData = await api.getSession(cabinetData.pm_session_id);
        setSession(sessionData);
        setLocations(Array.isArray(sessionData.locations) ? sessionData.locations : []);
      } catch (error) {
        showMessage(`Could not load the PM session: ${errorMessage(error)}`, 'error');
      }
    }
    readOnlyRef.current = sessionData?.status === 'completed';
    loadedRef.current = true;
    setLoadState('loaded');

    if (sessionData?.customer_id) {
      try {
        const [customerData, nodesData] = await Promise.all([
          api.getCustomer(sessionData.customer_id),
          api.getNodes(sessionData.customer_id),
        ]);
        setCustomer(customerData);
        const nodes = Array.isArray(nodesData) ? nodesData : [];
        nodeIndexRef.current = new Map(nodes.map((n) => [String(n.id), n]));
        // EXCLUDE "-partner" controllers - only show primary controllers
        const controllers = nodes
          .filter((n) => CONTROLLER_TYPES.includes(n.node_type) && !String(n.node_name || '').endsWith('-partner'))
          .map((c) => {
            const partnerName = `${c.node_name}-partner`;
            const hasPartner = nodes.some((n) => n.node_name === partnerName);
            return { ...c, is_redundant: hasPartner || isRedundant(c), partner_name: hasPartner ? partnerName : null };
          });
        setAvailableControllers(controllers);
      } catch (error) {
        showMessage(`Could not load customer nodes: ${errorMessage(error)}`, 'error');
      }
    }
  }, [id, showMessage]);

  useEffect(() => {
    loadCabinetData();
  }, [loadCabinetData]);

  // Stop a pending autosave timer when leaving; the guard below flushes it.
  useEffect(() => () => clearTimeout(autosaveTimerRef.current), []);

  const hasPendingWork = dirty || saveState.status === 'saving';
  const flushBeforeLeave = useCallback(() => (hasPendingWork ? requestSave() : Promise.resolve()), [hasPendingWork, requestSave]);
  useUnsavedChangesGuard(hasPendingWork && !readOnly, {
    message: 'This cabinet has changes that could not be saved. Leave anyway? (A local draft is kept on this tablet.)',
    flush: flushBeforeLeave,
  });

  const restoreDraft = () => {
    if (!draft) return;
    const restored = draft.form;
    setDraft(null);
    setFormData(() => ({ ...formFromCabinet({}), ...restored }));
    showMessage('Unsaved changes restored. They will be saved automatically.', 'info');
  };

  const discardDraft = () => {
    localStorage.removeItem(draftKey(id));
    setDraft(null);
  };

  const toggleSection = (section) => {
    setCollapsed((prev) => ({ ...prev, [section]: !prev[section] }));
  };

  const updateFormData = (field, value) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
  };

  const updateInspection = (field, value) => {
    setFormData((prev) => ({ ...prev, inspection: { ...prev.inspection, [field]: value } }));
  };

  /** Immutable update of one item in one of the list fields. */
  const updateItem = (listKey, index, patch) => {
    setFormData((prev) => ({
      ...prev,
      [listKey]: prev[listKey].map((item, i) => (i === index ? { ...item, ...patch } : item)),
    }));
  };

  const addItem = (listKey, item) => {
    setFormData((prev) => ({ ...prev, [listKey]: [...prev[listKey], item] }));
  };

  /** UI-28: confirm, then remove locally; the save applies it. */
  const removeItem = (listKey, index, label) => {
    if (!window.confirm(`Remove ${label}? Its readings and notes will be deleted when the cabinet is saved.`)) return;
    setFormData((prev) => ({ ...prev, [listKey]: prev[listKey].filter((_, i) => i !== index) }));
  };

  // Voltage validation specs
  const voltageSpecs = {
    line_neutral: { min: 100, max: 130, unit: 'V' },
    line_ground: { min: 100, max: 130, unit: 'V' },
    neutral_ground: { min: 0, max: 1000, unit: 'mV' },
    '24VDC': { min: 21.6, max: 26.4, unit: 'V' },
    '12VDC': { min: 10.8, max: 13.2, unit: 'V' },
  };

  const validateVoltage = (value, type, voltageType = null) => {
    const numValue = parseFloat(value);
    if (isNaN(numValue)) return null;

    let spec = voltageSpecs[type];
    if (type === 'dc_reading' && voltageType) {
      spec = voltageSpecs[voltageType];
    }

    if (!spec) return null;

    if (numValue < spec.min || numValue > spec.max) {
      return { valid: false, message: `Out of spec (${spec.min}-${spec.max} ${spec.unit})` };
    }
    return { valid: true, message: `In spec (${spec.min}-${spec.max} ${spec.unit})` };
  };

  // Add item functions
  const addPowerSupply = () =>
    addItem('power_supplies', {
      id: newItemId(),
      voltage_type: '24VDC',
      line_neutral: '',
      line_ground: '',
      neutral_ground: '',
      dc_reading: '',
      status: '',
      comments: '',
    });

  const removePowerSupply = (index) => removeItem('power_supplies', index, `Power Supply ${index + 1}`);

  const addDistributionBlock = () =>
    addItem('distribution_blocks', { id: newItemId(), type: '', condition: '', comments: '' });

  const removeDistributionBlock = (index) => removeItem('distribution_blocks', index, 'this distribution block');

  const addDiode = () =>
    setFormData((prev) => ({
      ...prev,
      diodes: [
        ...prev.diodes,
        { id: newItemId(), diode_name: `Diode ${prev.diodes.length + 1}`, voltage_type: '24VDC', dc_reading: '' },
      ],
    }));

  const removeDiode = (index) =>
    removeItem('diodes', index, formRef.current.diodes[index]?.diode_name || `Diode ${index + 1}`);

  const addNetworkEquipment = () =>
    addItem('network_equipment', {
      id: newItemId(),
      node_id: '',
      node_name: '',
      equipment_type: '',
      model_number: '',
      port_count: '',
      serial: '',
      condition: '',
      comments: '',
    });

  const removeNetworkEquipment = (index) => removeItem('network_equipment', index, `Equipment ${index + 1}`);

  const removeWorkstation = (index) =>
    removeItem('workstations', index, formRef.current.workstations[index]?.node_name || `Workstation ${index + 1}`);

  const addController = () =>
    addItem('controllers', {
      id: newItemId(),
      node_id: '',
      node_name: '',
      controller_type: '',
      model: '',
      serial: '',
      firmware: '',
      status: '',
      notes: '',
      is_redundant: false,
    });

  // UI-18: remove locally only (no immediate unassign + reload that threw away
  // other edits); the save unassigns the node.
  const removeController = (index) =>
    removeItem('controllers', index, formRef.current.controllers[index]?.node_name || `Controller ${index + 1}`);

  const openControllerModal = (index) => {
    setCurrentControllerIndex(index);
    setSelectedControllerId(null);
    setControllerSearchTerm('');
    setControllerFilter('all');
    setShowControllerModal(true);
  };

  const selectControllerFromModal = () => {
    if (selectedControllerId === null || currentControllerIndex === null) return;

    const selectedController = availableControllers.find((c) => c.id === selectedControllerId);
    if (!selectedController) return;

    updateItem('controllers', currentControllerIndex, {
      node_id: selectedController.id,
      node_name: selectedController.node_name,
      controller_type: selectedController.node_type,
      model: selectedController.model,
      serial: selectedController.serial,
      firmware: selectedController.firmware,
      is_redundant: selectedController.is_redundant,
    });
    setShowControllerModal(false);
    setCurrentControllerIndex(null);
    setSelectedControllerId(null);
  };

  const search = controllerSearchTerm.toLowerCase();
  const filteredControllersForModal = availableControllers.filter((c) => {
    const matchesSearch =
      String(c.node_name || '').toLowerCase().includes(search) ||
      String(c.model || '').toLowerCase().includes(search) ||
      String(c.serial || '').toLowerCase().includes(search);

    const matchesFilter =
      controllerFilter === 'all' ||
      (controllerFilter === 'available' && !c.assigned_cabinet_id) ||
      (controllerFilter === 'used' && c.assigned_cabinet_id);

    return matchesSearch && matchesFilter;
  });

  const handleSave = async () => {
    if (readOnly) {
      showMessage('Cannot save changes - PM session is completed', 'error');
      return false;
    }
    try {
      await requestSave();
      soundSystem.playSuccess();
      showMessage('Cabinet inspection saved successfully', 'success');
      return true;
    } catch (error) {
      soundSystem.playError();
      showMessage(`Error saving cabinet: ${errorMessage(error)}`, 'error');
      return false;
    }
  };

  const handleGeneratePDF = async () => {
    // Save first so the PDF shows what is on screen.
    if (!readOnly && (dirty || saveState.status !== 'idle')) {
      const saved = await handleSave();
      if (!saved) return;
    }
    try {
      showMessage('🔄 Generating PDF... Please wait', 'info', { persist: true });
      const { blob, filename } = await api.generateCabinetPDF(id);
      downloadBlob(blob, filename || `cabinet-pm-${safeFilename(formData.cabinet_name, 'cabinet')}-${today()}.pdf`);
      soundSystem.playSuccess();
      showMessage('✅ PDF generated and downloaded successfully!', 'success');
    } catch (error) {
      soundSystem.playError();
      showMessage(`Error generating PDF: ${errorMessage(error)}`, 'error');
    }
  };

  // Calculate section status
  const getSectionStatus = (section) => {
    switch (section) {
      case 'info':
        return formData.cabinet_name.trim() && formData.cabinet_date
          ? { text: 'Complete', class: 'complete' }
          : { text: 'Missing name/date', class: 'partial' };
      case 'power_supplies':
        return formData.power_supplies.length > 0
          ? { text: `${formData.power_supplies.length} Supplies`, class: 'complete' }
          : { text: 'Empty', class: 'empty' };
      case 'controllers':
        return formData.controllers.length > 0
          ? { text: `${formData.controllers.length} Controllers`, class: 'complete' }
          : { text: 'Empty', class: 'empty' };
      case 'workstations':
        return formData.workstations.length > 0
          ? { text: `${formData.workstations.length} Workstations`, class: 'complete' }
          : { text: 'Empty', class: 'empty' };
      case 'distribution': {
        const total = formData.distribution_blocks.length + formData.diodes.length;
        return total > 0 ? { text: `${total} Items`, class: 'complete' } : { text: 'Empty', class: 'empty' };
      }
      case 'network':
        return formData.network_equipment.length > 0
          ? { text: `${formData.network_equipment.length} Equipment`, class: 'complete' }
          : { text: 'Empty', class: 'empty' };
      case 'inspection': {
        const done = INSPECTION_KEYS.filter((k) => formData.inspection[k]).length;
        if (done === INSPECTION_KEYS.length) return { text: 'Complete', class: 'complete' };
        if (done > 0) return { text: `${done}/${INSPECTION_KEYS.length} Items`, class: 'partial' };
        return { text: 'Empty', class: 'empty' };
      }
      case 'comments':
        return formData.comments?.trim()
          ? { text: 'Has Comments', class: 'complete' }
          : { text: 'Empty', class: 'empty' };
      default:
        return { text: 'Empty', class: 'empty' };
    }
  };

  const renderSectionHeader = ({ title, section, onAdd, addLabel, icon = '' }) => {
    const status = getSectionStatus(section);
    return (
      <div className="card-header flex justify-between items-center">
        <div className="flex items-center gap-3">
          <h2 className="text-xl font-semibold text-gray-100">
            {icon} {title}
          </h2>
          <span
            className={`text-xs px-3 py-1 rounded-full font-medium ${
              status.class === 'complete'
                ? 'bg-green-900 text-green-200 border border-green-700'
                : status.class === 'partial'
                ? 'bg-yellow-900 text-yellow-200 border border-yellow-700'
                : 'bg-gray-700 text-gray-400 border border-gray-600'
            }`}
          >
            {status.text}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {onAdd && !readOnly && (
            <button type="button" onClick={onAdd} className="btn btn-secondary btn-sm text-xs">
              {addLabel || '➕ Add'}
            </button>
          )}
          <button
            type="button"
            onClick={() => toggleSection(section)}
            className="text-2xl text-gray-400 hover:text-gray-200 w-8"
          >
            {collapsed[section] ? '➕' : '➖'}
          </button>
        </div>
      </div>
    );
  };

  const saveIndicator = readOnly ? null : saveState.status === 'saving' ? (
    <span className="badge badge-blue" data-testid="save-indicator" data-state="saving">💾 Saving…</span>
  ) : saveState.status === 'error' ? (
    <span className="badge badge-red" data-testid="save-indicator" data-state="error" title={saveState.error}>
      ❌ Not saved: {saveState.error}
    </span>
  ) : dirty ? (
    <span className="badge badge-yellow" data-testid="save-indicator" data-state="dirty">✏️ Unsaved changes</span>
  ) : (
    <span className="badge badge-green" data-testid="save-indicator" data-state="saved">✅ All changes saved</span>
  );

  if (loadState === 'loading') {
    return (
      <Layout>
        <div className="flex items-center justify-center h-64">
          <div className="spinner h-12 w-12"></div>
        </div>
      </Layout>
    );
  }

  if (loadState !== 'loaded') {
    return (
      <Layout>
        <div className="text-center py-12">
          <div className="text-5xl mb-4">{loadState === 'notfound' ? '🔍' : '⚠️'}</div>
          <p className="text-gray-300 text-lg mb-2">
            {loadState === 'notfound' ? 'Cabinet not found' : 'Could not load this cabinet'}
          </p>
          {loadError && <p className="text-red-300 mb-4">{loadError}</p>}
          <div className="flex gap-3 justify-center">
            {loadState === 'error' && (
              <button onClick={loadCabinetData} className="btn btn-primary mt-4">
                Retry
              </button>
            )}
            <Link to="/sessions" className="btn btn-secondary mt-4">
              Back to PM Sessions
            </Link>
          </div>
        </div>
      </Layout>
    );
  }

  const isCabinet = formData.cabinet_type === 'cabinet';
  const isRack = formData.cabinet_type === 'rack';

  return (
    <Layout>
      {/* Breadcrumb */}
      <div className="mb-6 text-sm text-gray-400">
        {customer && (
          <>
            <Link to="/customers" className="hover:text-gray-200">
              Customers
            </Link>
            <span className="mx-2">›</span>
            <Link to={`/customer/${customer.id}`} className="hover:text-gray-200">
              {customer.name}
            </Link>
            <span className="mx-2">›</span>
          </>
        )}
        {session && (
          <>
            <Link to={`/session/${session.id}`} className="hover:text-gray-200">
              {session.session_name}
            </Link>
            <span className="mx-2">›</span>
          </>
        )}
        <span className="text-gray-200">{formData.cabinet_name || 'Cabinet'}</span>
      </div>

      {/* Header */}
      <div className="flex justify-between items-start mb-8 animate-fadeIn">
        <div>
          <h1 className="text-4xl font-bold gradient-text mb-2">
            🗄️ {formData.cabinet_name || 'Cabinet Inspection'}
          </h1>
          {formData.cabinet_date && (
            <p className="text-gray-400">{new Date(formData.cabinet_date).toLocaleDateString()}</p>
          )}
          {session?.status === 'completed' && (
            <span className="badge badge-green mt-2">✅ Session Completed (Read-Only)</span>
          )}
        </div>
        <div className="flex flex-col items-end gap-2">
          <div className="flex gap-2 flex-wrap justify-end">
            <button
              onClick={() => {
                setCollapsed({});
                showMessage('All sections expanded', 'info');
              }}
              className="btn btn-secondary text-sm"
            >
              📖 Expand All
            </button>
            <button
              onClick={() => {
                setCollapsed(Object.fromEntries(ALL_SECTIONS.map((key) => [key, true])));
                showMessage('All sections collapsed', 'info');
              }}
              className="btn btn-secondary text-sm"
            >
              📕 Collapse All
            </button>
            <button onClick={handleGeneratePDF} className="btn btn-warning">
              📄 PDF
            </button>
            <button
              onClick={handleSave}
              disabled={saveState.status === 'saving' || readOnly}
              className="btn btn-success"
            >
              {saveState.status === 'saving' ? '💾 Saving...' : '💾 Save'}
            </button>
            <button
              onClick={() => (session ? navigate(`/session/${session.id}`) : navigate('/sessions'))}
              className="btn btn-secondary"
            >
              ← Back
            </button>
          </div>
          {saveIndicator}
        </div>
      </div>

      <FlashMessage message={message} onDismiss={dismissMessage} />

      {draft && !readOnly && (
        <div className="mb-6 px-4 py-3 rounded-lg bg-yellow-900/50 text-yellow-100 border border-yellow-500" role="alert" data-testid="draft-banner">
          <p className="mb-2">
            Unsaved changes to this cabinet from {new Date(draft.savedAt).toLocaleString()} were found on this tablet
            (for example the login expired before they were saved).
          </p>
          <div className="flex gap-2">
            <button type="button" className="btn btn-warning btn-sm" onClick={restoreDraft}>
              Restore my changes
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={discardDraft}>
              Discard
            </button>
          </div>
        </div>
      )}

      <form id="cabinet-form" className="space-y-6">
        {/* Cabinet Information */}
        <div className="card">
          {renderSectionHeader({ title: 'Cabinet Information', section: 'info', icon: 'ℹ️' })}
          {!collapsed.info && (
            <div className="card-body">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <div>
                  <label className="form-label">Cabinet Name *</label>
                  <input
                    type="text"
                    value={formData.cabinet_name}
                    onChange={(e) => updateFormData('cabinet_name', e.target.value)}
                    className="form-input"
                    required
                  />
                </div>
                <div>
                  <label className="form-label">Date *</label>
                  <input
                    type="date"
                    value={formData.cabinet_date}
                    onChange={(e) => updateFormData('cabinet_date', e.target.value)}
                    className="form-input"
                    required
                  />
                </div>
                <div>
                  <label className="form-label">Location</label>
                  <select
                    value={formData.location_id}
                    onChange={(e) => updateFormData('location_id', e.target.value)}
                    className="form-select"
                  >
                    <option value="">Unassigned</option>
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.location_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="form-label">Type</label>
                  <select
                    value={formData.cabinet_type}
                    onChange={(e) => updateFormData('cabinet_type', e.target.value)}
                    className="form-select"
                  >
                    <option value="cabinet">Cabinet</option>
                    <option value="rack">Rack</option>
                  </select>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Controllers Section (Cabinets only) */}
        {isCabinet && (
          <div className="card">
            {renderSectionHeader({ title: 'Controllers', section: 'controllers', onAdd: addController, addLabel: '➕ Add Controller', icon: '🎛️' })}
            {!collapsed.controllers && (
              <div className="card-body">
                {formData.controllers.length === 0 ? (
                  <p className="text-gray-400 text-sm">No controllers added yet.</p>
                ) : (
                  <div className="space-y-4">
                    {formData.controllers.map((controller, index) => (
                      <div key={controller.id || index} className="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
                        <div className="flex justify-between items-start mb-3">
                          <h4 className="text-gray-200 font-medium">Controller {index + 1}</h4>
                          <button
                            type="button"
                            onClick={() => removeController(index)}
                            className="text-red-400 hover:text-red-300"
                          >
                            🗑️
                          </button>
                        </div>
                        <div className="space-y-4">
                          <div>
                            <label className="form-label">Controller</label>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => openControllerModal(index)}
                                className={`flex-1 btn ${
                                  controller.node_id ? 'btn-success' : 'btn-secondary'
                                } text-left justify-start`}
                              >
                                {controller.node_id
                                  ? `[${controller.controller_type || 'Controller'}] ${controller.node_name}`
                                  : 'Select Controller'}
                              </button>
                              {controller.node_id && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateItem('controllers', index, {
                                      node_id: '',
                                      node_name: '',
                                      model: '',
                                      serial: '',
                                      firmware: '',
                                      is_redundant: false,
                                    })
                                  }
                                  className="btn btn-secondary"
                                >
                                  Clear
                                </button>
                              )}
                            </div>
                          </div>
                          
                          {/* Controller Details (shown when assigned) */}
                          {controller.node_id && (
                            <div className="bg-blue-900/30 border border-blue-500 rounded-lg p-3">
                              <div className="space-y-2 text-sm">
                                <div className="flex justify-between">
                                  <span className="text-gray-400">Model:</span>
                                  <span className="text-blue-300 font-medium">{controller.model || 'Unknown'}</span>
                                </div>
                                <div className="flex justify-between">
                                  <span className="text-gray-400">Serial:</span>
                                  <span className="text-blue-300 font-medium">{controller.serial || 'No Serial'}</span>
                                </div>
                                <div className="flex justify-between">
                                  <span className="text-gray-400">Firmware:</span>
                                  <span className="text-blue-300 font-medium">{controller.firmware || 'Unknown'}</span>
                                </div>
                                {controller.is_redundant && (
                                  <div className="flex justify-between">
                                    <span className="text-gray-400">Redundancy:</span>
                                    <span className="badge badge-green text-xs">✅ Redundant</span>
                                  </div>
                                )}
                              </div>
                            </div>
                          )}

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                              <label className="form-label">Status</label>
                              <select
                                value={controller.status || ''}
                                onChange={(e) => {
                                  updateItem('controllers', index, { status: e.target.value });
                                }}
                                className="form-select"
                              >
                                <option value="">Select...</option>
                                <option value="pass">✅ PASS</option>
                                <option value="fail">❌ FAIL</option>
                                <option value="na">➖ N/A</option>
                              </select>
                            </div>
                            <div>
                              <label className="form-label">Notes</label>
                              <textarea
                                value={controller.notes || ''}
                                onChange={(e) => {
                                  updateItem('controllers', index, { notes: e.target.value });
                                }}
                                rows="2"
                                className="form-textarea"
                                placeholder="Additional notes about this controller"
                              ></textarea>
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {availableControllers.length === 0 && (
                  <div className="bg-blue-900/30 border border-blue-500 rounded-lg p-4 mt-4">
                    <p className="text-blue-200 text-sm">
                      💡 No available controller nodes found. Add nodes in the customer profile to assign them here.
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Power Supplies */}
        <div className="card">
          {renderSectionHeader({ title: 'Power Supplies', section: 'power_supplies', onAdd: addPowerSupply, addLabel: '➕ Add Power Supply', icon: '⚡' })}
          {!collapsed.power_supplies && (
            <div className="card-body">
              {formData.power_supplies.length === 0 ? (
                <p className="text-gray-400 text-sm">No power supplies added yet.</p>
              ) : (
                <div className="space-y-4">
                  {formData.power_supplies.map((ps, index) => (
                    <div key={ps.id || index} className="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
                      <div className="flex justify-between items-start mb-3">
                        <h4 className="text-gray-200 font-medium">Power Supply {index + 1}</h4>
                        <button
                          type="button"
                          onClick={() => removePowerSupply(index)}
                          className="text-red-400 hover:text-red-300"
                        >
                          🗑️
                        </button>
                      </div>
                      <div className="space-y-4">
                        {/* Voltage Type */}
                        <div>
                          <label className="form-label">Voltage Type</label>
                          <select
                            value={ps.voltage_type}
                            onChange={(e) => {
                              updateItem('power_supplies', index, { voltage_type: e.target.value });
                            }}
                            className="form-select"
                          >
                            <option value="24VDC">24VDC</option>
                            <option value="12VDC">12VDC</option>
                          </select>
                        </div>

                        {/* AC Voltage Measurements */}
                        <div className="bg-gray-800/50 rounded p-3 border border-gray-600">
                          <h5 className="text-gray-300 text-sm font-medium mb-3">AC Voltage Measurements</h5>
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                            <div>
                              <label className="form-label text-xs">Line to Neutral (V)</label>
                              <input
                                type="number"
                                step="0.01"
                                value={ps.line_neutral || ''}
                                onChange={(e) => {
                                  updateItem('power_supplies', index, { line_neutral: e.target.value });
                                }}
                                className={`form-input ${
                                  ps.line_neutral && validateVoltage(ps.line_neutral, 'line_neutral')
                                    ? validateVoltage(ps.line_neutral, 'line_neutral').valid
                                      ? 'border-green-500'
                                      : 'border-red-500'
                                    : ''
                                }`}
                                placeholder="100-130V"
                              />
                              {ps.line_neutral && validateVoltage(ps.line_neutral, 'line_neutral') && (
                                <div className={`text-xs mt-1 ${
                                  validateVoltage(ps.line_neutral, 'line_neutral').valid
                                    ? 'text-green-400'
                                    : 'text-red-400'
                                }`}>
                                  {validateVoltage(ps.line_neutral, 'line_neutral').message}
                                </div>
                              )}
                            </div>
                            <div>
                              <label className="form-label text-xs">Line to Ground (V)</label>
                              <input
                                type="number"
                                step="0.01"
                                value={ps.line_ground || ''}
                                onChange={(e) => {
                                  updateItem('power_supplies', index, { line_ground: e.target.value });
                                }}
                                className={`form-input ${
                                  ps.line_ground && validateVoltage(ps.line_ground, 'line_ground')
                                    ? validateVoltage(ps.line_ground, 'line_ground').valid
                                      ? 'border-green-500'
                                      : 'border-red-500'
                                    : ''
                                }`}
                                placeholder="100-130V"
                              />
                              {ps.line_ground && validateVoltage(ps.line_ground, 'line_ground') && (
                                <div className={`text-xs mt-1 ${
                                  validateVoltage(ps.line_ground, 'line_ground').valid
                                    ? 'text-green-400'
                                    : 'text-red-400'
                                }`}>
                                  {validateVoltage(ps.line_ground, 'line_ground').message}
                                </div>
                              )}
                            </div>
                            <div>
                              <label className="form-label text-xs">Neutral to Ground (mV)</label>
                              <input
                                type="number"
                                step="1"
                                value={ps.neutral_ground || ''}
                                onChange={(e) => {
                                  updateItem('power_supplies', index, { neutral_ground: e.target.value });
                                }}
                                className={`form-input ${
                                  ps.neutral_ground && validateVoltage(ps.neutral_ground, 'neutral_ground')
                                    ? validateVoltage(ps.neutral_ground, 'neutral_ground').valid
                                      ? 'border-green-500'
                                      : 'border-red-500'
                                    : ''
                                }`}
                                placeholder="0-1000mV"
                              />
                              {ps.neutral_ground && validateVoltage(ps.neutral_ground, 'neutral_ground') && (
                                <div className={`text-xs mt-1 ${
                                  validateVoltage(ps.neutral_ground, 'neutral_ground').valid
                                    ? 'text-green-400'
                                    : 'text-red-400'
                                }`}>
                                  {validateVoltage(ps.neutral_ground, 'neutral_ground').message}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* DC Voltage Measurement */}
                        <div>
                          <label className="form-label">DC Reading (V)</label>
                          <input
                            type="number"
                            step="0.01"
                            value={ps.dc_reading || ''}
                            onChange={(e) => {
                              updateItem('power_supplies', index, { dc_reading: e.target.value });
                            }}
                            className={`form-input ${
                              ps.dc_reading && validateVoltage(ps.dc_reading, 'dc_reading', ps.voltage_type)
                                ? validateVoltage(ps.dc_reading, 'dc_reading', ps.voltage_type).valid
                                  ? 'border-green-500'
                                  : 'border-red-500'
                                : ''
                            }`}
                            placeholder={
                              ps.voltage_type === '24VDC'
                                ? '21.6-26.4V'
                                : ps.voltage_type === '12VDC'
                                ? '10.8-13.2V'
                                : '0.00'
                            }
                          />
                          {ps.dc_reading && validateVoltage(ps.dc_reading, 'dc_reading', ps.voltage_type) && (
                            <div className={`text-xs mt-1 ${
                              validateVoltage(ps.dc_reading, 'dc_reading', ps.voltage_type).valid
                                ? 'text-green-400'
                                : 'text-red-400'
                            }`}>
                              {validateVoltage(ps.dc_reading, 'dc_reading', ps.voltage_type).message}
                            </div>
                          )}
                        </div>

                        {/* Status & Comments */}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                          <div>
                            <label className="form-label">Status</label>
                            <select
                              value={ps.status || ''}
                              onChange={(e) => {
                                updateItem('power_supplies', index, { status: e.target.value });
                              }}
                              className="form-select"
                            >
                              <option value="">Select...</option>
                              <option value="pass">✅ PASS</option>
                              <option value="fail">❌ FAIL</option>
                              <option value="na">➖ N/A</option>
                            </select>
                          </div>
                          <div>
                            <label className="form-label">Comments</label>
                            <input
                              type="text"
                              value={ps.comments || ''}
                              onChange={(e) => {
                                updateItem('power_supplies', index, { comments: e.target.value });
                              }}
                              className="form-input"
                              placeholder="Additional notes..."
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Workstations (Racks only) */}
        {isRack && (
          <div className="card">
            {renderSectionHeader({ title: 'Workstations', section: 'workstations', icon: '💻' })}
            {!collapsed.workstations && (
              <div className="card-body">
                {formData.workstations.length === 0 ? (
                  <p className="text-gray-400 text-sm">No workstations assigned yet. (Assigning workstations to racks is not available in this version yet.)</p>
                ) : (
                  <div className="space-y-4">
                    {formData.workstations.map((ws, index) => (
                      <div key={ws.id || index} className="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
                        <div className="flex justify-between items-start mb-3">
                          <h4 className="text-gray-200 font-medium">Workstation {index + 1}</h4>
                          <button
                            type="button"
                            onClick={() => removeWorkstation(index)}
                            className="text-red-400 hover:text-red-300"
                          >
                            🗑️
                          </button>
                        </div>
                        <div className="text-gray-200">
                          {ws.node_name || 'Unassigned workstation'}
                          {ws.node_type && <span className="ml-2 badge badge-blue text-xs">{ws.node_type}</span>}
                        </div>
                        {ws.node_id && ws.model && (
                          <div className="bg-blue-900/30 border border-blue-500 rounded-lg p-3 mt-3">
                            <div className="space-y-1 text-sm">
                              <div>
                                <span className="text-gray-400">Model:</span>{' '}
                                <span className="text-blue-300">{ws.model}</span>
                              </div>
                              <div>
                                <span className="text-gray-400">Serial:</span>{' '}
                                <span className="text-blue-300">{ws.serial || 'N/A'}</span>
                              </div>
                            </div>
                          </div>
                        )}
                        <div className="mt-3">
                          <label className="form-label">Notes</label>
                          <textarea
                            value={ws.notes || ''}
                            onChange={(e) => {
                              updateItem('workstations', index, { notes: e.target.value });
                            }}
                            rows="2"
                            className="form-textarea"
                            placeholder="Additional notes..."
                          ></textarea>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Distribution Blocks & Diodes (Cabinets only) */}
        {isCabinet && (
          <div className="card">
            <div className="card-header flex justify-between items-center">
              <div className="flex items-center gap-3">
                <h2 className="text-xl font-semibold text-gray-100">🔌 Distribution Blocks / Diodes</h2>
                <span className={`text-xs px-3 py-1 rounded-full font-medium ${
                  getSectionStatus('distribution').class === 'complete'
                    ? 'bg-green-900 text-green-200 border border-green-700'
                    : 'bg-gray-700 text-gray-400 border border-gray-600'
                }`}>
                  {getSectionStatus('distribution').text}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={addDistributionBlock}
                  className="btn btn-secondary btn-sm text-xs"
                >
                  ➕ Block
                </button>
                <button
                  type="button"
                  onClick={addDiode}
                  className="btn btn-secondary btn-sm text-xs"
                >
                  ➕ Diode
                </button>
                <button
                  type="button"
                  onClick={() => toggleSection('distribution')}
                  className="text-2xl text-gray-400 hover:text-gray-200 w-8"
                >
                  {collapsed.distribution ? '➕' : '➖'}
                </button>
              </div>
            </div>
            {!collapsed.distribution && (
              <div className="card-body space-y-6">
                {/* Distribution Blocks */}
                {formData.distribution_blocks.length > 0 && (
                  <div>
                    <h4 className="text-gray-300 font-medium mb-3">Distribution Blocks</h4>
                    <div className="space-y-3">
                      {formData.distribution_blocks.map((block, index) => (
                        <div key={block.id || index} className="bg-gray-700/50 rounded-lg p-3 border border-gray-600 flex gap-3">
                          <input
                            type="text"
                            value={block.type ?? ''}
                            onChange={(e) => {
                              updateItem('distribution_blocks', index, { type: e.target.value });
                            }}
                            className="form-input flex-1"
                            placeholder="Block type/description"
                          />
                          <button
                            type="button"
                            onClick={() => removeDistributionBlock(index)}
                            className="text-red-400 hover:text-red-300"
                          >
                            🗑️
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                
                {/* Diodes */}
                {formData.diodes.length > 0 && (
                  <div>
                    <h4 className="text-gray-300 font-medium mb-3">Diodes</h4>
                    <div className="space-y-3">
                      {formData.diodes.map((diode, index) => (
                        <div key={diode.id || index} className="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
                          <div className="flex justify-between items-start mb-3">
                            <h5 className="text-gray-200 font-medium">{diode.diode_name || `Diode ${index + 1}`}</h5>
                            <button
                              type="button"
                              onClick={() => removeDiode(index)}
                              className="text-red-400 hover:text-red-300"
                            >
                              🗑️
                            </button>
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                              <label className="form-label text-xs">Voltage Type</label>
                              <select
                                value={diode.voltage_type || '24VDC'}
                                onChange={(e) => {
                                  updateItem('diodes', index, { voltage_type: e.target.value });
                                }}
                                className="form-select"
                              >
                                <option value="24VDC">24VDC</option>
                                <option value="12VDC">12VDC</option>
                              </select>
                            </div>
                            <div>
                              <label className="form-label text-xs">DC Reading (V)</label>
                              <input
                                type="number"
                                step="0.01"
                                value={diode.dc_reading || ''}
                                onChange={(e) => {
                                  updateItem('diodes', index, { dc_reading: e.target.value });
                                }}
                                className={`form-input ${
                                  diode.dc_reading && validateVoltage(diode.dc_reading, 'dc_reading', diode.voltage_type)
                                    ? validateVoltage(diode.dc_reading, 'dc_reading', diode.voltage_type).valid
                                      ? 'border-green-500'
                                      : 'border-red-500'
                                    : ''
                                }`}
                                placeholder={
                                  diode.voltage_type === '24VDC' ? '21.6-26.4V' : '10.8-13.2V'
                                }
                              />
                              {diode.dc_reading && validateVoltage(diode.dc_reading, 'dc_reading', diode.voltage_type) && (
                                <div className={`text-xs mt-1 ${
                                  validateVoltage(diode.dc_reading, 'dc_reading', diode.voltage_type).valid
                                    ? 'text-green-400'
                                    : 'text-red-400'
                                }`}>
                                  {validateVoltage(diode.dc_reading, 'dc_reading', diode.voltage_type).message}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                
                {formData.distribution_blocks.length === 0 && formData.diodes.length === 0 && (
                  <p className="text-gray-400 text-sm">No distribution blocks or diodes added yet.</p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Network Equipment */}
        <div className="card">
          {renderSectionHeader({ title: 'Network Equipment', section: 'network', onAdd: addNetworkEquipment, addLabel: '➕ Add Equipment', icon: '🌐' })}
          {!collapsed.network && (
            <div className="card-body">
              {formData.network_equipment.length === 0 ? (
                <p className="text-gray-400 text-sm">No network equipment added yet.</p>
              ) : (
                <div className="space-y-4">
                  {formData.network_equipment.map((equipment, index) => (
                    <div key={equipment.id || index} className="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
                      <div className="flex justify-between items-start mb-3">
                        <h4 className="text-gray-200 font-medium">Equipment {index + 1}</h4>
                        <button
                          type="button"
                          onClick={() => removeNetworkEquipment(index)}
                          className="text-red-400 hover:text-red-300"
                        >
                          🗑️
                        </button>
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                          <label className="form-label">Equipment Type</label>
                          <select
                            value={equipment.equipment_type ?? ''}
                            onChange={(e) => {
                              updateItem('network_equipment', index, { equipment_type: e.target.value });
                            }}
                            className="form-select"
                          >
                            <option value="">Select...</option>
                            <option value="switch">Switch</option>
                            <option value="router">Router</option>
                            <option value="firewall">Firewall</option>
                            <option value="wireless-ap">Wireless AP</option>
                            <option value="other">Other</option>
                          </select>
                        </div>
                        <div>
                          <label className="form-label">Model Number</label>
                          <input
                            type="text"
                            value={equipment.model_number ?? ''}
                            onChange={(e) => {
                              updateItem('network_equipment', index, { model_number: e.target.value });
                            }}
                            className="form-input"
                            placeholder="e.g., Cisco 2960"
                          />
                        </div>
                        <div>
                          <label className="form-label">Port Count</label>
                          <input
                            type="number"
                            value={equipment.port_count ?? ''}
                            onChange={(e) => {
                              updateItem('network_equipment', index, { port_count: e.target.value });
                            }}
                            className="form-input"
                            placeholder="e.g., 24"
                          />
                        </div>
                        <div>
                          <label className="form-label">Condition</label>
                          <select
                            value={equipment.condition ?? ''}
                            onChange={(e) => {
                              updateItem('network_equipment', index, { condition: e.target.value });
                            }}
                            className="form-select"
                          >
                            <option value="">Select...</option>
                            <option value="good">✅ Good</option>
                            <option value="fair">⚠️ Fair</option>
                            <option value="poor">❌ Poor</option>
                            <option value="replace">🔴 Replace</option>
                          </select>
                        </div>
                        <div className="md:col-span-2">
                          <label className="form-label">Comments</label>
                          <input
                            type="text"
                            value={equipment.comments ?? ''}
                            onChange={(e) => {
                              updateItem('network_equipment', index, { comments: e.target.value });
                            }}
                            className="form-input"
                            placeholder="Additional notes..."
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Inspection Checklist */}
        <div className="card">
          {renderSectionHeader({ title: 'Inspection Checklist', section: 'inspection', icon: '✅' })}
          {!collapsed.inspection && (
            <div className="card-body">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {[
                  { key: 'cabinet_fans', label: 'All cabinet fans are running (if installed)' },
                  { key: 'controller_leds', label: 'Inspect Controller Status LEDs' },
                  { key: 'io_status', label: 'Inspect I/O Status LEDs' },
                  { key: 'network_status', label: 'Inspect Network Equipment Status' },
                  { key: 'temperatures', label: 'Environmental Temperatures Nominal' },
                  { key: 'is_clean', label: 'Cleaned Enclosure' },
                  { key: 'clean_filter_installed', label: 'Clean filter installed in cabinet' },
                  { key: 'ground_inspection', label: 'Ground Inspection' },
                ].map((item) => (
                  <div key={item.key}>
                    <label className="form-label">{item.label}</label>
                    <select
                      value={formData.inspection[item.key] || ''}
                      onChange={(e) => updateInspection(item.key, e.target.value)}
                      className="form-select"
                    >
                      <option value="">Select...</option>
                      <option value="pass">✅ PASS</option>
                      <option value="fail">❌ FAIL</option>
                      <option value="na">➖ N/A</option>
                    </select>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Comments */}
        <div className="card">
          {renderSectionHeader({ title: 'Comments & Notes', section: 'comments', icon: '💬' })}
          {!collapsed.comments && (
            <div className="card-body">
              <textarea
                value={formData.comments}
                onChange={(e) => updateFormData('comments', e.target.value)}
                rows="6"
                className="form-textarea"
                placeholder="Enter any additional notes, observations, or issues found during inspection..."
              ></textarea>
            </div>
          )}
        </div>
      </form>

      {/* Floating Save Button */}
      <div className="fixed bottom-8 right-8 flex gap-3 z-40">
        <button
          onClick={handleGeneratePDF}
          className="btn btn-warning shadow-2xl"
        >
          📄 Generate PDF
        </button>
        <button
          onClick={handleSave}
          disabled={saveState.status === 'saving' || readOnly}
          className="btn btn-success shadow-2xl"
        >
          {saveState.status === 'saving' ? '💾 Saving...' : '💾 Save All'}
        </button>
      </div>

      {/* Controller Selection Modal */}
      {showControllerModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-4xl w-full mx-4 border border-gray-700 max-h-[90vh] flex flex-col">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center flex-shrink-0">
              <h3 className="text-lg font-semibold text-gray-100">Select Controller</h3>
              <button
                onClick={() => {
                  setShowControllerModal(false);
                  setCurrentControllerIndex(null);
                  setSelectedControllerId(null);
                }}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            
            <div className="px-6 py-4 border-b border-gray-700 flex-shrink-0">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <input
                  type="text"
                  placeholder="🔍 Search controllers..."
                  value={controllerSearchTerm}
                  onChange={(e) => setControllerSearchTerm(e.target.value)}
                  className="form-input"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setControllerFilter('all')}
                    className={`btn btn-sm ${controllerFilter === 'all' ? 'btn-primary' : 'btn-secondary'}`}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    onClick={() => setControllerFilter('available')}
                    className={`btn btn-sm ${controllerFilter === 'available' ? 'btn-primary' : 'btn-secondary'}`}
                  >
                    Available
                  </button>
                  <button
                    type="button"
                    onClick={() => setControllerFilter('used')}
                    className={`btn btn-sm ${controllerFilter === 'used' ? 'btn-primary' : 'btn-secondary'}`}
                  >
                    Used
                  </button>
                </div>
              </div>
            </div>

            <div className="px-6 py-4 overflow-y-auto flex-1">
              <div className="space-y-2">
                {filteredControllersForModal.length === 0 ? (
                  <div className="text-center text-gray-400 py-12">
                    <div className="text-4xl mb-4">🖥️</div>
                    <p>No controllers found. Import nodes from customer profile first.</p>
                  </div>
                ) : (
                  filteredControllersForModal.map((controller) => (
                    <div
                      key={controller.id}
                      onClick={() => setSelectedControllerId(controller.id)}
                      className={`p-4 rounded-lg border cursor-pointer transition-all ${
                        selectedControllerId === controller.id
                          ? 'bg-blue-900/50 border-blue-500'
                          : 'bg-gray-700/30 border-gray-600 hover:border-gray-500'
                      } ${controller.assigned_cabinet_id ? 'opacity-60' : ''}`}
                    >
                      <div className="flex justify-between items-start">
                        <div className="flex-1">
                          <div className="font-medium text-gray-100">
                            [{controller.node_type}] {controller.node_name}
                            {controller.is_redundant && (
                              <span className="ml-2 badge badge-green text-xs">🔄 Redundant</span>
                            )}
                          </div>
                          <div className="text-sm text-gray-400 mt-1">
                            Model: {controller.model || 'Unknown'} | Serial: {controller.serial || 'No Serial'}
                          </div>
                          <div className="text-sm text-gray-400">
                            Firmware: {controller.firmware || 'Unknown'}
                          </div>
                          {controller.partner_name && (
                            <div className="text-sm text-cyan-400 mt-1">
                              Partner: {controller.partner_name}
                            </div>
                          )}
                          {controller.assigned_cabinet_name && (
                            <div className="text-sm text-yellow-400 mt-1">
                              Currently in: {controller.assigned_cabinet_name}
                            </div>
                          )}
                        </div>
                        <div className="ml-4">
                          {controller.assigned_cabinet_id ? (
                            <span className="badge badge-yellow text-xs">Used</span>
                          ) : (
                            <span className="badge badge-green text-xs">Available</span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3 flex-shrink-0">
              <button
                type="button"
                onClick={() => {
                  setShowControllerModal(false);
                  setCurrentControllerIndex(null);
                  setSelectedControllerId(null);
                }}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={selectControllerFromModal}
                disabled={selectedControllerId === null}
                className="btn btn-primary"
              >
                Select Controller
              </button>
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
