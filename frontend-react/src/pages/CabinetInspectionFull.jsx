import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, Link, useSearchParams } from 'react-router-dom';
import Layout from '../components/Layout';
import api from '../services/api';
import soundSystem from '../utils/sounds';
import ReportLoadingModal from '../components/ReportLoadingModal';
import SaveStatus from '../components/SaveStatus';
import PassFailToggle from '../components/PassFailToggle';
import CabinetPhotos from '../components/CabinetPhotos';
import FlashMessage, { useFlashMessage } from '../components/FlashMessage';
import useSaveStatus, { assertSaved } from '../hooks/useSaveStatus';
import { confirmDialog } from '../components/ConfirmDialog';

const CHECKLIST_KEYS = [
  'cabinet_fans', 'controller_leds', 'io_status', 'network_status',
  'temperatures', 'is_clean', 'clean_filter_installed', 'ground_inspection',
];

/** Completed sessions are history; scheduled ones open for work a week before their date. */
function isSessionLocked(session) {
  return session?.status === 'completed' || session?.status === 'scheduled';
}

export default function CabinetInspectionFull() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [cabinet, setCabinet] = useState(null);
  const [session, setSession] = useState(null);
  const [customer, setCustomer] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const { message, showMessage, dismiss: dismissMessage } = useFlashMessage();
  const [reportOpen, setReportOpen] = useState(false);
  const [reportError, setReportError] = useState('');
  const autoSaveTimeoutRef = useRef(null);
  const latestFormRef = useRef(null);
  const saveGenRef = useRef(0);
  const saveChainRef = useRef(Promise.resolve());
  const skipNextFormSaveRef = useRef(true);
  const autoSaveRef = useRef(null);
  const saveState = useSaveStatus(() => autoSaveRef.current && autoSaveRef.current());
  
  // Available nodes for assignment
  const [availableControllers, setAvailableControllers] = useState([]);
  const [availableWorkstations, setAvailableWorkstations] = useState([]);
  const [availableSwitches, setAvailableSwitches] = useState([]);
  const [locations, setLocations] = useState([]);
  const [renamingLocation, setRenamingLocation] = useState(false);
  const [locationRename, setLocationRename] = useState('');
  const [customSwitchModels, setCustomSwitchModels] = useState([]);

  // Collapsed sections state - initialize with all sections
  const [collapsed, setCollapsed] = useState({
    info: false,
    power_supplies: false,
    controllers: false,
    workstations: false,
    distribution: false,
    network: false,
    rack_equipment: false,
    inspection: false,
    comments: false
  });
  
  // Controller selection modal
  const [showControllerModal, setShowControllerModal] = useState(false);
  const [currentControllerIndex, setCurrentControllerIndex] = useState(null);
  const [selectedControllerId, setSelectedControllerId] = useState(null);
  const [controllerSearchTerm, setControllerSearchTerm] = useState('');
  const [controllerFilter, setControllerFilter] = useState('all');
  
  // Workstation selection modal
  const [showWorkstationModal, setShowWorkstationModal] = useState(false);
  const [currentWorkstationIndex, setCurrentWorkstationIndex] = useState(null);
  const [selectedWorkstationId, setSelectedWorkstationId] = useState(null);
  const [selectedWorkstationIds, setSelectedWorkstationIds] = useState(new Set());
  const [workstationSearchTerm, setWorkstationSearchTerm] = useState('');
  
  // Switch selection modal
  const [showSwitchModal, setShowSwitchModal] = useState(false);
  const [currentSwitchIndex, setCurrentSwitchIndex] = useState(null);
  const [selectedSwitchId, setSelectedSwitchId] = useState(null);
  const [switchSearchTerm, setSwitchSearchTerm] = useState('');
  
  // Premade network equipment models (will be merged with custom models)
  const defaultNetworkEquipmentModels = [
    { type: 'Switch', models: ['FP20', 'FP40', 'FP50', 'RM100', 'RM200', 'SRM100', 'SRM200', '6019', 'MD-20', 'HIRSCHMANN'] },
    { type: 'Router', models: ['Cisco ISR 4000', 'Cisco ASR 1000', 'Juniper MX'] },
    { type: 'Firewall', models: ['Cisco ASA 5500', 'Palo Alto PA-220', 'Fortinet FortiGate'] },
    { type: 'Wireless Controller', models: ['Cisco WLC 3504', 'Cisco WLC 5520', 'Aruba 7005'] },
    { type: 'Other', models: [] }
  ];
  
  // Merge custom models with defaults
  const networkEquipmentModels = defaultNetworkEquipmentModels.map(typeGroup => {
    if (typeGroup.type === 'Switch') {
      return {
        ...typeGroup,
        models: [...new Set([...typeGroup.models, ...customSwitchModels])]
      };
    }
    return typeGroup;
  });

  // Form state - all cabinet data
  const [formData, setFormData] = useState({
    cabinet_name: '',
    location_id: '',
    cabinet_type: 'cabinet',
    
    // Controllers
    controllers: [],
    
    // Workstations (for racks)
    workstations: [],
    
    // Power Supplies
    power_supplies: [],
    
    // Distribution Blocks, Diodes, Media Converters & Power Injected Baseplates
    distribution_blocks: [],
    diodes: [],
    media_converters: [],
    power_injected_baseplates: [],
    
    // Network Equipment
    network_equipment: [],
    
    // Inspection Items
    inspection: {
      cabinet_fans: '',
      controller_leds: '',
      io_status: '',
      network_status: '',
      temperatures: '',
      is_clean: '',
      clean_filter_installed: '',
      ground_inspection: '',
      ground_fail_reason: '',
      fan_fail_fan: '',
      fan_fail_part_number: '',
      fan_failures: [],
    },
    
    // Rack-specific checkboxes
    rack_has_ups: false,
    rack_has_hmi: false,
    rack_has_kvm: false,
    rack_has_monitor: false,
    
    // Comments
    comments: '',
    
  });

  useEffect(() => {
    loadCabinetData();
  }, [id]);

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState !== 'hidden' || !autoSaveTimeoutRef.current) return;
      clearTimeout(autoSaveTimeoutRef.current);
      autoSaveTimeoutRef.current = null;
      if (autoSaveRef.current) autoSaveRef.current();
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      if (!autoSaveTimeoutRef.current) return;
      clearTimeout(autoSaveTimeoutRef.current);
      autoSaveTimeoutRef.current = null;
      const pending = latestFormRef.current;
      if (pending && id) {
        fetch(`/api/cabinets/${id}`, {
          method: 'PUT',
          credentials: 'include',
          keepalive: JSON.stringify(pending).length < 60000,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(pending),
        }).catch(() => {});
      }
    };
  }, [id]);

  useEffect(() => {
    if (customer?.id) loadCustomModels();
  }, [customer?.id]);

  // ?assign=controller (from the session's "not in a cabinet yet" notice) opens the controller picker.
  const [searchParams, setSearchParams] = useSearchParams();
  const assignHandledRef = useRef(false);
  useEffect(() => {
    if (loading || assignHandledRef.current || searchParams.get('assign') !== 'controller') return;
    if (!cabinet || formData.cabinet_type !== 'cabinet' || isSessionLocked(session)) return;
    assignHandledRef.current = true;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('assign');
      return next;
    }, { replace: true });
    const controllers = formData.controllers || [];
    const empty = controllers.findIndex((c) => !c.node_id);
    if (empty < 0) addController();
    openControllerModal(empty >= 0 ? empty : controllers.length).then(() => setControllerFilter('available'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, cabinet, formData, session, searchParams]);

  const loadCustomModels = async () => {
    if (!customer?.id) return;
    try {
      const response = await fetch(`/api/customers/${customer.id}/custom-models/Switch`, { credentials: 'include' });
      if (response.ok) {
        const models = await response.json();
        setCustomSwitchModels(Array.isArray(models) ? models : []);
      }
    } catch (error) {
      console.error('Error loading custom models:', error);
    }
  };

  const loadCabinetData = async () => {
    try {
      console.log('🔍 Loading cabinet data for ID:', id);
      const cabinetData = await api.getCabinet(id);
      console.log('📦 Cabinet data received:', cabinetData);
      
      if (!cabinetData) {
        showMessage('Cabinet not found', 'error');
        setLoading(false);
        return;
      }

      // The backend already parses JSON, so check if data needs parsing
      const ensureArray = (data, defaultValue = []) => {
        // If it's already an array, return it
        if (Array.isArray(data)) {
          console.log('✅ Already array:', data);
          return data;
        }
        // If it's a string, try to parse it
        if (typeof data === 'string') {
          if (!data || data === '[]' || data === '{}' || data === '') return defaultValue;
          try {
            const parsed = JSON.parse(data);
            console.log('✅ Parsed from string:', parsed);
            return Array.isArray(parsed) ? parsed : defaultValue;
          } catch (error) {
            console.warn('⚠️ Parse error, returning default');
            return defaultValue;
          }
        }
        // If it's an object, return it (for inspection data)
        if (typeof data === 'object' && data !== null) {
          return data;
        }
        return defaultValue;
      };

      const parsedData = {
        ...cabinetData,
        cabinet_type: cabinetData.cabinet_type || 'cabinet',
        power_supplies: ensureArray(cabinetData.power_supplies, []).map((ps) => ({
          ...ps,
          psu_dead: ps.psu_dead === true,
        })),
        distribution_blocks: ensureArray(cabinetData.distribution_blocks, []),
        diodes: ensureArray(cabinetData.diodes, []),
        media_converters: ensureArray(cabinetData.media_converters, []),
        power_injected_baseplates: ensureArray(cabinetData.power_injected_baseplates, []),
        network_equipment: ensureArray(cabinetData.network_equipment, []),
        controllers: ensureArray(cabinetData.controllers, []),
        workstations: ensureArray(cabinetData.workstations, []),
        inspection: (() => {
          const raw = (typeof cabinetData.inspection_data === 'string'
            ? (() => { try { return JSON.parse(cabinetData.inspection_data); } catch (_) { return {}; } })()
            : (cabinetData.inspection_data ?? cabinetData.inspection)) || {};
          // Migrate legacy single-fan fields to fan_failures array
          if (!raw.fan_failures && raw.fan_fail_fan) {
            raw.fan_failures = [{ fan: raw.fan_fail_fan, part_number: raw.fan_fail_part_number || '' }];
          }
          if (!raw.fan_failures) raw.fan_failures = [];
          return raw;
        })(),
        comments: cabinetData.comments || '',
        rack_has_ups: Boolean(cabinetData.rack_has_ups),
        rack_has_hmi: Boolean(cabinetData.rack_has_hmi),
        rack_has_kvm: Boolean(cabinetData.rack_has_kvm),
        rack_has_monitor: Boolean(cabinetData.rack_has_monitor),
      };

      console.log('📊 Parsed cabinet data:');
      console.log('  Cabinet Type:', parsedData.cabinet_type);
      console.log('  Cabinet Name:', parsedData.cabinet_name);
      console.log('  Controllers:', parsedData.controllers);
      console.log('  Workstations:', parsedData.workstations);
      console.log('  Power supplies:', parsedData.power_supplies);
      console.log('  Diodes:', parsedData.diodes);

      setCabinet(parsedData);
      skipNextFormSaveRef.current = true;
      setFormData(parsedData);

      // Load session and customer data
      if (cabinetData.pm_session_id) {
        const sessionData = await api.getSession(cabinetData.pm_session_id);
        setSession(sessionData);
        setLocations(sessionData.locations || []);
        
        if (sessionData.customer_id) {
          const customerData = await api.getCustomer(sessionData.customer_id);
          setCustomer(customerData);
          
          // Load available nodes for this customer
          try {
            console.log('Loading nodes for customer:', sessionData.customer_id);
            const nodesUrl = `/api/customers/${sessionData.customer_id}/nodes${sessionData.id ? `?sessionId=${sessionData.id}` : ''}`;
            const nodesData = await api.request(nodesUrl);
            console.log('Nodes loaded:', Array.isArray(nodesData) ? nodesData.length : 'not array');
            
            if (Array.isArray(nodesData) && nodesData.length > 0) {
              console.log('Sample node types:', nodesData.slice(0, 5).map(n => `${n.node_type} (${n.node_category || 'no-cat'})`));
              
              // Filter controllers (by node_category from sys_controllers, or by known node_type values)
              // EXCLUDE "-partner" controllers - only show primary controllers
              const controllers = nodesData.filter((n) =>
                (n.node_category === 'controller' || n.node_category === 'cioc' ||
                 ['Controller', 'CIOC', 'CSLS', 'SZ Controller', 'Charms Smart Logic Solver', 'DeltaV EIOC', 'SIS'].includes(n.node_type)) &&
                !n.node_name.endsWith('-partner')
              );
              
              // Check for redundancy (if a partner exists)
              const controllersWithRedundancy = controllers.map((c) => {
                const partnerName = `${c.node_name}-partner`;
                const hasPartner = nodesData.some((n) => n.node_name === partnerName);
                return {
                  ...c,
                  is_redundant: hasPartner || c.is_redundant,
                  partner_name: hasPartner ? partnerName : null,
                };
              });
              
              console.log('Filtered controllers:', controllersWithRedundancy.length);
              
              setAvailableControllers(controllersWithRedundancy);
              
              // Filter workstations (by node_category from sys_workstations, or by known node_type values)
              const workstations = nodesData.filter((n) =>
                n.node_category === 'workstation' ||
                ['Local Operator', 'Professional Plus', 'Application Station', 'Local ProfessionalPlus', 'Local Application'].includes(n.node_type)
              );
              console.log('Filtered workstations:', workstations.length);
              
              setAvailableWorkstations(workstations);
              
              // Filter smart switches (by node_category from sys_smart_switches, or by known node_type)
              const switches = nodesData.filter((n) =>
                n.node_category === 'switch' ||
                n.node_type === 'Smart Network Devices'
              );
              console.log('Filtered switches:', switches.length);
              
              setAvailableSwitches(switches);
            } else {
              console.log('No nodes data returned or empty array');
            }
          } catch (error) {
            console.error('Error loading nodes:', error);
          }
        }
      }
    } catch (error) {
      console.error('Error loading cabinet:', error);
      showMessage('Error loading cabinet data', 'error');
    } finally {
      setLoading(false);
    }
  };

  const toggleSection = (section) => {
    setCollapsed({ ...collapsed, [section]: !collapsed[section] });
  };

  const updateFormData = (field, value, shouldAutoSave = false) => {
    const base = latestFormRef.current || formData;
    const newFormData = { ...base, [field]: value };
    latestFormRef.current = newFormData;
    setFormData(newFormData);
    if (shouldAutoSave) autoSaveCabinet(newFormData);
    else scheduleAutoSave();
  };

  const updateInspection = (field, value) => {
    const base = latestFormRef.current || formData;
    const next = {
      ...base,
      inspection: { ...(base.inspection || {}), [field]: value },
    };
    latestFormRef.current = next;
    setFormData(next);
    scheduleAutoSave();
  };

  const addFanFailure = () => {
    const current = formData.inspection.fan_failures || [];
    updateInspection('fan_failures', [...current, { fan: '', part_number: '' }]);
  };

  const removeFanFailure = (index) => {
    const updated = (formData.inspection.fan_failures || []).filter((_, i) => i !== index);
    updateInspection('fan_failures', updated);
  };

  const updateFanFailure = (index, field, value) => {
    const updated = (formData.inspection.fan_failures || []).map((f, i) =>
      i === index ? { ...f, [field]: value } : f
    );
    updateInspection('fan_failures', updated);
  };

  // Voltage validation specs — must match VOLTAGE_RANGES in backend/utils/risk-assessment.js
  const voltageSpecs = {
    line_neutral: { min: 100, max: 130, unit: 'V' },
    line_ground: { min: 100, max: 130, unit: 'V' },
    neutral_ground: { min: 0, max: 1000, unit: 'mV' },
    '24VDC': { min: 22.8, max: 25.2, unit: 'V' },
    '12VDC': { min: 11.4, max: 12.6, unit: 'V' },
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
  const addPowerSupply = () => {
    const base = latestFormRef.current || formData;
    const next = {
      ...base,
      power_supplies: [
        ...(base.power_supplies || []),
        {
          id: Date.now(),
          voltage_type: '24VDC',
          line_neutral: '',
          line_ground: '',
          neutral_ground: '',
          dc_reading: '',
          status: '',
          psu_dead: false,
          comments: '',
        },
      ],
    };
    latestFormRef.current = next;
    setFormData(next);
    autoSaveCabinet(next);
  };

  const removePowerSupply = (index) => {
    const base = latestFormRef.current || formData;
    const next = {
      ...base,
      power_supplies: (base.power_supplies || []).filter((_, i) => i !== index),
    };
    latestFormRef.current = next;
    setFormData(next);
    autoSaveCabinet(next);
  };

  const addDistributionBlock = () => {
    const base = latestFormRef.current || formData;
    const next = {
      ...base,
      distribution_blocks: [
        ...(base.distribution_blocks || []),
        { id: Date.now(), type: '', condition: '', comments: '', voltage_type: '24VDC', dc_reading: '' },
      ],
    };
    latestFormRef.current = next;
    setFormData(next);
    autoSaveCabinet(next);
  };

  const removeDistributionBlock = async (index) => {
    const updated = formData.distribution_blocks.filter((_, i) => i !== index);
    setFormData({ ...formData, distribution_blocks: updated });
    await autoSaveCabinet({ ...formData, distribution_blocks: updated });
  };

  const addDiode = async () => {
    const newDiode = {
      id: Date.now(),
      diode_name: `Diode ${formData.diodes.length + 1}`,
      voltage_type: '24VDC',
      dc_reading: '',
    };
    const updated = [...formData.diodes, newDiode];
    setFormData({ ...formData, diodes: updated });
    
    // Auto-save
    await autoSaveCabinet({ ...formData, diodes: updated });
  };

  const removeDiode = async (index) => {
    const updated = formData.diodes.filter((_, i) => i !== index);
    setFormData({ ...formData, diodes: updated });
    await autoSaveCabinet({ ...formData, diodes: updated });
  };

  const addMediaConverter = async () => {
    const newMC = {
      id: Date.now(),
      mc_name: `MC ${formData.media_converters.length + 1}`,
      voltage_type: '24VDC',
      dc_reading: '',
    };
    const updated = [...formData.media_converters, newMC];
    setFormData({ ...formData, media_converters: updated });
    await autoSaveCabinet({ ...formData, media_converters: updated });
  };

  const removeMediaConverter = async (index) => {
    const updated = formData.media_converters.filter((_, i) => i !== index);
    setFormData({ ...formData, media_converters: updated });
    await autoSaveCabinet({ ...formData, media_converters: updated });
  };

  const addPowerInjectedBaseplate = async () => {
    const newPIB = {
      id: Date.now(),
      pib_name: `Carrier/Baseplate ${formData.power_injected_baseplates.length + 1}`,
      voltage_type: '24VDC',
      dc_reading: '',
    };
    const updated = [...formData.power_injected_baseplates, newPIB];
    setFormData({ ...formData, power_injected_baseplates: updated });
    await autoSaveCabinet({ ...formData, power_injected_baseplates: updated });
  };

  const removePowerInjectedBaseplate = async (index) => {
    const updated = formData.power_injected_baseplates.filter((_, i) => i !== index);
    setFormData({ ...formData, power_injected_baseplates: updated });
    await autoSaveCabinet({ ...formData, power_injected_baseplates: updated });
  };

  const autoSaveCabinet = (dataToSave = null) => {
    if (isSessionLocked(session)) return Promise.resolve();
    if (dataToSave) latestFormRef.current = dataToSave;
    if (autoSaveTimeoutRef.current) {
      clearTimeout(autoSaveTimeoutRef.current);
      autoSaveTimeoutRef.current = null;
    }
    const gen = ++saveGenRef.current;
    saveChainRef.current = saveChainRef.current.then(async () => {
      if (gen !== saveGenRef.current) return;
      const snapshot = latestFormRef.current;
      if (!snapshot) return;
      saveState.begin();
      try {
        assertSaved(await api.updateCabinet(id, snapshot), 'The cabinet did not save');
        if (gen === saveGenRef.current) saveState.succeed();
      } catch (error) {
        console.error('Auto-save error:', error);
        saveState.fail(error?.message === 'Failed to fetch'
          ? new Error('The tablet app is not responding. Your changes are still on screen.')
          : error);
      }
    });
    return saveChainRef.current;
  };
  autoSaveRef.current = () => autoSaveCabinet();

  /** Write any pending change before leaving the page. */
  const flushPendingSave = async () => {
    if (autoSaveTimeoutRef.current) {
      clearTimeout(autoSaveTimeoutRef.current);
      autoSaveTimeoutRef.current = null;
      await autoSaveCabinet();
      return;
    }
    await saveChainRef.current;
  };

  const leaveTo = async (path) => {
    await flushPendingSave();
    if (saveState.isUnsaved() && !(await confirmDialog({
      title: 'Leave without saving?',
      message: 'The last change did not reach the database. If you leave now it may be lost.',
      confirmLabel: 'Leave anyway',
      cancelLabel: 'Stay and retry',
      danger: true,
    }))) return;
    navigate(path);
  };

  const scheduleAutoSave = () => {
    if (autoSaveTimeoutRef.current) clearTimeout(autoSaveTimeoutRef.current);
    autoSaveTimeoutRef.current = setTimeout(() => {
      autoSaveTimeoutRef.current = null;
      autoSaveCabinet();
    }, 400);
  };

  useEffect(() => {
    latestFormRef.current = formData;
    if (skipNextFormSaveRef.current) {
      skipNextFormSaveRef.current = false;
      return;
    }
    scheduleAutoSave();
  }, [formData]);

  const addNetworkEquipment = () => {
    const base = latestFormRef.current || formData;
    const next = {
      ...base,
      network_equipment: [
        ...(base.network_equipment || []),
        {
          id: Date.now(),
          node_id: '',
          node_name: '',
          equipment_type: '',
          model_number: '',
          port_count: '',
          serial: '',
          condition: '',
          comments: '',
        },
      ],
    };
    latestFormRef.current = next;
    setFormData(next);
    autoSaveCabinet(next);
  };

  // Workstation modal functions
  const openWorkstationModal = (index) => {
    setCurrentWorkstationIndex(index);
    setSelectedWorkstationId(null);
    setWorkstationSearchTerm('');
    setShowWorkstationModal(true);
  };

  const selectWorkstationFromModal = async () => {
    if (selectedWorkstationId === null || currentWorkstationIndex === null) return;

    const selectedWS = availableWorkstations.find((w) => w.id === selectedWorkstationId);
    if (!selectedWS) return;

    const base = latestFormRef.current || formData;
    const previous = (base.workstations || [])[currentWorkstationIndex];
    if (previous?.node_id && String(previous.node_id) !== String(selectedWS.id)) {
      try {
        await api.request(`/api/nodes/${previous.node_id}/unassign`, {
          method: 'POST',
          body: JSON.stringify({ node_category: previous.node_category || 'workstation' }),
        });
      } catch (error) {
        console.error('Error unassigning workstation:', error);
      }
    }

    const updated = [...(base.workstations || [])];
    updated[currentWorkstationIndex] = {
      ...updated[currentWorkstationIndex],
      node_id: selectedWS.id,
      node_name: selectedWS.node_name,
      model: selectedWS.model,
      serial: selectedWS.serial,
      node_type: selectedWS.node_type,
      node_category: selectedWS.node_category,
    };

    const newFormData = { ...base, workstations: updated };
    setFormData(newFormData);
    setShowWorkstationModal(false);
    setCurrentWorkstationIndex(null);
    setSelectedWorkstationId(null);
    
    // Auto-save after assignment
    await autoSaveCabinet(newFormData);
  };

  // Multi-select workstations: bulk-add from "Add Workstations" button (no existing slot index)
  const selectMultipleWorkstationsFromModal = async () => {
    if (selectedWorkstationIds.size === 0) return;
    const selected = availableWorkstations.filter((w) => selectedWorkstationIds.has(w.id) && !w._effectivelyUsed);
    if (selected.length === 0) return;
    const newSlots = selected.map((ws) => ({
      id: Date.now() + Math.random(),
      node_id: ws.id,
      node_name: ws.node_name,
      model: ws.model || '',
      serial: ws.serial || '',
      node_type: ws.node_type || '',
      node_category: ws.node_category || '',
      notes: '',
    }));
    const newFormData = { ...formData, workstations: [...formData.workstations, ...newSlots] };
    setFormData(newFormData);
    setShowWorkstationModal(false);
    setCurrentWorkstationIndex(null);
    setSelectedWorkstationIds(new Set());
    await autoSaveCabinet(newFormData);
  };

  const addWorkstation = () => {
    // Open multi-select modal; confirmation creates slots for all selected workstations
    setCurrentWorkstationIndex(null);
    setSelectedWorkstationId(null);
    setSelectedWorkstationIds(new Set());
    setWorkstationSearchTerm('');
    setShowWorkstationModal(true);
  };

  const removeWorkstation = async (index) => {
    const ws = formData.workstations[index];
    if (ws.node_id) {
      try {
        await api.request(`/api/nodes/${ws.node_id}/unassign`, { 
          method: 'POST',
          body: JSON.stringify({ node_category: ws.node_category }),
        });
      } catch (error) {
        console.error('Error unassigning workstation:', error);
      }
    }
    const base = latestFormRef.current || formData;
    const next = {
      ...base,
      workstations: (base.workstations || []).filter((_, i) => i !== index),
    };
    latestFormRef.current = next;
    setFormData(next);
    autoSaveCabinet(next);
  };

  const removeNetworkEquipment = async (index) => {
    const base = latestFormRef.current || formData;
    const equipment = (base.network_equipment || [])[index];
    if (equipment?.node_id) {
      try {
        await api.request(`/api/nodes/${equipment.node_id}/unassign`, {
          method: 'POST',
          body: JSON.stringify({ node_category: equipment.node_category || 'switch' }),
        });
      } catch (error) {
        console.error('Error unassigning switch:', error);
      }
    }
    const next = {
      ...base,
      network_equipment: (base.network_equipment || []).filter((_, i) => i !== index),
    };
    latestFormRef.current = next;
    setFormData(next);
    autoSaveCabinet(next);
  };

  const addController = () => {
    const base = latestFormRef.current || formData;
    const next = {
      ...base,
      controllers: [
        ...(base.controllers || []),
        {
          id: Date.now(),
          node_id: '',
          node_name: '',
          controller_type: '',
          model: '',
          serial: '',
          firmware: '',
          status: '',
          notes: '',
          is_redundant: false,
        },
      ],
    };
    latestFormRef.current = next;
    setFormData(next);
    autoSaveCabinet(next);
  };

  const removeController = async (index) => {
    const controller = formData.controllers[index];
    // Unassign the node if it was assigned
    if (controller.node_id) {
      try {
        await api.request(`/api/nodes/${controller.node_id}/unassign`, { 
          method: 'POST',
          body: JSON.stringify({ node_category: controller.node_category }),
        });
      } catch (error) {
        console.error('Error unassigning controller:', error);
      }
    }
    const base = latestFormRef.current || formData;
    const next = {
      ...base,
      controllers: (base.controllers || []).filter((_, i) => i !== index),
    };
    latestFormRef.current = next;
    setFormData(next);
    autoSaveCabinet(next);
  };

  const fetchAvailableNodes = async () => {
    if (!session?.customer_id) return;
    try {
      const nodesUrl = `/api/customers/${session.customer_id}/nodes${session.id ? `?sessionId=${session.id}` : ''}`;
      const nodesData = await api.request(nodesUrl);
      if (!Array.isArray(nodesData) || nodesData.length === 0) return;
      const controllers = nodesData.filter((n) =>
        (n.node_category === 'controller' || n.node_category === 'cioc' ||
         ['Controller', 'CIOC', 'CSLS', 'SZ Controller', 'Charms Smart Logic Solver', 'DeltaV EIOC', 'SIS'].includes(n.node_type)) &&
        !n.node_name.endsWith('-partner')
      ).map((c) => {
        const partnerName = `${c.node_name}-partner`;
        return { ...c, is_redundant: nodesData.some((n) => n.node_name === partnerName) || c.is_redundant };
      });
      setAvailableControllers(controllers);
    } catch (_) { /* ignore */ }
  };

  const openControllerModal = async (index) => {
    setCurrentControllerIndex(index);
    setSelectedControllerId(null);
    setControllerSearchTerm('');
    setControllerFilter('all');
    setShowControllerModal(true);
    await fetchAvailableNodes();
  };

  const selectControllerFromModal = async () => {
    if (selectedControllerId === null || currentControllerIndex === null) return;

    const selectedController = availableControllers.find((c) => c.id === selectedControllerId);
    if (!selectedController) return;

    const base = latestFormRef.current || formData;
    const previous = (base.controllers || [])[currentControllerIndex];
    if (previous?.node_id && String(previous.node_id) !== String(selectedController.id)) {
      try {
        await api.request(`/api/nodes/${previous.node_id}/unassign`, {
          method: 'POST',
          body: JSON.stringify({ node_category: previous.node_category || 'controller' }),
        });
      } catch (error) {
        console.error('Error unassigning controller:', error);
      }
    }

    const updated = [...(base.controllers || [])];
    updated[currentControllerIndex] = {
      ...updated[currentControllerIndex],
      node_id: selectedController.id,
      node_name: selectedController.node_name,
      controller_type: selectedController.node_type,
      node_category: selectedController.node_category,
      model: selectedController.model,
      serial: selectedController.serial,
      firmware: selectedController.firmware,
    };
    const newFormData = { ...base, controllers: updated };
    setFormData(newFormData);
    setShowControllerModal(false);
    setCurrentControllerIndex(null);
    setSelectedControllerId(null);
    await autoSaveCabinet(newFormData);
  };

  const openSwitchModal = (index) => {
    setCurrentSwitchIndex(index);
    setSelectedSwitchId(null);
    setSwitchSearchTerm('');
    setShowSwitchModal(true);
  };

  const selectSwitchFromModal = async () => {
    if (selectedSwitchId === null || currentSwitchIndex === null) return;

    const selectedSwitch = availableSwitches.find((s) => s.id === selectedSwitchId);
    if (!selectedSwitch) return;

    const base = latestFormRef.current || formData;
    const previous = (base.network_equipment || [])[currentSwitchIndex];
    if (previous?.node_id && String(previous.node_id) !== String(selectedSwitch.id)) {
      try {
        await api.request(`/api/nodes/${previous.node_id}/unassign`, {
          method: 'POST',
          body: JSON.stringify({ node_category: previous.node_category || 'switch' }),
        });
      } catch (error) {
        console.error('Error unassigning switch:', error);
      }
    }

    const updated = [...(base.network_equipment || [])];
    updated[currentSwitchIndex] = {
      ...updated[currentSwitchIndex],
      node_id: selectedSwitch.id,
      node_name: selectedSwitch.node_name,
      node_category: selectedSwitch.node_category,
      equipment_type: 'Switch',
      model_number: selectedSwitch.model || '',
      serial: selectedSwitch.serial || '',
      firmware: selectedSwitch.firmware || '',
      port_count: '', // Leave blank for user to fill
      condition: 'good', // Default to good
    };

    const newFormData = { ...base, network_equipment: updated };
    setFormData(newFormData);
    setShowSwitchModal(false);
    setCurrentSwitchIndex(null);
    setSelectedSwitchId(null);
    
    // Auto-save after assignment
    await autoSaveCabinet(newFormData);
  };

  // Collect all node IDs already used in the current form (controllers, workstations, network equipment)
  // so we can mark them as "used in this cabinet" even before saving
  const usedControllerIds = new Set(
    (formData.controllers || []).filter(c => c.node_id).map(c => c.node_id)
  );
  const usedWorkstationIds = new Set(
    (formData.workstations || []).filter(w => w.node_id).map(w => w.node_id)
  );
  const usedSwitchIds = new Set(
    (formData.network_equipment || []).filter(e => e.node_id).map(e => e.node_id)
  );

  // Also collect node IDs used in OTHER cabinets of the same session (from session.cabinets).
  // This catches cross-cabinet assignments that haven't been flushed to sys_* assigned_cabinet_id
  // yet — e.g. immediately after session duplication.
  const sessionOtherControllerIds = new Set(
    (session?.cabinets || [])
      .filter((cab) => String(cab.id) !== String(id))
      .flatMap((cab) => cab.controllers || [])
      .filter((c) => c.node_id)
      .map((c) => c.node_id)
  );
  const sessionOtherWorkstationIds = new Set(
    (session?.cabinets || [])
      .filter((cab) => String(cab.id) !== String(id))
      .flatMap((cab) => cab.workstations || [])
      .filter((w) => w.node_id)
      .map((w) => w.node_id)
  );
  const sessionOtherSwitchIds = new Set(
    (session?.cabinets || [])
      .filter((cab) => String(cab.id) !== String(id))
      .flatMap((cab) => cab.network_equipment || [])
      .filter((e) => e.node_id)
      .map((e) => e.node_id)
  );

  const filteredSwitchesForModal = availableSwitches.filter((s) => {
    return (
      s.node_name?.toLowerCase().includes(switchSearchTerm.toLowerCase()) ||
      s.model?.toLowerCase().includes(switchSearchTerm.toLowerCase()) ||
      s.serial?.toLowerCase().includes(switchSearchTerm.toLowerCase())
    );
  }).map((s) => ({
    ...s,
    _isUsedInForm: usedSwitchIds.has(s.id),
    _effectivelyUsed: !!s.assigned_cabinet_id || usedSwitchIds.has(s.id) || sessionOtherSwitchIds.has(s.id),
  }));

  const filteredControllersForModal = availableControllers.filter((c) => {
    const matchesSearch =
      c.node_name?.toLowerCase().includes(controllerSearchTerm.toLowerCase()) ||
      c.model?.toLowerCase().includes(controllerSearchTerm.toLowerCase()) ||
      c.serial?.toLowerCase().includes(controllerSearchTerm.toLowerCase());
    
    const isEffectivelyUsed = !!c.assigned_cabinet_id || usedControllerIds.has(c.id) || sessionOtherControllerIds.has(c.id);
    
    const matchesFilter =
      controllerFilter === 'all' ||
      (controllerFilter === 'available' && !isEffectivelyUsed) ||
      (controllerFilter === 'used' && isEffectivelyUsed);
    
    return matchesSearch && matchesFilter;
  }).map((c) => ({
    ...c,
    _isUsedInForm: usedControllerIds.has(c.id),
    _effectivelyUsed: !!c.assigned_cabinet_id || usedControllerIds.has(c.id) || sessionOtherControllerIds.has(c.id),
  }));

  const handleMarkCabinetComplete = async () => {
    if (isSessionLocked(session)) return;
    const missing = [];
    if (formData.cabinet_type !== 'rack') {
      const unchecked = CHECKLIST_KEYS.filter((key) => !formData.inspection?.[key]);
      if (unchecked.length) missing.push(`${unchecked.length} checklist item${unchecked.length === 1 ? '' : 's'} not answered`);
    }
    const noDc = (formData.power_supplies || []).filter((ps) => !ps.psu_dead && String(ps.dc_reading ?? '').trim() === '');
    if (noDc.length) missing.push(`${noDc.length} power suppl${noDc.length === 1 ? 'y' : 'ies'} without a DC reading`);
    const ok = await confirmDialog({
      title: 'Mark this cabinet complete?',
      message: missing.length
        ? `Still blank: ${missing.join('; ')}.\n\nMark it complete anyway?`
        : 'The cabinet will be marked done for this PM. You can uncomplete it later.',
      confirmLabel: missing.length ? 'Complete anyway' : 'Mark complete',
    });
    if (!ok) return;
    setSaving(true);
    try {
      const dataToSave = {
        ...formData,
        status: 'completed',
        controllers: formData.controllers,
        workstations: formData.workstations,
        power_supplies: formData.power_supplies,
        diodes: formData.diodes,
        distribution_blocks: formData.distribution_blocks,
        media_converters: formData.media_converters,
        power_injected_baseplates: formData.power_injected_baseplates,
        network_equipment: formData.network_equipment,
        inspection: formData.inspection,
      };
      const result = await api.updateCabinet(id, dataToSave);
      if (result.success) {
        setFormData(prev => ({ ...prev, status: 'completed' }));
        soundSystem.playSuccess();
        showMessage('Cabinet marked complete', 'success');
        loadCabinetData();
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Failed to mark cabinet complete', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error marking cabinet complete', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleUncompleteCabinet = async () => {
    if (isSessionLocked(session)) return;
    setSaving(true);
    try {
      const result = await api.request(`/api/cabinets/${id}/uncomplete`, { method: 'PUT' });
      if (result.success) {
        setFormData(prev => ({ ...prev, status: 'active' }));
        soundSystem.playSuccess();
        showMessage('Cabinet uncompleted – you can edit again', 'success');
        loadCabinetData();
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Failed to uncomplete cabinet', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error uncompleting cabinet', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (isSessionLocked(session)) {
      showMessage(
        session?.status === 'scheduled'
          ? 'This PM is scheduled. Make the session active before entering inspection data.'
          : 'Cannot save changes - PM session is completed',
        'error'
      );
      return;
    }

    setSaving(true);
    console.log('💾 Saving cabinet data...');
    console.log('📊 Data to save:', formData);
    
    try {
      const dataToSave = {
        ...formData,
        status: formData.status || 'active',
        // Ensure JSON fields are ready
        controllers: formData.controllers,
        workstations: formData.workstations,
        power_supplies: formData.power_supplies,
        diodes: formData.diodes,
        distribution_blocks: formData.distribution_blocks,
        media_converters: formData.media_converters,
        power_injected_baseplates: formData.power_injected_baseplates,
        network_equipment: formData.network_equipment,
        inspection: formData.inspection,
      };

      console.log('📤 Sending update request...');
      const result = await api.updateCabinet(id, dataToSave);
      console.log('📥 Update result:', result);

      if (result.success) {
        console.log('✅ Cabinet saved successfully');
        
        // Handle controller assignments if any
        if (formData.controllers && formData.controllers.length > 0) {
          console.log('🎛️ Assigning controllers:', formData.controllers.length);
          for (const controller of formData.controllers) {
            if (controller.node_id) {
              console.log('  Assigning controller:', controller.node_name, 'to cabinet:', id, 'category:', controller.node_category);
              try {
                await api.request(`/api/nodes/${controller.node_id}/assign`, {
                  method: 'POST',
                  body: JSON.stringify({ cabinet_id: id, node_category: controller.node_category }),
                });
                console.log('  ✅ Controller assigned');
              } catch (error) {
                console.error('  ❌ Error assigning controller:', error);
              }
            }
          }
        }

        // Handle workstation assignments if any (for racks)
        if (formData.workstations && formData.workstations.length > 0) {
          console.log('🖥️ Assigning workstations:', formData.workstations.length);
          for (const workstation of formData.workstations) {
            if (workstation.node_id) {
              console.log('  Assigning workstation:', workstation.node_name, 'to cabinet:', id, 'category:', workstation.node_category);
              try {
                await api.request(`/api/nodes/${workstation.node_id}/assign`, {
                  method: 'POST',
                  body: JSON.stringify({ cabinet_id: id, node_category: workstation.node_category }),
                });
                console.log('  ✅ Workstation assigned');
              } catch (error) {
                console.error('  ❌ Error assigning workstation:', error);
              }
            }
          }
        }

        // Handle switch/network equipment assignments if any
        if (formData.network_equipment && formData.network_equipment.length > 0) {
          for (const equip of formData.network_equipment) {
            if (equip.node_id) {
              console.log('  Assigning switch:', equip.node_name, 'to cabinet:', id, 'category:', equip.node_category);
              try {
                await api.request(`/api/nodes/${equip.node_id}/assign`, {
                  method: 'POST',
                  body: JSON.stringify({ cabinet_id: id, node_category: equip.node_category }),
                });
                console.log('  ✅ Switch assigned');
              } catch (error) {
                console.error('  ❌ Error assigning switch:', error);
              }
            }
          }
        }

        soundSystem.playSuccess();
        showMessage('Cabinet/Rack inspection saved successfully', 'success');
        
        console.log('🔄 Reloading cabinet data...');
        await loadCabinetData(); // Reload to get updated data
        console.log('✅ Reload complete');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error saving cabinet', 'error');
        console.error('❌ Save failed:', result.error);
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error saving cabinet', 'error');
      console.error('❌ Save error:', error);
    } finally {
      setSaving(false);
    }
  };

  const handleGeneratePDF = async () => {
    if (reportOpen && !reportError) return;
    setReportError('');
    setReportOpen(true);
    try {
      await handleSave();

      const response = await fetch(`/api/cabinets/${id}/pdf`, {
        method: 'POST',
      });

      if (response.ok) {
        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.style.display = 'none';
        a.href = url;
        a.download = `cabinet-pm-${formData.cabinet_name.replace(/[^a-zA-Z0-9]/g, '-')}-${
          new Date().toISOString().split('T')[0]
        }.pdf`;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
        soundSystem.playSuccess();
        showMessage('PDF generated and downloaded successfully', 'success');
        setReportOpen(false);
      } else {
        soundSystem.playError();
        setReportError('Could not generate the cabinet report');
      }
    } catch (error) {
      soundSystem.playError();
      setReportError(error.message || 'Could not generate the cabinet report');
    }
  };

  // Derive pass/fail from entered voltage readings (same rules as distribution blocks).
  const derivePowerSupplyStatusFromReadings = (ps) => {
    const vt = ps.voltage_type || '24VDC';
    const results = [];
    if (ps.line_neutral !== '' && ps.line_neutral != null) {
      results.push(validateVoltage(ps.line_neutral, 'line_neutral'));
    }
    if (ps.line_ground !== '' && ps.line_ground != null) {
      results.push(validateVoltage(ps.line_ground, 'line_ground'));
    }
    if (ps.neutral_ground !== '' && ps.neutral_ground != null) {
      results.push(validateVoltage(ps.neutral_ground, 'neutral_ground'));
    }
    if (ps.dc_reading !== '' && ps.dc_reading != null) {
      results.push(validateVoltage(ps.dc_reading, 'dc_reading', vt));
    }
    if (results.length === 0) return '';
    if (results.some((r) => r && !r.valid)) return 'fail';
    if (results.every((r) => r && r.valid)) return 'pass';
    return '';
  };

  const handlePowerSupplyPsuDeadChange = async (index, checked) => {
    const updated = [...formData.power_supplies];
    updated[index] = {
      ...updated[index],
      psu_dead: checked,
    };
    const newFormData = { ...formData, power_supplies: updated };
    setFormData(newFormData);
    await autoSaveCabinet(newFormData);
  };

  // Handler to update power supply voltage readings — auto pass/fail from spec (independent of PSU dead)
  const handlePowerSupplyVoltageChange = async (index, field, value) => {
    const updated = [...formData.power_supplies];
    updated[index][field] = value;

    if (updated[index].status !== 'na') {
      updated[index].status = derivePowerSupplyStatusFromReadings(updated[index]);
    }
    
    const newFormData = { ...formData, power_supplies: updated };
    latestFormRef.current = newFormData;
    setFormData(newFormData);
    scheduleAutoSave();
  };

  // Calculate section status
  const getSectionStatus = (section) => {
    switch (section) {
      case 'power_supplies': {
        const count = formData.power_supplies.length;
        if (count === 0) return { text: 'Empty', class: 'empty', errors: 0 };
        const failCount = formData.power_supplies.filter(
          (ps) => ps.status === 'fail' || ps.psu_dead
        ).length;
        return {
          text: `${count} Supplies`,
          class: failCount > 0 ? 'error' : 'complete',
          errors: failCount
        };
      }
      case 'controllers': {
        const count = formData.controllers.length;
        if (count === 0) return { text: 'Empty', class: 'empty', errors: 0 };
        const failCount = formData.controllers.filter(c => c.status === 'fail').length;
        return {
          text: `${count} Controllers`,
          class: failCount > 0 ? 'error' : 'complete',
          errors: failCount
        };
      }
      case 'workstations': {
        const count = formData.workstations.length;
        return count > 0
          ? { text: `${count} Workstations`, class: 'complete', errors: 0 }
          : { text: 'Empty', class: 'empty', errors: 0 };
      }
      case 'distribution': {
        const total = formData.distribution_blocks.length + formData.diodes.length +
          formData.media_converters.length + formData.power_injected_baseplates.length;
        if (total === 0) return { text: 'Empty', class: 'empty', errors: 0 };
        const dbFails = formData.distribution_blocks.filter(db => db.status === 'fail').length;
        const diodeFails = formData.diodes.filter(d => d.status === 'fail').length;
        const mcFails = formData.media_converters.filter(mc => mc.status === 'fail').length;
        const pibFails = formData.power_injected_baseplates.filter(p => p.status === 'fail').length;
        const failCount = dbFails + diodeFails + mcFails + pibFails;
        return {
          text: `${total} Items`,
          class: failCount > 0 ? 'error' : 'complete',
          errors: failCount
        };
      }
      case 'network': {
        const count = formData.network_equipment.length;
        return count > 0
          ? { text: `${count} Equipment`, class: 'complete', errors: 0 }
          : { text: 'Empty', class: 'empty', errors: 0 };
      }
      case 'inspection': {
        const inspectionValues = Object.values(formData.inspection).filter((v) => v);
        const total_inspection = 8;
        if (inspectionValues.length === total_inspection) {
          return { text: 'Complete', class: 'complete', errors: 0 };
        } else if (inspectionValues.length > 0) {
          return { text: `${inspectionValues.length}/${total_inspection} Items`, class: 'partial', errors: 0 };
        }
        return { text: 'Empty', class: 'empty', errors: 0 };
      }
      case 'comments':
        return formData.comments?.trim()
          ? { text: 'Has Comments', class: 'complete', errors: 0 }
          : { text: 'Empty', class: 'empty', errors: 0 };
      default:
        return { text: 'Empty', class: 'empty', errors: 0 };
    }
  };

  const SectionHeader = ({ title, section, onAdd, addLabel, icon = '', hideAdd = false }) => {
    const status = getSectionStatus(section);
    return (
      <div className="card-header flex justify-between items-center">
        <div className="flex items-center gap-3">
          <h2 className="text-xl font-semibold text-gray-100">
            {icon} {title}
          </h2>
          <span
            className={`text-xs px-3 py-1 rounded-full font-medium ${
              status.class === 'error'
                ? 'bg-red-900 text-red-200 border border-red-700'
                : status.class === 'complete'
                ? 'bg-green-900 text-green-200 border border-green-700'
                : status.class === 'partial'
                ? 'bg-yellow-900 text-yellow-200 border border-yellow-700'
                : 'bg-gray-700 text-gray-400 border border-gray-600'
            }`}
          >
            {status.text}
          </span>
          {collapsed[section] && status.errors > 0 && (
            <span className="px-2 py-1 bg-red-600 text-white text-xs font-bold rounded-full animate-pulse">
              ⚠️ {status.errors} {status.errors === 1 ? 'Error' : 'Errors'}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {onAdd && !hideAdd && (
            <button
              type="button"
              onClick={onAdd}
              className="btn btn-secondary btn-sm text-xs"
            >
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

  if (loading) {
    return (
      <Layout>
        <div className="flex items-center justify-center h-64">
          <div className="spinner h-12 w-12"></div>
        </div>
      </Layout>
    );
  }

  if (!cabinet) {
    return (
      <Layout>
        <div className="text-center py-12">
          <p className="text-gray-400">Cabinet not found</p>
          <button onClick={() => navigate(-1)} className="btn btn-primary mt-4">
            Go Back
          </button>
        </div>
      </Layout>
    );
  }

  const isCabinet = formData.cabinet_type === 'cabinet';
  const isRack = formData.cabinet_type === 'rack';
  const isViewOnly = isSessionLocked(session);
  const selectedLocation = locations.find((l) => String(l.id) === String(formData?.location_id || ''));

  const saveCabinetLocationName = async () => {
    if (!selectedLocation) return;
    const name = locationRename.trim();
    if (!name) {
      showMessage('Location name cannot be empty', 'error');
      return;
    }
    try {
      const result = await api.request(`/api/locations/${selectedLocation.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          location_name: name,
          description: selectedLocation.description || '',
          is_collapsed: selectedLocation.is_collapsed || 0,
          sort_order: selectedLocation.sort_order || 0,
        }),
      });
      if (result.success) {
        setLocations((prev) => prev.map((l) => (
          l.id === selectedLocation.id ? { ...l, location_name: name } : l
        )));
        setRenamingLocation(false);
        soundSystem.playSuccess();
        showMessage(`Renamed location to "${name}"`, 'success');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Could not rename location', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Could not rename location', 'error');
    }
  };
  
  // Debug logging
  console.log('🔍 Cabinet Type Debug:', {
    cabinet_type: formData.cabinet_type,
    isCabinet,
    isRack,
    cabinet_name: formData.cabinet_name
  });

  return (
    <Layout>
      <ReportLoadingModal
        open={reportOpen}
        title="Generating cabinet report"
        detail="Saving this cabinet, then building the PDF."
        error={reportError}
        onClose={() => {
          setReportOpen(false);
          setReportError('');
        }}
      />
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
            {isRack ? '🖥️' : '🗄️'} {formData.cabinet_name || (isRack ? 'Rack Inspection' : 'Cabinet Inspection')}
          </h1>
          {session?.status === 'completed' && (
            <span className="badge badge-green mt-2">✅ Session Completed (Read-Only)</span>
          )}
          {session?.status === 'scheduled' && (
            <span className="badge badge-yellow mt-2">Scheduled PM — read-only until the session is made active</span>
          )}
          {!isSessionLocked(session) && (
            <div className="mt-2">
              <SaveStatus {...saveState} onRetry={saveState.retryNow} />
            </div>
          )}
        </div>
        <div className="flex gap-2 flex-wrap">
          <button
            onClick={() => {
              const allExpanded = Object.keys(collapsed).reduce((acc, key) => {
                acc[key] = false;
                return acc;
              }, {});
              setCollapsed(allExpanded);
              showMessage('All sections expanded', 'info');
            }}
            className="btn btn-secondary text-sm"
          >
            📖 Expand All
          </button>
          <button
            onClick={() => {
              const allCollapsed = Object.keys(collapsed).reduce((acc, key) => {
                acc[key] = true;
                return acc;
              }, {});
              setCollapsed(allCollapsed);
              showMessage('All sections collapsed', 'info');
            }}
            className="btn btn-secondary text-sm"
          >
            📕 Collapse All
          </button>
          <button
            onClick={handleGeneratePDF}
            className="btn btn-warning"
            disabled={reportOpen && !reportError}
          >
            📄 PDF
          </button>
          {formData.status !== 'completed' && !isSessionLocked(session) && (
            <button
              onClick={handleMarkCabinetComplete}
              disabled={saving}
              className="btn btn-success"
              title="Mark this cabinet as done for this PM"
            >
              ✅ Mark cabinet complete
            </button>
          )}
          {formData.status === 'completed' && !isSessionLocked(session) && (
            <button
              onClick={handleUncompleteCabinet}
              disabled={saving}
              className="btn btn-secondary"
              title="Reopen this cabinet to make changes"
            >
              ↩ Uncomplete cabinet
            </button>
          )}
          <button
            onClick={handleSave}
            disabled={saving || isSessionLocked(session)}
            className="btn btn-success"
          >
            {saving ? '💾 Saving...' : '💾 Save'}
          </button>
          <button onClick={() => session && leaveTo(`/session/${session.id}`)} className="btn btn-secondary">
            ← Back
          </button>
        </div>
      </div>

      <FlashMessage message={message} onDismiss={dismissMessage} className="mb-6" />

      <form id="cabinet-form" className="space-y-6">
        {/* Cabinet Information */}
        <div className="card">
          <SectionHeader title="Cabinet Information" section="info" icon="ℹ️" hideAdd={isViewOnly} />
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
                    readOnly={isViewOnly}
                  />
                </div>
                <div>
                  <label className="form-label">Location</label>
                  <select
                    value={formData.location_id}
                    onChange={(e) => updateFormData('location_id', e.target.value)}
                    className="form-select"
                    disabled={isViewOnly}
                  >
                    <option value="">Unassigned</option>
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.location_name}
                      </option>
                    ))}
                  </select>
                  {!isViewOnly && selectedLocation && (
                    renamingLocation ? (
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <input
                          className="form-input py-1"
                          value={locationRename}
                          onChange={(e) => setLocationRename(e.target.value)}
                          aria-label="Location name"
                          autoFocus
                        />
                        <button type="button" className="btn btn-primary btn-sm" onClick={saveCabinetLocationName}>
                          Save name
                        </button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRenamingLocation(false)}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="mt-2 text-sm text-blue-300 hover:text-blue-200"
                        onClick={() => {
                          setLocationRename(selectedLocation.location_name || '');
                          setRenamingLocation(true);
                        }}
                      >
                        Rename this location
                      </button>
                    )
                  )}
                </div>
                <div>
                  <label className="form-label">Type</label>
                  <select
                    value={formData.cabinet_type}
                    onChange={(e) => updateFormData('cabinet_type', e.target.value)}
                    className="form-select"
                    disabled={isViewOnly}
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
            <SectionHeader
              title="Controllers"
              section="controllers"
              onAdd={addController}
              addLabel="➕ Add Controller"
              icon="🎛️"
              hideAdd={isViewOnly}
            />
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
                          {!isViewOnly && (
                            <button
                              type="button"
                              onClick={() => removeController(index)}
                              className="text-red-400 hover:text-red-300"
                            >
                              🗑️
                            </button>
                          )}
                        </div>
                        <div className="space-y-4">
                          <div>
                            <label className="form-label">Controller</label>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => openControllerModal(index)}
                                disabled={isViewOnly}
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
                                  onClick={async () => {
                                    // Unassign from backend
                                    try {
                                      await api.request(`/api/nodes/${controller.node_id}/unassign`, {
                                        method: 'POST',
                                        body: JSON.stringify({ node_category: controller.node_category }),
                                      });
                                    } catch (error) {
                                      console.error('Error unassigning controller:', error);
                                    }
                                    const base = latestFormRef.current || formData;
                                    const updated = (base.controllers || []).map((item, itemIndex) => (
                                      itemIndex === index
                                        ? {
                                          ...item,
                                          node_id: '',
                                          node_name: '',
                                          model: '',
                                          serial: '',
                                          firmware: '',
                                          node_category: '',
                                        }
                                        : item
                                    ));
                                    const next = { ...base, controllers: updated };
                                    latestFormRef.current = next;
                                    setFormData(next);
                                    await autoSaveCabinet(next);
                                  }}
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
                                  const updated = [...formData.controllers];
                                  updated[index].status = e.target.value;
                                  setFormData({ ...formData, controllers: updated });
                                }}
                                className="form-select"
                                disabled={isViewOnly}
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
                                  const updated = [...formData.controllers];
                                  updated[index].notes = e.target.value;
                                  setFormData({ ...formData, controllers: updated });
                                }}
                                rows="2"
                                className="form-textarea"
                                placeholder="Additional notes about this controller"
                                readOnly={isViewOnly}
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

        {/* Power Supplies (Cabinets only) */}
        {isCabinet && (
          <div className="card">
            <SectionHeader
              title="Power Supplies"
              section="power_supplies"
              onAdd={addPowerSupply}
              addLabel="➕ Add Power Supply"
              icon="⚡"
              hideAdd={isViewOnly}
            />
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
                        {!isViewOnly && (
                          <button
                            type="button"
                            onClick={() => removePowerSupply(index)}
                            className="text-red-400 hover:text-red-300"
                          >
                            🗑️
                          </button>
                        )}
                      </div>
                      <div className="space-y-4">
                        {/* Voltage Type */}
                        <div>
                          <label className="form-label">Voltage Type</label>
                          <select
                            value={ps.voltage_type}
                            onChange={(e) => {
                              const updated = [...formData.power_supplies];
                              updated[index].voltage_type = e.target.value;
                              if (updated[index].status !== 'na') {
                                updated[index].status = derivePowerSupplyStatusFromReadings(updated[index]);
                              }
                              const newFormData = { ...formData, power_supplies: updated };
                              setFormData(newFormData);
                              autoSaveCabinet(newFormData);
                            }}
                            className="form-select"
                            disabled={isViewOnly}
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
                                onChange={(e) => handlePowerSupplyVoltageChange(index, 'line_neutral', e.target.value)}
                                readOnly={isViewOnly}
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
                                onChange={(e) => handlePowerSupplyVoltageChange(index, 'line_ground', e.target.value)}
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
                                onChange={(e) => handlePowerSupplyVoltageChange(index, 'neutral_ground', e.target.value)}
                                readOnly={isViewOnly}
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
                            onChange={(e) => handlePowerSupplyVoltageChange(index, 'dc_reading', e.target.value)}
                            readOnly={isViewOnly}
                            className={`form-input ${
                              ps.dc_reading && validateVoltage(ps.dc_reading, 'dc_reading', ps.voltage_type)
                                ? validateVoltage(ps.dc_reading, 'dc_reading', ps.voltage_type).valid
                                  ? 'border-green-500'
                                  : 'border-red-500'
                                : ''
                            }`}
                            placeholder={
                              ps.voltage_type === '24VDC'
                                ? '22.8-25.2V'
                                : ps.voltage_type === '12VDC'
                                ? '11.4-12.6V'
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
                              onChange={async (e) => {
                                const status = e.target.value;
                                const updated = [...formData.power_supplies];
                                updated[index] = { ...updated[index], status };
                                const newFormData = { ...formData, power_supplies: updated };
                                setFormData(newFormData);
                                await autoSaveCabinet(newFormData);
                              }}
                              className="form-select"
                              disabled={isViewOnly}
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
                                const updated = [...formData.power_supplies];
                                updated[index].comments = e.target.value;
                                setFormData({ ...formData, power_supplies: updated });
                              }}
                              readOnly={isViewOnly}
                              className="form-input"
                              placeholder="Additional notes..."
                            />
                          </div>
                        </div>
                        <div className="mt-3">
                          <label className="flex items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={Boolean(ps.psu_dead)}
                              onChange={(e) => handlePowerSupplyPsuDeadChange(index, e.target.checked)}
                              disabled={isViewOnly}
                              className="form-checkbox"
                            />
                            <span className="text-gray-200 text-sm">PSU Dead / Failed</span>
                          </label>
                          <p className="text-xs text-gray-500 mt-1 ml-6">
                            Hardware failure only — separate from measurement FAIL (e.g. neutral-to-ground out of spec sets Status to FAIL automatically).
                          </p>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          </div>
        )}

        {/* Workstations Section (Racks only) */}
        {isRack && (
          <div className="card">
            <SectionHeader
              title="Workstations"
              section="workstations"
              onAdd={addWorkstation}
              addLabel="➕ Add Workstation"
              icon="🖥️"
              hideAdd={isViewOnly}
            />
            {!collapsed.workstations && (
              <div className="card-body">
                {formData.workstations.length === 0 ? (
                  <p className="text-gray-400 text-sm">No workstations assigned yet.</p>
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
                        <div>
                          <label className="form-label">Assign Workstation</label>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => openWorkstationModal(index)}
                              className={`flex-1 btn ${
                                ws.node_id ? 'btn-success' : 'btn-secondary'
                              } text-left justify-start`}
                            >
                              {ws.node_id
                                ? `${ws.node_name}`
                                : 'Select Workstation'}
                            </button>
                            {ws.node_id && (
                              <button
                                type="button"
                                onClick={() => {
                                  const updated = [...formData.workstations];
                                  updated[index] = { id: ws.id, node_id: '', node_name: '', model: '', serial: '', notes: '' };
                                  setFormData({ ...formData, workstations: updated });
                                }}
                                className="btn btn-secondary"
                              >
                                Clear
                              </button>
                            )}
                          </div>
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
                              const updated = [...formData.workstations];
                              updated[index].notes = e.target.value;
                              setFormData({ ...formData, workstations: updated });
                            }}
                            onBlur={() => autoSaveCabinet()}
                            rows="2"
                            className="form-textarea"
                            placeholder="Additional notes..."
                            readOnly={isViewOnly}
                          ></textarea>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {availableWorkstations.length === 0 && (
                  <div className="bg-blue-900/30 border border-blue-500 rounded-lg p-4 mt-4">
                    <p className="text-blue-200 text-sm">
                      💡 No available workstation nodes. Import nodes from customer profile.
                    </p>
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
                {!isViewOnly && (
                  <>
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
                      onClick={addMediaConverter}
                      className="btn btn-secondary btn-sm text-xs"
                    >
                      ➕ Media Converter
                    </button>
                    <button
                      type="button"
                      onClick={addPowerInjectedBaseplate}
                      className="btn btn-secondary btn-sm text-xs"
                    >
                      ➕ Carrier/Baseplate
                    </button>
                  </>
                )}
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
                        <div key={block.id || index} className="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
                          <div className="flex justify-between items-start mb-3">
                            <input
                              type="text"
                              value={block.type || ''}
                              onChange={(e) => {
                                const updated = [...formData.distribution_blocks];
                                updated[index].type = e.target.value;
                                setFormData({ ...formData, distribution_blocks: updated });
                              }}
                              className="form-input flex-1 max-w-[200px]"
                              placeholder="Block type/description"
                              readOnly={isViewOnly}
                            />
                            {!isViewOnly && (
                              <button
                                type="button"
                                onClick={() => removeDistributionBlock(index)}
                                className="text-red-400 hover:text-red-300"
                              >
                                🗑️
                              </button>
                            )}
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                              <label className="form-label text-xs">Voltage Type</label>
                              <select
                                value={block.voltage_type || '24VDC'}
                                onChange={(e) => {
                                  const updated = [...formData.distribution_blocks];
                                  updated[index].voltage_type = e.target.value;
                                  const v = validateVoltage(updated[index].dc_reading, 'dc_reading', updated[index].voltage_type);
                                  updated[index].status = v ? (v.valid ? 'pass' : 'fail') : '';
                                  setFormData({ ...formData, distribution_blocks: updated });
                                  autoSaveCabinet({ ...formData, distribution_blocks: updated });
                                }}
                                className="form-select"
                                disabled={isViewOnly}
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
                                value={block.dc_reading ?? ''}
                                onChange={(e) => {
                                  const updated = [...formData.distribution_blocks];
                                  updated[index].dc_reading = e.target.value;
                                  const v = validateVoltage(updated[index].dc_reading, 'dc_reading', updated[index].voltage_type);
                                  updated[index].status = v ? (v.valid ? 'pass' : 'fail') : '';
                                  setFormData({ ...formData, distribution_blocks: updated });
                                }}
                                onBlur={() => autoSaveCabinet()}
                                readOnly={isViewOnly}
                                className={`form-input ${
                                  block.dc_reading && validateVoltage(block.dc_reading, 'dc_reading', block.voltage_type)
                                    ? validateVoltage(block.dc_reading, 'dc_reading', block.voltage_type).valid
                                      ? 'border-green-500'
                                      : 'border-red-500'
                                    : ''
                                }`}
                                placeholder={
                                  (block.voltage_type || '24VDC') === '24VDC' ? '22.8-25.2V' : '11.4-12.6V'
                                }
                              />
                              {block.dc_reading && validateVoltage(block.dc_reading, 'dc_reading', block.voltage_type) && (
                                <div className={`text-xs mt-1 ${
                                  validateVoltage(block.dc_reading, 'dc_reading', block.voltage_type).valid
                                    ? 'text-green-400'
                                    : 'text-red-400'
                                }`}>
                                  {validateVoltage(block.dc_reading, 'dc_reading', block.voltage_type).message}
                                </div>
                              )}
                            </div>
                          </div>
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
                            {!isViewOnly && (
                              <button
                                type="button"
                                onClick={() => removeDiode(index)}
                                className="text-red-400 hover:text-red-300"
                              >
                                🗑️
                              </button>
                            )}
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                              <label className="form-label text-xs">Voltage Type</label>
                              <select
                                value={diode.voltage_type || '24VDC'}
                                onChange={(e) => {
                                  const updated = [...formData.diodes];
                                  updated[index].voltage_type = e.target.value;
                                  const v = validateVoltage(updated[index].dc_reading, 'dc_reading', updated[index].voltage_type);
                                  updated[index].status = v ? (v.valid ? 'pass' : 'fail') : '';
                                  setFormData({ ...formData, diodes: updated });
                                  autoSaveCabinet({ ...formData, diodes: updated });
                                }}
                                className="form-select"
                                disabled={isViewOnly}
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
                                  const updated = [...formData.diodes];
                                  updated[index].dc_reading = e.target.value;
                                  const v = validateVoltage(updated[index].dc_reading, 'dc_reading', updated[index].voltage_type);
                                  updated[index].status = v ? (v.valid ? 'pass' : 'fail') : '';
                                  setFormData({ ...formData, diodes: updated });
                                }}
                                onBlur={() => autoSaveCabinet()}
                                readOnly={isViewOnly}
                                className={`form-input ${
                                  diode.dc_reading && validateVoltage(diode.dc_reading, 'dc_reading', diode.voltage_type)
                                    ? validateVoltage(diode.dc_reading, 'dc_reading', diode.voltage_type).valid
                                      ? 'border-green-500'
                                      : 'border-red-500'
                                    : ''
                                }`}
                                placeholder={
                                  diode.voltage_type === '24VDC' ? '22.8-25.2V' : '11.4-12.6V'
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
                
                {/* Media Converters */}
                {formData.media_converters.length > 0 && (
                  <div>
                    <h4 className="text-gray-300 font-medium mb-3">Media Converters</h4>
                    <div className="space-y-3">
                      {formData.media_converters.map((mc, index) => (
                        <div key={mc.id || index} className="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
                          <div className="flex justify-between items-start mb-3">
                            <input
                              type="text"
                              value={mc.mc_name || ''}
                              onChange={(e) => {
                                const updated = [...formData.media_converters];
                                updated[index].mc_name = e.target.value;
                                setFormData({ ...formData, media_converters: updated });
                              }}
                              onBlur={() => autoSaveCabinet()}
                              className="form-input flex-1 max-w-[200px]"
                              placeholder="MC name/description"
                              readOnly={isViewOnly}
                            />
                            {!isViewOnly && (
                              <button
                                type="button"
                                onClick={() => removeMediaConverter(index)}
                                className="text-red-400 hover:text-red-300"
                              >
                                🗑️
                              </button>
                            )}
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                              <label className="form-label text-xs">Voltage Type</label>
                              <select
                                value={mc.voltage_type || '24VDC'}
                                onChange={(e) => {
                                  const updated = [...formData.media_converters];
                                  updated[index].voltage_type = e.target.value;
                                  const v = validateVoltage(updated[index].dc_reading, 'dc_reading', updated[index].voltage_type);
                                  updated[index].status = v ? (v.valid ? 'pass' : 'fail') : '';
                                  setFormData({ ...formData, media_converters: updated });
                                  autoSaveCabinet({ ...formData, media_converters: updated });
                                }}
                                className="form-select"
                                disabled={isViewOnly}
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
                                value={mc.dc_reading ?? ''}
                                onChange={(e) => {
                                  const updated = [...formData.media_converters];
                                  updated[index].dc_reading = e.target.value;
                                  const v = validateVoltage(updated[index].dc_reading, 'dc_reading', updated[index].voltage_type);
                                  updated[index].status = v ? (v.valid ? 'pass' : 'fail') : '';
                                  setFormData({ ...formData, media_converters: updated });
                                }}
                                onBlur={() => autoSaveCabinet()}
                                readOnly={isViewOnly}
                                className={`form-input ${
                                  mc.dc_reading && validateVoltage(mc.dc_reading, 'dc_reading', mc.voltage_type)
                                    ? validateVoltage(mc.dc_reading, 'dc_reading', mc.voltage_type).valid
                                      ? 'border-green-500'
                                      : 'border-red-500'
                                    : ''
                                }`}
                                placeholder={
                                  (mc.voltage_type || '24VDC') === '24VDC' ? '22.8-25.2V' : '11.4-12.6V'
                                }
                              />
                              {mc.dc_reading && validateVoltage(mc.dc_reading, 'dc_reading', mc.voltage_type) && (
                                <div className={`text-xs mt-1 ${
                                  validateVoltage(mc.dc_reading, 'dc_reading', mc.voltage_type).valid
                                    ? 'text-green-400'
                                    : 'text-red-400'
                                }`}>
                                  {validateVoltage(mc.dc_reading, 'dc_reading', mc.voltage_type).message}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Power Injected Baseplates */}
                {formData.power_injected_baseplates.length > 0 && (
                  <div>
                    <h4 className="text-gray-300 font-medium mb-3">Carrier/Baseplates</h4>
                    <div className="space-y-3">
                      {formData.power_injected_baseplates.map((pib, index) => (
                        <div key={pib.id || index} className="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
                          <div className="flex justify-between items-start mb-3">
                            <input
                              type="text"
                              value={pib.pib_name || ''}
                              onChange={(e) => {
                                const updated = [...formData.power_injected_baseplates];
                                updated[index].pib_name = e.target.value;
                                setFormData({ ...formData, power_injected_baseplates: updated });
                              }}
                              onBlur={() => autoSaveCabinet()}
                              className="form-input flex-1 max-w-[200px]"
                              placeholder="Carrier/Baseplate name (optional)"
                              readOnly={isViewOnly}
                            />
                            {!isViewOnly && (
                              <button
                                type="button"
                                onClick={() => removePowerInjectedBaseplate(index)}
                                className="text-red-400 hover:text-red-300"
                              >
                                🗑️
                              </button>
                            )}
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                              <label className="form-label text-xs">Voltage Type</label>
                              <select
                                value={pib.voltage_type || '24VDC'}
                                onChange={(e) => {
                                  const updated = [...formData.power_injected_baseplates];
                                  updated[index].voltage_type = e.target.value;
                                  const v = validateVoltage(updated[index].dc_reading, 'dc_reading', updated[index].voltage_type);
                                  updated[index].status = v ? (v.valid ? 'pass' : 'fail') : '';
                                  setFormData({ ...formData, power_injected_baseplates: updated });
                                  autoSaveCabinet({ ...formData, power_injected_baseplates: updated });
                                }}
                                className="form-select"
                                disabled={isViewOnly}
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
                                value={pib.dc_reading ?? ''}
                                onChange={(e) => {
                                  const updated = [...formData.power_injected_baseplates];
                                  updated[index].dc_reading = e.target.value;
                                  const v = validateVoltage(updated[index].dc_reading, 'dc_reading', updated[index].voltage_type);
                                  updated[index].status = v ? (v.valid ? 'pass' : 'fail') : '';
                                  setFormData({ ...formData, power_injected_baseplates: updated });
                                }}
                                onBlur={() => autoSaveCabinet()}
                                readOnly={isViewOnly}
                                className={`form-input ${
                                  pib.dc_reading && validateVoltage(pib.dc_reading, 'dc_reading', pib.voltage_type)
                                    ? validateVoltage(pib.dc_reading, 'dc_reading', pib.voltage_type).valid
                                      ? 'border-green-500'
                                      : 'border-red-500'
                                    : ''
                                }`}
                                placeholder={
                                  (pib.voltage_type || '24VDC') === '24VDC' ? '22.8-25.2V' : '11.4-12.6V'
                                }
                              />
                              {pib.dc_reading && validateVoltage(pib.dc_reading, 'dc_reading', pib.voltage_type) && (
                                <div className={`text-xs mt-1 ${
                                  validateVoltage(pib.dc_reading, 'dc_reading', pib.voltage_type).valid
                                    ? 'text-green-400'
                                    : 'text-red-400'
                                }`}>
                                  {validateVoltage(pib.dc_reading, 'dc_reading', pib.voltage_type).message}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {formData.distribution_blocks.length === 0 && formData.diodes.length === 0 &&
                 formData.media_converters.length === 0 && formData.power_injected_baseplates.length === 0 && (
                  <p className="text-gray-400 text-sm">No distribution blocks, diodes, media converters, or power injected baseplates added yet.</p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Network Equipment */}
        <div className="card">
          <SectionHeader
            title="Network Equipment"
            section="network"
            onAdd={addNetworkEquipment}
            addLabel="➕ Add Equipment"
            icon="🌐"
            hideAdd={isViewOnly}
          />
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
                        {!isViewOnly && (
                          <button
                            type="button"
                            onClick={() => removeNetworkEquipment(index)}
                            className="text-red-400 hover:text-red-300"
                          >
                            🗑️
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {/* Assign Switch from Nodes */}
                        {availableSwitches.length > 0 && (
                          <div className="md:col-span-2">
                            <label className="form-label">Assign Smart Switch from Nodes</label>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => openSwitchModal(index)}
                                disabled={isViewOnly}
                                className="btn btn-secondary flex-1 text-left"
                              >
                                {equipment.node_id
                                  ? `[Switch] ${equipment.node_name}`
                                  : 'Select Switch from Nodes'}
                              </button>
                              {equipment.node_id && (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    // Unassign from backend
                                    try {
                                      await api.request(`/api/nodes/${equipment.node_id}/unassign`, {
                                        method: 'POST',
                                        body: JSON.stringify({ node_category: equipment.node_category }),
                                      });
                                    } catch (error) {
                                      console.error('Error unassigning switch:', error);
                                    }
                                    const base = latestFormRef.current || formData;
                                    const updated = (base.network_equipment || []).map((item, itemIndex) => (
                                      itemIndex === index
                                        ? {
                                          ...item,
                                          node_id: '',
                                          node_name: '',
                                          node_category: '',
                                        }
                                        : item
                                    ));
                                    const next = { ...base, network_equipment: updated };
                                    latestFormRef.current = next;
                                    setFormData(next);
                                    await autoSaveCabinet(next);
                                  }}
                                  disabled={isViewOnly}
                                  className="btn btn-danger"
                                  title="Unassign switch"
                                >
                                  ✖
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                        
                        <div>
                          <label className="form-label">Equipment Type</label>
                          <select
                            value={equipment.equipment_type}
                            onChange={(e) => {
                              const updated = [...formData.network_equipment];
                              updated[index].equipment_type = e.target.value;
                              // Clear model if type changes
                              if (e.target.value !== updated[index].equipment_type) {
                                updated[index].model_number = '';
                              }
                              setFormData({ ...formData, network_equipment: updated });
                            }}
                            className="form-select"
                            disabled={isViewOnly}
                          >
                            <option value="">Select...</option>
                            <option value="Switch">Switch</option>
                            <option value="Router">Router</option>
                            <option value="Firewall">Firewall</option>
                            <option value="Wireless Controller">Wireless Controller</option>
                            <option value="Other">Other</option>
                          </select>
                        </div>
                        <div>
                          <label className="form-label">Model Number</label>
                          {equipment.equipment_type && networkEquipmentModels.find(m => m.type === equipment.equipment_type)?.models.length > 0 ? (
                            <div className="space-y-2">
                              {(() => {
                                const switchModels = networkEquipmentModels.find(m => m.type === equipment.equipment_type)?.models || [];
                                const isCustomValue = equipment.model_number && equipment.model_number !== '__custom__' && !switchModels.includes(equipment.model_number);
                              return (
                              <>
                              <select
                                value={equipment.model_number || ''}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  const updated = [...formData.network_equipment];
                                  updated[index].model_number = v;
                                  setFormData({ ...formData, network_equipment: updated });
                                }}
                                className="form-select"
                                disabled={isViewOnly}
                              >
                                <option value="">Select or enter custom...</option>
                                {switchModels.map(model => (
                                  <option key={model} value={model}>{model}</option>
                                ))}
                                {isCustomValue && <option value={equipment.model_number}>{equipment.model_number}</option>}
                                <option value="__custom__">Custom Model...</option>
                              </select>
                              {(equipment.model_number === '__custom__' || isCustomValue) && (
                                <input
                                  type="text"
                                  placeholder="Enter custom model"
                                  value={equipment.model_number === '__custom__' ? '' : (equipment.model_number || '')}
                                  readOnly={isViewOnly}
                                  onChange={(e) => {
                                    const updated = [...formData.network_equipment];
                                    updated[index].model_number = e.target.value;
                                    setFormData({ ...formData, network_equipment: updated });
                                  }}
                                  onBlur={async (e) => {
                                    const customModel = (e.target.value || '').trim();
                                    if (customModel && equipment.equipment_type === 'Switch' && customer?.id) {
                                      try {
                                        await api.request(`/api/customers/${customer.id}/custom-models`, {
                                          method: 'POST',
                                          body: JSON.stringify({ equipment_type: 'Switch', model_name: customModel })
                                        });
                                        await loadCustomModels();
                                      } catch (err) {
                                        console.error('Error saving custom model:', err);
                                      }
                                    }
                                  }}
                                  className="form-input"
                                />
                              )}
                              </>
                              );
                              })()}
                            </div>
                          ) : (
                            <input
                              type="text"
                              value={equipment.model_number || ''}
                              onChange={(e) => {
                                const updated = [...formData.network_equipment];
                                updated[index].model_number = e.target.value;
                                setFormData({ ...formData, network_equipment: updated });
                              }}
                              className="form-input"
                              placeholder="e.g., Cisco 2960"
                              readOnly={isViewOnly}
                            />
                          )}
                        </div>
                        <div>
                          <label className="form-label">Port Count</label>
                          <input
                            type="number"
                            value={equipment.port_count}
                            onChange={(e) => {
                              const updated = [...formData.network_equipment];
                              updated[index].port_count = e.target.value;
                              setFormData({ ...formData, network_equipment: updated });
                            }}
                            className="form-input"
                            placeholder="e.g., 24"
                            readOnly={isViewOnly}
                          />
                        </div>
                        <div>
                          <label className="form-label">Condition</label>
                          <select
                            value={equipment.condition}
                            onChange={(e) => {
                              const updated = [...formData.network_equipment];
                              updated[index].condition = e.target.value;
                              setFormData({ ...formData, network_equipment: updated });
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
                        {equipment.node_id && equipment.firmware && (
                          <div>
                            <label className="form-label">Software Rev.</label>
                            <input
                              type="text"
                              value={equipment.firmware}
                              readOnly
                              className="form-input bg-gray-700/50 text-gray-400 cursor-default"
                            />
                          </div>
                        )}
                        <div className="md:col-span-2">
                          <label className="form-label">Comments</label>
                          <input
                            type="text"
                            value={equipment.comments}
                            onChange={(e) => {
                              const updated = [...formData.network_equipment];
                              updated[index].comments = e.target.value;
                              setFormData({ ...formData, network_equipment: updated });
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

        {/* Rack Equipment Checklist (Racks only) */}
        {isRack && (
          <div className="card">
            <SectionHeader title="Equipment Checklist" section="rack_equipment" icon="✅" />
            {!collapsed.rack_equipment && (
              <div className="card-body">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      id="rack_has_ups"
                      checked={formData.rack_has_ups || false}
                      onChange={(e) => updateFormData('rack_has_ups', e.target.checked, true)}
                      disabled={isViewOnly}
                      className="form-checkbox h-5 w-5 text-blue-600 rounded"
                    />
                    <label htmlFor="rack_has_ups" className="text-gray-200 cursor-pointer">
                      UPS (Uninterruptible Power Supply)
                    </label>
                  </div>
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      id="rack_has_hmi"
                      checked={formData.rack_has_hmi || false}
                      onChange={(e) => updateFormData('rack_has_hmi', e.target.checked, true)}
                      disabled={isViewOnly}
                      className="form-checkbox h-5 w-5 text-blue-600 rounded"
                    />
                    <label htmlFor="rack_has_hmi" className="text-gray-200 cursor-pointer">
                      HMI (Human Machine Interface)
                    </label>
                  </div>
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      id="rack_has_kvm"
                      checked={formData.rack_has_kvm || false}
                      onChange={(e) => updateFormData('rack_has_kvm', e.target.checked, true)}
                      disabled={isViewOnly}
                      className="form-checkbox h-5 w-5 text-blue-600 rounded"
                    />
                    <label htmlFor="rack_has_kvm" className="text-gray-200 cursor-pointer">
                      KVM Switch
                    </label>
                  </div>
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      id="rack_has_monitor"
                      checked={formData.rack_has_monitor || false}
                      onChange={(e) => updateFormData('rack_has_monitor', e.target.checked, true)}
                      disabled={isViewOnly}
                      className="form-checkbox h-5 w-5 text-blue-600 rounded"
                    />
                    <label htmlFor="rack_has_monitor" className="text-gray-200 cursor-pointer">
                      Monitor/Display
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Inspection Checklist (Cabinets only) */}
        {isCabinet && (
          <div className="card">
            <SectionHeader title="Inspection Checklist" section="inspection" icon="✅" />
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
                    <span className="form-label" id={`check-${item.key}`}>{item.label}</span>
                    <PassFailToggle
                      labelledBy={`check-${item.key}`}
                      value={formData.inspection[item.key] || ''}
                      onChange={(value) => updateInspection(item.key, value)}
                      disabled={isViewOnly}
                    />
                    {item.key === 'cabinet_fans' && (formData.inspection.cabinet_fans || '') === 'fail' && (
                      <div className="mt-3 pl-2 border-l-2 border-red-500 space-y-3">
                        {(formData.inspection.fan_failures || []).length === 0 && (
                          <p className="text-xs text-gray-500">No failed fans logged yet. Use + Add below.</p>
                        )}
                        {(formData.inspection.fan_failures || []).map((f, i) => (
                          <div key={i} className="grid grid-cols-1 md:grid-cols-2 gap-3 items-end bg-gray-800/50 rounded-lg p-3">
                            <div>
                              <label className="form-label text-sm">Fan {i + 1} (description/location)</label>
                              <input
                                type="text"
                                value={f.fan || ''}
                                onChange={(e) => updateFanFailure(i, 'fan', e.target.value)}
                                className="form-input"
                                placeholder="e.g. Top rear fan"
                                disabled={isViewOnly}
                              />
                            </div>
                            <div>
                              <label className="form-label text-sm">Part #</label>
                              <input
                                type="text"
                                value={f.part_number || ''}
                                onChange={(e) => updateFanFailure(i, 'part_number', e.target.value)}
                                className="form-input"
                                placeholder="Replacement part number"
                                disabled={isViewOnly}
                              />
                            </div>
                            {!isViewOnly && (
                              <div className="md:col-span-2 flex justify-end">
                                <button
                                  type="button"
                                  onClick={() => removeFanFailure(i)}
                                  className="text-xs text-red-400 hover:text-red-300"
                                >
                                  Remove
                                </button>
                              </div>
                            )}
                          </div>
                        ))}
                        {!isViewOnly && (
                          <button
                            type="button"
                            onClick={addFanFailure}
                            className="btn btn-secondary btn-sm text-xs"
                          >
                            + Add failed fan
                          </button>
                        )}
                      </div>
                    )}
                    {item.key === 'ground_inspection' && (formData.inspection.ground_inspection || '') === 'fail' && (
                      <div className="mt-3 pl-2 border-l-2 border-red-500">
                        <label className="form-label text-sm">Reason / Details</label>
                        <input
                          type="text"
                          value={formData.inspection.ground_fail_reason || ''}
                          onChange={(e) => updateInspection('ground_fail_reason', e.target.value)}
                          className="form-input"
                          placeholder="Describe the grounding issue"
                          disabled={isViewOnly}
                        />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          </div>
        )}

        <CabinetPhotos cabinetId={id} readOnly={isViewOnly} showMessage={showMessage} />

        {/* Comments */}
        <div className="card">
          <SectionHeader title="Comments & Notes" section="comments" icon="💬" />
          {!collapsed.comments && (
            <div className="card-body">
              <textarea
                value={formData.comments}
                onChange={(e) => updateFormData('comments', e.target.value)}
                rows="6"
                className="form-textarea"
                placeholder="Enter any additional notes, observations, or issues found during inspection..."
                readOnly={isViewOnly}
              ></textarea>
            </div>
          )}
        </div>
      </form>
      <div className="h-24" aria-hidden />

      {!isSessionLocked(session) && saveState.status === 'error' && (
        <div className="fixed bottom-8 left-4 right-4 z-40 flex justify-center sm:left-8 sm:right-auto">
          <SaveStatus {...saveState} onRetry={saveState.retryNow} />
        </div>
      )}

      {/* Floating Save Button */}
      <div className="fixed bottom-8 right-8 flex gap-3 z-40">
        <button
          onClick={handleGeneratePDF}
          className="btn btn-warning shadow-2xl"
          disabled={reportOpen && !reportError}
        >
          📄 Generate PDF
        </button>
        <button
          onClick={handleSave}
          disabled={saving || isSessionLocked(session)}
          className="btn btn-success shadow-2xl"
        >
          {saving ? '💾 Saving...' : '💾 Save All'}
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
                      onClick={() => {
                        if (!controller._effectivelyUsed) {
                          setSelectedControllerId(controller.id);
                        }
                      }}
                      className={`p-4 rounded-lg border transition-all ${
                        controller._effectivelyUsed
                          ? 'opacity-50 cursor-not-allowed'
                          : 'cursor-pointer'
                      } ${
                        selectedControllerId === controller.id && !controller._effectivelyUsed
                          ? 'bg-blue-900/50 border-blue-500'
                          : 'bg-gray-700/30 border-gray-600 hover:border-gray-500'
                      }`}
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
                              Assigned to: {controller.assigned_cabinet_name}
                            </div>
                          )}
                          {controller._isUsedInForm && !controller.assigned_cabinet_name && (
                            <div className="text-sm text-yellow-400 mt-1">
                              Already selected in this cabinet
                            </div>
                          )}
                        </div>
                        <div className="ml-4">
                          {controller._effectivelyUsed ? (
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

      {/* Switch Selection Modal */}
      {showSwitchModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-4xl w-full mx-4 border border-gray-700 max-h-[90vh] flex flex-col">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center flex-shrink-0">
              <h3 className="text-lg font-semibold text-gray-100">Select Smart Switch</h3>
              <button
                onClick={() => {
                  setShowSwitchModal(false);
                  setCurrentSwitchIndex(null);
                  setSelectedSwitchId(null);
                }}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>

            <div className="px-6 py-4 border-b border-gray-700 flex-shrink-0">
              <input
                type="text"
                placeholder="Search switches by name, model, or serial..."
                value={switchSearchTerm}
                onChange={(e) => setSwitchSearchTerm(e.target.value)}
                className="form-input"
              />
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-4">
              <div className="space-y-3">
                {filteredSwitchesForModal.length === 0 ? (
                  <div className="text-center py-8 text-gray-400">
                    {switchSearchTerm
                      ? 'No switches match your search'
                      : 'No available switches found'}
                  </div>
                ) : (
                  filteredSwitchesForModal.map((switchNode) => (
                    <div
                      key={switchNode.id}
                      onClick={() => {
                        if (!switchNode._effectivelyUsed) {
                          setSelectedSwitchId(switchNode.id);
                        }
                      }}
                      className={`p-4 rounded-lg border transition-all ${
                        switchNode._effectivelyUsed
                          ? 'opacity-50 cursor-not-allowed'
                          : 'cursor-pointer'
                      } ${
                        selectedSwitchId === switchNode.id && !switchNode._effectivelyUsed
                          ? 'bg-blue-900/50 border-blue-500'
                          : 'bg-gray-700/30 border-gray-600 hover:border-gray-500'
                      }`}
                    >
                      <div className="flex justify-between items-start">
                        <div className="flex-1">
                          <div className="font-medium text-gray-100">
                            [{switchNode.node_type}] {switchNode.node_name}
                          </div>
                          <div className="text-sm text-gray-400 mt-1">
                            Model: {switchNode.model || 'Unknown'} | Serial: {switchNode.serial || 'No Serial'}
                          </div>
                          {switchNode.assigned_cabinet_name && (
                            <div className="text-sm text-yellow-400 mt-1">
                              Assigned to: {switchNode.assigned_cabinet_name}
                            </div>
                          )}
                          {switchNode._isUsedInForm && !switchNode.assigned_cabinet_name && (
                            <div className="text-sm text-yellow-400 mt-1">
                              Already selected in this cabinet
                            </div>
                          )}
                        </div>
                        <div className="ml-4 flex flex-col items-end gap-1">
                          {switchNode._effectivelyUsed ? (
                            <span className="badge badge-yellow text-xs">Used</span>
                          ) : (
                            <span className="badge badge-green text-xs">Available</span>
                          )}
                          {selectedSwitchId === switchNode.id && !switchNode._effectivelyUsed && (
                            <span className="text-green-400 text-xl">✓</span>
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
                  setShowSwitchModal(false);
                  setCurrentSwitchIndex(null);
                  setSelectedSwitchId(null);
                }}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={selectSwitchFromModal}
                disabled={selectedSwitchId === null}
                className="btn btn-primary"
              >
                Select Switch
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Workstation Selection Modal */}
      {showWorkstationModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-4xl w-full mx-4 border border-gray-700 max-h-[90vh] flex flex-col">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center flex-shrink-0">
              <div>
                <h3 className="text-lg font-semibold text-gray-100">
                  {currentWorkstationIndex !== null ? 'Select Workstation' : 'Add Workstations'}
                </h3>
                {currentWorkstationIndex === null && (
                  <p className="text-sm text-gray-400 mt-0.5">Check multiple workstations to add them all at once</p>
                )}
              </div>
              <button
                onClick={() => {
                  setShowWorkstationModal(false);
                  setCurrentWorkstationIndex(null);
                  setSelectedWorkstationId(null);
                  setSelectedWorkstationIds(new Set());
                }}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>

            <div className="px-6 py-4 border-b border-gray-700 flex-shrink-0">
              <input
                type="text"
                placeholder="🔍 Search workstations by name, model, or serial..."
                value={workstationSearchTerm}
                onChange={(e) => setWorkstationSearchTerm(e.target.value)}
                className="form-input"
              />
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-4">
              <div className="space-y-3">
                {(() => {
                  const filtered = availableWorkstations.filter((ws) =>
                    ws.node_name?.toLowerCase().includes(workstationSearchTerm.toLowerCase()) ||
                    ws.model?.toLowerCase().includes(workstationSearchTerm.toLowerCase()) ||
                    ws.serial?.toLowerCase().includes(workstationSearchTerm.toLowerCase())
                  ).map((ws) => ({
                    ...ws,
                    _isUsedInForm: usedWorkstationIds.has(ws.id),
                    _effectivelyUsed: !!ws.assigned_cabinet_id || usedWorkstationIds.has(ws.id) || sessionOtherWorkstationIds.has(ws.id),
                  }));
                  return filtered.length === 0 ? (
                  <div className="text-center py-8 text-gray-400">
                    {workstationSearchTerm
                      ? 'No workstations match your search'
                      : 'No available workstations found'}
                  </div>
                ) : (
                  filtered.map((ws) => {
                    const isMultiMode = currentWorkstationIndex === null;
                    const isChecked = isMultiMode
                      ? selectedWorkstationIds.has(ws.id)
                      : selectedWorkstationId === ws.id;
                    return (
                      <div
                        key={ws.id}
                        onClick={() => {
                          if (ws._effectivelyUsed) return;
                          if (isMultiMode) {
                            setSelectedWorkstationIds((prev) => {
                              const next = new Set(prev);
                              next.has(ws.id) ? next.delete(ws.id) : next.add(ws.id);
                              return next;
                            });
                          } else {
                            setSelectedWorkstationId(ws.id);
                          }
                        }}
                        className={`p-4 rounded-lg border transition-all ${
                          ws._effectivelyUsed
                            ? 'opacity-50 cursor-not-allowed'
                            : 'cursor-pointer'
                        } ${
                          isChecked && !ws._effectivelyUsed
                            ? 'bg-blue-900/50 border-blue-500'
                            : 'bg-gray-700/30 border-gray-600 hover:border-gray-500'
                        }`}
                      >
                        <div className="flex justify-between items-start">
                          <div className="flex items-center gap-3 flex-1">
                            {isMultiMode && (
                              <input
                                type="checkbox"
                                readOnly
                                checked={isChecked && !ws._effectivelyUsed}
                                disabled={ws._effectivelyUsed}
                                className="w-4 h-4 accent-blue-500 cursor-pointer"
                              />
                            )}
                            <div className="flex-1">
                              <div className="font-medium text-gray-100">
                                [{ws.node_type}] {ws.node_name}
                              </div>
                              <div className="text-sm text-gray-400 mt-1">
                                Model: {ws.model || 'Unknown'} | Serial: {ws.serial || 'No Serial'}
                              </div>
                              {ws.assigned_cabinet_name && (
                                <div className="text-sm text-yellow-400 mt-1">
                                  Assigned to: {ws.assigned_cabinet_name}
                                </div>
                              )}
                              {ws._isUsedInForm && !ws.assigned_cabinet_name && (
                                <div className="text-sm text-yellow-400 mt-1">
                                  Already selected in this rack
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="ml-4 flex flex-col items-end gap-1">
                            {ws._effectivelyUsed ? (
                              <span className="badge badge-yellow text-xs">Used</span>
                            ) : (
                              <span className="badge badge-green text-xs">Available</span>
                            )}
                            {!isMultiMode && isChecked && !ws._effectivelyUsed && (
                              <span className="text-green-400 text-xl">✓</span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                );
                })()}
              </div>
            </div>

            <div className="px-6 py-4 border-t border-gray-700 flex justify-between items-center flex-shrink-0">
              {currentWorkstationIndex === null && selectedWorkstationIds.size > 0 && (
                <span className="text-sm text-blue-300">{selectedWorkstationIds.size} selected</span>
              )}
              {currentWorkstationIndex !== null && <span />}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setShowWorkstationModal(false);
                    setCurrentWorkstationIndex(null);
                    setSelectedWorkstationId(null);
                    setSelectedWorkstationIds(new Set());
                  }}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                {currentWorkstationIndex !== null ? (
                  <button
                    type="button"
                    onClick={selectWorkstationFromModal}
                    disabled={selectedWorkstationId === null}
                    className="btn btn-primary"
                  >
                    Select Workstation
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={selectMultipleWorkstationsFromModal}
                    disabled={selectedWorkstationIds.size === 0}
                    className="btn btn-primary"
                  >
                    Add {selectedWorkstationIds.size > 0 ? `${selectedWorkstationIds.size} ` : ''}Workstation{selectedWorkstationIds.size !== 1 ? 's' : ''}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
