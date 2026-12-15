import { useState, useEffect, lazy, Suspense } from 'react';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom';
import {
  FileText,
  Upload,
  Plus,
  Box,
  MapPin,
  Check,
  CheckCircle2,
  Clock,
  Cpu,
  ArrowLeft,
  ArrowRight,
  Trash2,
  Columns2,
  Pencil,
  CalendarClock,
  Play,
  Copy,
  Download,
  Inbox,
  Monitor,
  MoreHorizontal,
  Network,
  Plug,
  Search,
  Zap,
} from 'lucide-react';
import { formatScheduledDate, scheduleCountdown } from '../utils/sessionSchedule';
import { confirmDialog } from '../components/ConfirmDialog';
import FlashMessage, { useFlashMessage } from '../components/FlashMessage';
import SignaturePad from '../components/SignaturePad';
import { rememberLastSession, forgetLastSession } from '../utils/lastSession';
import Layout from '../components/Layout';
import api from '../services/api';
import soundSystem from '../utils/sounds';
import PMNotes from '../components/PMNotes';

// The Equipment and I/O errors editors are large; load them when their tab opens.
const NodeMaintenance = lazy(() => import('../components/NodeMaintenance'));
const DiagnosticsAdvanced = lazy(() => import('../components/DiagnosticsAdvanced'));

function TabLoading() {
  return (
    <div className="flex h-48 items-center justify-center">
      <div className="spinner h-10 w-10" />
    </div>
  );
}
import SessionLaborTimer from '../components/SessionLaborTimer';
import PreparedByPicker, { parsePreparedBy } from '../components/PreparedByPicker';
import UnassignedControllersNotice from '../components/UnassignedControllersNotice';
import ReportLoadingModal from '../components/ReportLoadingModal';

// URL names for the session tabs (?tab=equipment survives a refresh and can be linked).
const TAB_FROM_URL = { cabinets: 'cabinets', equipment: 'nodes', errors: 'diagnostics', notes: 'pm-notes' };
const TAB_TO_URL = { cabinets: 'cabinets', nodes: 'equipment', diagnostics: 'errors', 'pm-notes': 'notes' };

export default function SessionDetailFull() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [session, setSession] = useState(null);
  const [customer, setCustomer] = useState(null);
  const [cabinets, setCabinets] = useState([]);
  const [loading, setLoading] = useState(true);
  const activeTab = TAB_FROM_URL[searchParams.get('tab')] || 'cabinets';
  const setActiveTab = (tab) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (tab === 'cabinets') next.delete('tab');
      else next.set('tab', TAB_TO_URL[tab] || tab);
      return next;
    }, { replace: true });
  };
  const [showNewCabinetModal, setShowNewCabinetModal] = useState(false);
  const [showBulkImportModal, setShowBulkImportModal] = useState(false);
  const [showNewLocationModal, setShowNewLocationModal] = useState(false);
  const [showAddRackModal, setShowAddRackModal] = useState(false);
  const [isRackType, setIsRackType] = useState(false);
  const { message, showMessage, dismiss: dismissMessage } = useFlashMessage();
  const [reportOpen, setReportOpen] = useState(false);
  const [reportError, setReportError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [sortBy, setSortBy] = useState('location');
  const [locations, setLocations] = useState([]);
  const [newLocationName, setNewLocationName] = useState('');
  const [newLocationDescription, setNewLocationDescription] = useState('');
  const [showAssignLocationModal, setShowAssignLocationModal] = useState(false);
  const [assigningCabinetId, setAssigningCabinetId] = useState(null);
  const [selectedLocationId, setSelectedLocationId] = useState('');
  const [showBulkAssignModal, setShowBulkAssignModal] = useState(false);
  const [bulkAssignCabinetIds, setBulkAssignCabinetIds] = useState([]);
  const [bulkAssignLocationId, setBulkAssignLocationId] = useState('');
  const [bulkAssignCabinetFilter, setBulkAssignCabinetFilter] = useState('');
  const [bulkAssignBusy, setBulkAssignBusy] = useState(false);
  const [showManageLocationsModal, setShowManageLocationsModal] = useState(false);
  const [editingLocationId, setEditingLocationId] = useState(null);
  const [editingLocationName, setEditingLocationName] = useState('');
  const [showCompleteSessionModal, setShowCompleteSessionModal] = useState(false);
  const [completeSaveToHistory, setCompleteSaveToHistory] = useState(true);
  const [signoff, setSignoff] = useState({ customer_signoff_name: '', customer_signoff_title: '', customer_signature: '' });
  const [completionWarnings, setCompletionWarnings] = useState([]);
  const [showDuplicateCabinetModal, setShowDuplicateCabinetModal] = useState(false);
  const [duplicatingCabinetId, setDuplicatingCabinetId] = useState(null);
  const [duplicateCabinetName, setDuplicateCabinetName] = useState('');
  const [duplicatePreserveEquipmentLabels, setDuplicatePreserveEquipmentLabels] = useState(false);
  const [duplicateCabinetCopyCount, setDuplicateCabinetCopyCount] = useState(1);

  useEffect(() => {
    loadSessionData();
  }, [id]);

  const loadSessionData = async () => {
    try {
      // The session endpoint already returns cabinets!
      const sessionData = await api.getSession(id);
      
      // If this is an I&I session, redirect to I&I view
      if (sessionData.session_type === 'ii') {
        navigate(`/ii-session/${id}`);
        return;
      }
      
      setSession(sessionData);
      setCabinets(sessionData.cabinets || []);
      setLocations(sessionData.locations || []);
      if ((sessionData.status || 'active') === 'active') {
        rememberLastSession({ id, name: sessionData.session_name, customer: sessionData.customer_name });
      } else if (sessionData.status === 'completed') {
        forgetLastSession(id);
      }
      
      if (sessionData.customer_id) {
        const customerData = await api.getCustomer(sessionData.customer_id);
        setCustomer(customerData);
      }
    } catch (error) {
      console.error('Error loading session:', error);
      showMessage('Error loading session data', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleMakeActive = async () => {
    try {
      const result = await api.activateSession(id);
      if (result.success) {
        soundSystem.playSuccess();
        showMessage('Session is now active', 'success');
        await loadSessionData();
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Could not make the session active', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage(error?.message || 'Could not make the session active', 'error');
    }
  };

  const handleCreateCabinet = async (e) => {
    e.preventDefault();
    const formData = new FormData(e.target);
    const entries = Object.fromEntries(formData);
    const data = {
      ...entries,
      pm_session_id: id,
      cabinet_type: 'cabinet',
      location_id: entries.location_id || undefined,
    };

    try {
      const result = await api.createCabinet(data);
      if (result.success) {
        soundSystem.playSuccess();
        setShowNewCabinetModal(false);
        await loadSessionData();
        // Move the newest cabinet (highest id) to the front
        setCabinets(prev => {
          const sorted = [...prev];
          sorted.sort((a, b) => (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
          return sorted;
        });
        showMessage('Cabinet created successfully', 'success');
        e.target.reset();
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error creating cabinet', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error creating cabinet', 'error');
    }
  };

  const handleCreateRack = async (e) => {
    e.preventDefault();
    const formData = new FormData(e.target);
    const entries = Object.fromEntries(formData);
    const data = {
      ...entries,
      pm_session_id: id,
      cabinet_type: 'rack',
      location_id: entries.location_id || undefined,
    };

    try {
      const result = await api.createCabinet(data);
      if (result.success) {
        soundSystem.playSuccess();
        setShowAddRackModal(false);
        await loadSessionData();
        setCabinets(prev => {
          const sorted = [...prev];
          sorted.sort((a, b) => (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
          return sorted;
        });
        showMessage('Rack created successfully', 'success');
        e.target.reset();
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error creating rack', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error creating rack', 'error');
    }
  };

  const handleBulkImport = async (e) => {
    e.preventDefault();
    const cabinetList = e.target.cabinet_list.value;
    const cabinetNames = cabinetList
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (cabinetNames.length === 0) {
      showMessage('Please enter at least one cabinet location', 'error');
      return;
    }

    try {
      let successCount = 0;
      let errorCount = 0;

      for (const cabinetName of cabinetNames) {
        try {
          const result = await api.createCabinet({
            pm_session_id: id,
            cabinet_name: cabinetName,
          });
          if (result.success) {
            successCount++;
          } else {
            errorCount++;
          }
        } catch (error) {
          errorCount++;
        }
      }

      setShowBulkImportModal(false);
      loadSessionData();

      if (errorCount === 0) {
        soundSystem.playSuccess();
        showMessage(`Successfully imported ${successCount} cabinets`, 'success');
      } else {
        soundSystem.playError();
        showMessage(`Imported ${successCount} cabinets, ${errorCount} failed`, 'info');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error importing cabinets', 'error');
    }
  };

  const handleGeneratePDF = async () => {
    if (reportOpen && !reportError) return;
    setReportError('');
    setReportOpen(true);
    try {
      const result = await api.generateSessionPDF(id);
      if (result.success) {
        soundSystem.playSuccess();
        showMessage('PDF downloaded successfully!', 'success');
        setReportOpen(false);
      } else {
        soundSystem.playError();
        setReportError(result.error || 'Could not generate the report');
      }
    } catch (error) {
      soundSystem.playError();
      setReportError('Could not generate the report');
    }
  };

  const handleExportAllPDFs = async () => {
    if (reportOpen && !reportError) return;
    setReportError('');
    setReportOpen(true);
    try {
      const result = await api.generateSessionPDF(id);
      if (result.success) {
        soundSystem.playSuccess();
        showMessage('Full session PDF downloaded!', 'success');
        setReportOpen(false);
      } else {
        soundSystem.playError();
        setReportError(result.error || 'Could not generate the report');
      }
    } catch (error) {
      soundSystem.playError();
      setReportError('Could not generate the report');
    }
  };

  const handleAddLocation = async (e) => {
    e.preventDefault();
    if (!newLocationName.trim()) {
      showMessage('Location name is required', 'error');
      return;
    }

    try {
      const result = await api.request(`/api/sessions/${id}/locations`, {
        method: 'POST',
        body: JSON.stringify({ 
          location_name: newLocationName.trim(),
          description: newLocationDescription.trim()
        }),
      });

      if (result.success) {
        soundSystem.playSuccess();
        setShowNewLocationModal(false);
        setNewLocationName('');
        setNewLocationDescription('');
        loadSessionData();
        showMessage('Location added successfully', 'success');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error adding location', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error adding location', 'error');
    }
  };

  const handleAssignCabinetToLocation = async () => {
    if (!assigningCabinetId) return;

    try {
      const result = await api.request(`/api/cabinets/${assigningCabinetId}/assign-location`, {
        method: 'POST',
        body: JSON.stringify({ location_id: selectedLocationId || null }),
      });

      if (result.success) {
        soundSystem.playSuccess();
        setShowAssignLocationModal(false);
        setAssigningCabinetId(null);
        setSelectedLocationId('');
        loadSessionData();
        showMessage('Cabinet assigned to location successfully', 'success');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error assigning location', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error assigning location', 'error');
    }
  };

  const openBulkAssignModal = () => {
    setBulkAssignCabinetIds([]);
    setBulkAssignLocationId(locations[0]?.id || '');
    setBulkAssignCabinetFilter('');
    setShowBulkAssignModal(true);
  };

  const toggleBulkCabinet = (cabinetId) => {
    setBulkAssignCabinetIds((prev) =>
      prev.includes(cabinetId) ? prev.filter((id) => id !== cabinetId) : [...prev, cabinetId]
    );
  };

  const handleBulkAssignCabinets = async () => {
    if (!bulkAssignCabinetIds.length) {
      showMessage('Select at least one cabinet on the left', 'error');
      return;
    }
    setBulkAssignBusy(true);
    try {
      const locationId = bulkAssignLocationId || null;
      const results = await Promise.all(
        bulkAssignCabinetIds.map((cabinetId) =>
          api.request(`/api/cabinets/${cabinetId}/assign-location`, {
            method: 'POST',
            body: JSON.stringify({ location_id: locationId }),
          })
        )
      );
      const failed = results.filter((r) => !r?.success);
      if (failed.length) {
        soundSystem.playError();
        showMessage(`Assigned some cabinets; ${failed.length} failed`, 'error');
      } else {
        soundSystem.playSuccess();
        showMessage(
          `Moved ${bulkAssignCabinetIds.length} cabinet${bulkAssignCabinetIds.length !== 1 ? 's' : ''} to ${
            locationId
              ? locations.find((l) => l.id === locationId)?.location_name || 'location'
              : 'Unassigned'
          }`,
          'success'
        );
      }
      // Keep the window open so the next group can be pushed. Cabinets just moved
      // drop to the "Already assigned" part of the left list once the data reloads.
      setBulkAssignCabinetIds([]);
      await loadSessionData();
    } catch (error) {
      soundSystem.playError();
      showMessage('Error assigning cabinets', 'error');
    } finally {
      setBulkAssignBusy(false);
    }
  };

  const openAssignLocationModal = (cabinetId, currentLocationId) => {
    setAssigningCabinetId(cabinetId);
    setSelectedLocationId(currentLocationId || '');
    setShowAssignLocationModal(true);
  };

  const startRenameLocation = (loc) => {
    setEditingLocationId(loc.id);
    setEditingLocationName(loc.location_name || '');
  };

  const saveLocationName = async (loc) => {
    const name = editingLocationName.trim();
    if (!name) {
      showMessage('Location name cannot be empty', 'error');
      return;
    }
    if (name === (loc.location_name || '')) {
      setEditingLocationId(null);
      return;
    }
    try {
      const result = await api.request(`/api/locations/${loc.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          location_name: name,
          description: loc.description || '',
          is_collapsed: loc.is_collapsed || 0,
          sort_order: loc.sort_order || 0,
        }),
      });
      if (result.success) {
        soundSystem.playSuccess();
        setEditingLocationId(null);
        loadSessionData();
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

  const handleDeleteLocation = async (locationId, locationName) => {
    if (!(await confirmDialog({
      title: 'Delete this location?',
      message: `Cabinets in "${locationName}" will become unassigned. The cabinets themselves are kept.`,
      confirmLabel: 'Delete location',
      danger: true,
    }))) return;

    try {
      const result = await api.request(`/api/locations/${locationId}`, {
        method: 'DELETE',
      });

      if (result.success) {
        soundSystem.playSuccess();
        loadSessionData();
        showMessage('Location deleted successfully', 'success');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error deleting location', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error deleting location', 'error');
    }
  };

  const handleDeleteCabinet = async (cabinetId) => {
    const target = cabinets.find((c) => c.id === cabinetId);
    if (!(await confirmDialog({
      title: 'Delete this cabinet?',
      message: `${target?.cabinet_name ? `"${target.cabinet_name}"` : 'This cabinet'} and all of its readings and checklist answers will be deleted.`,
      confirmLabel: 'Delete cabinet',
      danger: true,
    }))) {
      return;
    }

    try {
      const result = await api.deleteCabinet(cabinetId);
      if (result.success) {
        loadSessionData();
        showMessage('Cabinet deleted successfully', 'success');
      } else {
        showMessage(result.error || 'Error deleting cabinet', 'error');
      }
    } catch (error) {
      showMessage('Error deleting cabinet', 'error');
    }
  };

  const openDuplicateCabinetModal = (cabinet) => {
    setDuplicatingCabinetId(cabinet.id);
    setDuplicateCabinetName(`${cabinet.cabinet_name} (Copy)`);
    setDuplicatePreserveEquipmentLabels(false);
    setDuplicateCabinetCopyCount(1);
    setShowDuplicateCabinetModal(true);
  };

  const closeDuplicateCabinetModal = () => {
    setShowDuplicateCabinetModal(false);
    setDuplicatingCabinetId(null);
    setDuplicateCabinetName('');
    setDuplicatePreserveEquipmentLabels(false);
    setDuplicateCabinetCopyCount(1);
  };

  const handleDuplicateCabinet = async () => {
    if (!duplicatingCabinetId) return;
    const rawCount = parseInt(String(duplicateCabinetCopyCount), 10);
    let copyCount = Number.isFinite(rawCount) ? rawCount : 1;
    if (copyCount < 1) copyCount = 1;
    if (copyCount > 20) copyCount = 20;
    try {
      const result = await api.request(`/api/cabinets/${duplicatingCabinetId}/duplicate`, {
        method: 'POST',
        body: JSON.stringify({
          new_name: duplicateCabinetName.trim(),
          preserve_equipment_labels: duplicatePreserveEquipmentLabels,
          copy_count: copyCount,
        }),
      });
      if (result.success) {
        closeDuplicateCabinetModal();
        loadSessionData();
        const created = Array.isArray(result.cabinets) ? result.cabinets.length : 1;
        showMessage(
          created > 1
            ? `${created} cabinets duplicated successfully`
            : 'Cabinet duplicated successfully',
          'success'
        );
      } else {
        showMessage(result.error || 'Error duplicating cabinet', 'error');
      }
    } catch (error) {
      showMessage('Error duplicating cabinet', 'error');
    }
  };

  const duplicateCabinetNeedsName = duplicateCabinetCopyCount === 1;

  const handleCompleteSession = async () => {
    setCompletionWarnings([]);
    setShowCompleteSessionModal(true);
  };

  useEffect(() => {
    if (!showCompleteSessionModal || !id) return;
    let cancelled = false;
    const check = async () => {
      const warnings = [];
      try {
        const [pmRes, _] = await Promise.all([
          fetch(`/api/sessions/${id}/pm-notes`, { credentials: 'include' }),
          Promise.resolve()
        ]);
        if (pmRes.ok) {
          const pm = await pmRes.json();
          const tasks = Array.isArray(pm?.common_tasks) ? pm.common_tasks : (typeof pm?.common_tasks === 'string' ? (() => { try { return JSON.parse(pm.common_tasks); } catch (_) { return []; } })() : []);
          const hasNotes = (pm?.additional_work_notes?.trim()) || (pm?.troubleshooting_notes?.trim()) || (pm?.recommendations_notes?.trim()) || (Array.isArray(tasks) && tasks.length > 0);
          if (!hasNotes) warnings.push('PM Notes');
        } else warnings.push('PM Notes');
      } catch (_) {
        warnings.push('PM Notes');
      }
      const pendingCabinets = cabinets.filter(c => c.status !== 'completed').length;
      if (cabinets.length > 0 && pendingCabinets > 0) {
        warnings.push(`Cabinets (${pendingCabinets} not marked complete)`);
      }
      if (parsePreparedBy(session?.prepared_by).length === 0) warnings.push('Prepared by');
      if (!cancelled) setCompletionWarnings(warnings);
    };
    check();
    return () => { cancelled = true; };
  }, [showCompleteSessionModal, id, cabinets]);

  const confirmCompleteSession = async () => {
    try {
      const result = await api.completeSession(id, { saveHistory: completeSaveToHistory, ...signoff });
      setShowCompleteSessionModal(false);
      if (result.success) {
        soundSystem.playSuccess();
        loadSessionData();
        showMessage(result.savedToHistory ? 'Session completed and saved to customer history' : 'Session marked as completed', 'success');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error completing session', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error completing session', 'error');
    }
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

  if (!session) {
    return (
      <Layout>
        <div className="text-center py-12">
          <p className="text-gray-400">Session not found</p>
          <Link to="/sessions" className="btn btn-primary mt-4">
            Back to Sessions
          </Link>
        </div>
      </Layout>
    );
  }

  const isScheduled = session.status === 'scheduled';
  const isLocked = session.status === 'completed' || isScheduled;
  const nextPendingCabinet = cabinets.find((c) => c.status !== 'completed') || null;
  const unassignedControllers = session.controllerAssignmentStats?.unassigned || [];
  const completedCabinetCount = cabinets.filter((c) => c.status === 'completed').length;
  const markAllCabinetsComplete = async () => {
      const pending = cabinets.filter((c) => c.status !== 'completed').length;
      if (!(await confirmDialog({
        title: 'Mark all cabinets complete?',
        message: `${pending} pending cabinet${pending !== 1 ? 's' : ''} will be marked complete.`,
        confirmLabel: 'Mark all complete',
      }))) return;
      try {
        const result = await api.bulkCompleteCabinets(id);
        if (result.success) {
          soundSystem.playSuccess();
          loadSessionData();
          showMessage(
            `${result.count} cabinet${result.count !== 1 ? 's' : ''} marked complete`,
            'success'
          );
        } else {
          soundSystem.playError();
          showMessage(result.error || 'Error completing cabinets', 'error');
        }
      } catch {
        soundSystem.playError();
        showMessage('Error completing cabinets', 'error');
      }
    };

  return (
    <Layout>
      <ReportLoadingModal
        open={reportOpen}
        title="Generating session report"
        detail="Cabinets, diagnostics, and notes. A large session can take a minute."
        error={reportError}
        onClose={() => {
          setReportOpen(false);
          setReportError('');
        }}
      />
      <div className="breadcrumb">
        {customer && (
          <>
            <Link to="/customers">Customers</Link>
            <span className="mx-2">›</span>
            <Link to={`/customer/${customer.id}`}>{customer.name}</Link>
            <span className="mx-2">›</span>
          </>
        )}
        <Link to="/sessions">PM Sessions</Link>
        <span className="mx-2">›</span>
        <span className="text-gray-200">{session.session_name}</span>
      </div>

      {session.status === 'completed' && (
        <div className="alert alert-success mb-6">
          This session is completed. You can view cabinets, equipment, I/O errors, and PM notes but cannot make changes.
        </div>
      )}

      {isScheduled && (
        <div className="mb-6 flex flex-wrap items-center gap-3 rounded-lg border border-amber-600/50 bg-amber-950/40 px-4 py-3 text-amber-100">
          <CalendarClock className="h-5 w-5 shrink-0 text-amber-300" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              Scheduled for {formatScheduledDate(session.scheduled_date) || 'a future date'} —{' '}
              {scheduleCountdown(session.scheduled_date).toLowerCase()}.
            </p>
            <p className="text-sm text-amber-100/80">
              Cabinets, equipment, I/O errors, PM notes, and the labor timer unlock when it opens. Make it active now
              to start early.
            </p>
          </div>
          <button type="button" className="btn btn-primary min-h-11" onClick={handleMakeActive}>
            <Play className="h-4 w-4" aria-hidden />
            Make active
          </button>
        </div>
      )}

      <header className="section-card mb-5 overflow-hidden animate-fadeIn">
        <div className="flex flex-col gap-4 p-5 xl:flex-row xl:items-start">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {customer && (
                <Link to={`/customer/${customer.id}`} className="eyebrow !text-blue-300 hover:!text-blue-200">
                  {customer.alias || customer.name}
                </Link>
              )}
              {customer?.alias && customer.alias !== customer.name && (
                <span className="font-mono text-[11px] text-gray-500">{customer.name}</span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">{session.session_name}</h1>
              <span className={`badge ${session.status === 'completed' ? 'badge-green' : isScheduled ? 'badge-yellow' : 'badge-blue'}`}>
                {session.status === 'completed' ? 'Completed' : isScheduled ? 'Scheduled' : 'In progress'}
              </span>
            </div>
            <p className="mt-1 text-sm text-gray-400">
              {isScheduled
                ? `Scheduled for ${formatScheduledDate(session.scheduled_date) || 'a future date'}`
                : session.status === 'completed'
                  ? `Completed ${shortDate(session.completed_at) || ''}`
                  : `Started ${shortDate(session.created_at)}`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 xl:justify-end">
            <button
              type="button"
              onClick={handleExportAllPDFs}
              className="btn btn-secondary"
              title="Download full session report"
              disabled={reportOpen && !reportError}
            >
              <FileText className="h-4 w-4" aria-hidden />
              Report PDF
            </button>
            <details className="relative">
              <summary className="btn btn-secondary cursor-pointer list-none" title="Download spreadsheets for Excel">
                <Download className="h-4 w-4" aria-hidden />
                CSV
              </summary>
              <div className="absolute right-0 z-30 mt-1 min-w-[13rem] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] py-1 shadow-xl shadow-black/50">
                {[
                  ['readings', 'Power readings'],
                  ['equipment', 'Equipment checks'],
                  ['errors', 'I/O errors'],
                ].map(([type, label]) => (
                  <a
                    key={type}
                    href={`/api/sessions/${id}/export.csv?type=${type}`}
                    className="flex min-h-11 items-center px-3 text-sm text-gray-200 hover:bg-[var(--surface-hover)]"
                    download
                  >
                    {label}
                  </a>
                ))}
              </div>
            </details>
            {!isLocked && (
              <button
                type="button"
                onClick={handleCompleteSession}
                className="btn btn-success"
                title="Lock session and create node snapshot"
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden />
                Complete session
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-px border-t border-[var(--border-subtle)] bg-[var(--border-subtle)]">
          <div className="min-w-[13rem] flex-1 bg-[var(--surface)] px-5 py-3">
            <div className="flex items-center justify-between gap-3 whitespace-nowrap">
              <span className="eyebrow">Cabinets done</span>
              <span className="text-sm font-semibold tabular-nums text-white">{completedCabinetCount} / {cabinets.length}</span>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
              <div
                className={`h-full rounded-full ${cabinets.length && completedCabinetCount === cabinets.length ? 'bg-emerald-500' : 'bg-blue-500'}`}
                style={{ width: `${cabinets.length ? Math.round((completedCabinetCount / cabinets.length) * 100) : 0}%` }}
              />
            </div>
          </div>
          <div className="min-w-[13rem] flex-1 bg-[var(--surface)] px-5 py-3" title="Controllers / CIOCs assigned to cabinets in this session">
            <div className="eyebrow whitespace-nowrap">Controllers assigned</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-sm font-semibold tabular-nums text-white">
              <Cpu className="h-4 w-4 text-blue-300" aria-hidden />
              {session.controllerAssignmentStats
                ? `${session.controllerAssignmentStats.assigned} / ${session.controllerAssignmentStats.total}`
                : '—'}
              {unassignedControllers.length > 0 && !isLocked && (
                <span className="badge badge-blue">{unassignedControllers.length} not placed</span>
              )}
            </div>
          </div>
          <div className="min-w-[13rem] flex-1 bg-[var(--surface)] px-5 py-3">
            <div className="eyebrow">Locations</div>
            <div className="mt-0.5 flex items-center gap-2 text-sm font-semibold text-white">
              <MapPin className="h-4 w-4 text-blue-300" aria-hidden />
              {locations.length || 'None'}
              {cabinets.some((c) => !c.location_id) && locations.length > 0 && (
                <span className="text-xs font-normal text-gray-400">· {cabinets.filter((c) => !c.location_id).length} unassigned</span>
              )}
            </div>
          </div>
        </div>

        <div className="border-t border-[var(--border-subtle)] p-3">
          <PreparedByPicker
            sessionId={id}
            value={session.prepared_by}
            showMessage={showMessage}
            onSaved={(people) => setSession((prev) => ({ ...prev, prepared_by: JSON.stringify(people) }))}
          />
        </div>
      </header>

      {/* Stays at the top while scrolling the cabinet list or equipment tables. */}
      {!isScheduled && (
        <div className="sticky top-14 z-20 -mx-1 mb-6 flex flex-wrap items-center gap-2 bg-[var(--app-bg)]/95 px-1 py-1 backdrop-blur">
          <div className="min-w-0 flex-1">
            <SessionLaborTimer
              session={session}
              showMessage={showMessage}
              onUpdated={(updated) => {
                if (!updated) return;
                setSession((prev) => ({ ...prev, ...updated }));
              }}
            />
          </div>
          {!isLocked && nextPendingCabinet && (
            <Link
              to={`/cabinet/${nextPendingCabinet.id}`}
              className="btn btn-primary min-h-11 max-w-full"
              title="Open the next cabinet that is not marked complete"
            >
              <span className="truncate">Next: {nextPendingCabinet.cabinet_name}</span>
              <ArrowRight className="h-4 w-4 shrink-0" aria-hidden />
            </Link>
          )}
        </div>
      )}

      {showCompleteSessionModal && (
        <div className="modal-backdrop">
          <div className="modal-panel mx-4 max-h-[92vh] w-full max-w-lg overflow-y-auto p-6">
            <h3 className="mb-2 text-lg font-semibold text-gray-100">Complete PM session</h3>
            <p className="mb-4 text-sm text-gray-300">
              Mark &quot;{session.session_name}&quot; as completed? This will lock the session and create a snapshot of nodes.
            </p>
            {completionWarnings.length > 0 && (
              <div className="mb-4 rounded-lg border border-amber-600 bg-amber-900/30 p-3 text-sm text-amber-200">
                <p className="mb-1 font-medium">You didn&apos;t fill out: {completionWarnings.join(', ')}.</p>
                <p className="text-xs text-amber-200/90">Are you sure you want to continue?</p>
              </div>
            )}
            <div className="mb-4 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-inset)] p-3">
              <p className="mb-3 text-xs text-gray-400">
                <strong className="text-gray-300">Optional:</strong> Save this session&apos;s metrics to customer history for trends.
              </p>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={completeSaveToHistory}
                  onChange={(e) => setCompleteSaveToHistory(e.target.checked)}
                  className="h-4 w-4 rounded border-gray-500"
                />
                <span className="text-sm text-gray-200">Save to customer history</span>
              </label>
            </div>
            <div className="mb-4 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-inset)] p-3">
              <p className="mb-2 text-xs text-gray-400">
                <strong className="text-gray-300">Optional:</strong> customer sign-off. It prints on the PM report.
              </p>
              <div className="mb-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  className="form-input"
                  placeholder="Customer name"
                  value={signoff.customer_signoff_name}
                  onChange={(e) => setSignoff((s) => ({ ...s, customer_signoff_name: e.target.value }))}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Title (optional)"
                  value={signoff.customer_signoff_title}
                  onChange={(e) => setSignoff((s) => ({ ...s, customer_signoff_title: e.target.value }))}
                />
              </div>
              <SignaturePad onChange={(dataUrl) => setSignoff((s) => ({ ...s, customer_signature: dataUrl }))} />
            </div>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => {
                  setShowCompleteSessionModal(false);
                  setCompletionWarnings([]);
                }}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button type="button" onClick={confirmCompleteSession} className="btn btn-success">
                {completionWarnings.length > 0 ? 'Continue anyway' : 'Complete session'}
              </button>
            </div>
          </div>
        </div>
      )}

      <FlashMessage message={message} onDismiss={dismissMessage} />

      {!isLocked && unassignedControllers.length > 0 && (
        <UnassignedControllersNotice
          controllers={unassignedControllers}
          cabinets={cabinets.filter((c) => c.cabinet_type !== 'rack')}
          onAddCabinet={() => setShowNewCabinetModal(true)}
          onOpenCabinet={(cabinetId) => navigate(`/cabinet/${cabinetId}?assign=controller`)}
        />
      )}

      <div className="section-card mb-5 px-3 pt-1">
        <div>
          <div className="tabs border-0">
            <button
              type="button"
              onClick={() => setActiveTab('cabinets')}
              className={`tab ${activeTab === 'cabinets' ? 'tab-active' : ''}`}
            >
              Cabinets ({cabinets.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('nodes')}
              className={`tab ${activeTab === 'nodes' ? 'tab-active' : ''}`}
            >
              Equipment
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('diagnostics')}
              className={`tab ${activeTab === 'diagnostics' ? 'tab-active' : ''}`}
            >
              I/O errors
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('pm-notes')}
              className={`tab ${activeTab === 'pm-notes' ? 'tab-active' : ''}`}
            >
              PM notes
            </button>
          </div>
        </div>
      </div>

      {/* Tab Content */}
      {activeTab === 'cabinets' && (
        <>
          <div className="section-card mb-5 flex flex-wrap items-center gap-2 p-3">
            <div className="relative min-w-[12rem] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" aria-hidden />
              <input
                type="search"
                placeholder="Search cabinets…"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="form-input !pl-9"
              />
            </div>
            <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="form-select !w-auto" aria-label="Sort cabinets">
              <option value="location">Group by location</option>
              <option value="date">Sort by date</option>
              <option value="status">Sort by status</option>
              <option value="created">Sort by created</option>
            </select>
            {!isLocked ? (
              <>
                <button type="button" onClick={() => setShowNewCabinetModal(true)} className="btn btn-primary">
                  <Plus className="h-4 w-4" aria-hidden />
                  Cabinet
                </button>
                <button type="button" onClick={() => setShowAddRackModal(true)} className="btn btn-secondary">
                  <Box className="h-4 w-4" aria-hidden />
                  Rack
                </button>
                <details className="relative">
                  <summary className="btn btn-secondary cursor-pointer list-none" aria-label="More cabinet actions">
                    <MoreHorizontal className="h-4 w-4" aria-hidden />
                    More
                  </summary>
                  <div className="absolute right-0 z-30 mt-1 min-w-[15rem] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] py-1 shadow-xl shadow-black/50">
                    {[
                      [Upload, 'Bulk import cabinets', () => setShowBulkImportModal(true)],
                      [MapPin, 'Add location', () => setShowNewLocationModal(true)],
                      [Columns2, 'Move cabinets to a location', openBulkAssignModal],
                      [Trash2, 'Manage locations', () => setShowManageLocationsModal(true)],
                      ...(cabinets.some((c) => c.status !== 'completed') ? [[Check, 'Mark all cabinets complete', markAllCabinetsComplete]] : []),
                    ].map(([Icon, label, onClick]) => (
                      <button
                        key={label}
                        type="button"
                        className="flex min-h-11 w-full items-center gap-2.5 px-3 text-left text-sm text-gray-200 hover:bg-[var(--surface-hover)]"
                        onClick={(e) => {
                          e.currentTarget.closest('details')?.removeAttribute('open');
                          onClick();
                        }}
                      >
                        <Icon className="h-4 w-4 text-gray-400" aria-hidden />
                        {label}
                      </button>
                    ))}
                  </div>
                </details>
              </>
            ) : session.status === 'completed' ? (
              <span className="text-xs text-gray-500">Session locked — cabinets are view-only.</span>
            ) : null}
          </div>

          {/* Cabinets grouped by Location */}
          {cabinets.length === 0 ? (
            <div className="card">
              <div className="card-body text-center py-12">
                <div className="text-6xl mb-4">🗄️</div>
                <p className="text-gray-400 mb-4">
                  {session.status === 'completed'
                    ? 'No cabinets were recorded for this session.'
                    : isScheduled
                      ? 'Cabinets can be added once this PM is active.'
                      : 'No cabinets yet. Add your first cabinet to get started.'}
                </p>
                {!isLocked && (
                  <div className="flex gap-3 justify-center">
                    <button onClick={() => setShowNewCabinetModal(true)} className="btn btn-primary">
                      Add Cabinet
                    </button>
                    <button onClick={() => setShowBulkImportModal(true)} className="btn btn-success">
                      Bulk Import
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              {/* No-results message when search text matches nothing */}
              {searchTerm.trim() && !cabinets.some(c =>
                (c.cabinet_name || '').toLowerCase().includes(searchTerm.trim().toLowerCase())
              ) && (
                <div className="card">
                  <div className="card-body text-center py-10">
                    <div className="text-4xl mb-3">🔍</div>
                    <p className="text-gray-400">No cabinets match &quot;{searchTerm}&quot;</p>
                    <button onClick={() => setSearchTerm('')} className="btn btn-secondary mt-4 text-sm">
                      Clear search
                    </button>
                  </div>
                </div>
              )}
              {/* Render each location container, then unassigned at the end */}
              {[...locations, { id: null, location_name: 'Unassigned' }].map((loc) => {
                const searchFilter = searchTerm.trim().toLowerCase();
                const locationCabinets = cabinets.filter(c => {
                  const inLocation = loc.id ? c.location_id === loc.id : !c.location_id;
                  if (!inLocation) return false;
                  if (!searchFilter) return true;
                  return (c.cabinet_name || '').toLowerCase().includes(searchFilter);
                });
                
                // Hide groups with no matches while searching; keep empty named locations visible otherwise
                if (locationCabinets.length === 0 && searchFilter) return null;
                if (locationCabinets.length === 0 && !loc.id) return null;
                
                return (
                  <div key={loc.id || 'unassigned'} className="section-card overflow-hidden">
                    {/* Location Container Header */}
                    <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4 py-3">
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        {loc.id ? <MapPin className="h-5 w-5 shrink-0 text-blue-300" aria-hidden /> : <Inbox className="h-5 w-5 shrink-0 text-gray-400" aria-hidden />}
                        {loc.id && editingLocationId === loc.id ? (
                          <form
                            className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
                            onSubmit={(e) => {
                              e.preventDefault();
                              saveLocationName(loc);
                            }}
                          >
                            <input
                              className="form-input min-w-[12rem] flex-1 py-1"
                              value={editingLocationName}
                              onChange={(e) => setEditingLocationName(e.target.value)}
                              aria-label="Location name"
                              autoFocus
                            />
                            <button type="submit" className="btn btn-primary btn-sm">Save</button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => setEditingLocationId(null)}
                            >
                              Cancel
                            </button>
                          </form>
                        ) : (
                          <>
                            <h3 className="truncate text-gray-100 font-semibold">{loc.location_name}</h3>
                            <span className="badge badge-gray shrink-0">
                              {locationCabinets.length} {locationCabinets.length === 1 ? 'cabinet' : 'cabinets'}
                            </span>
                          </>
                        )}
                      </div>
                      {loc.id && !isLocked && editingLocationId !== loc.id && (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => startRenameLocation(loc)}
                            className="inline-flex items-center gap-1 text-blue-300 hover:text-blue-200 text-sm px-2 py-1 rounded hover:bg-blue-900/20"
                            title="Rename location"
                          >
                            <Pencil className="h-3.5 w-3.5" aria-hidden />
                            Rename
                          </button>
                          <button
                            onClick={() => handleDeleteLocation(loc.id, loc.location_name)}
                            className="inline-flex items-center gap-1 text-red-400 hover:text-red-300 text-sm px-2 py-1 rounded hover:bg-red-900/20"
                            title="Delete location"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden />
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                    
                    {/* Cabinets in this location */}
                    {locationCabinets.length === 0 ? (
                      <div className="px-4 py-8 text-center text-gray-500 text-sm">
                        No cabinets in this location yet. Use <strong className="text-gray-400">Assign cabinets</strong> or the map-pin on a cabinet card.
                      </div>
                    ) : (
                      <div className="p-4">
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                          {locationCabinets.map((cabinet) => (
                            <div
                              key={cabinet.id}
                              className={`relative flex flex-col overflow-hidden rounded-xl border bg-[var(--surface-inset)] transition-colors hover:border-blue-500/50 ${
                                cabinet.status === 'completed' ? 'border-emerald-600/40' : 'border-[var(--border-subtle)]'
                              }`}
                            >
                              <span
                                className={`absolute inset-y-0 left-0 w-1 ${cabinet.status === 'completed' ? 'bg-emerald-500' : 'bg-[var(--border-strong)]'}`}
                                aria-hidden
                              />
                              <div className="flex items-start justify-between gap-2 px-4 pb-2 pl-5 pt-3">
                                <div className="min-w-0">
                                  <h4 className="truncate font-semibold text-gray-100" title={cabinet.cabinet_name}>
                                    {cabinet.cabinet_name || 'Unnamed cabinet'}
                                  </h4>
                                  <div className="text-xs text-gray-500">{cabinet.cabinet_type === 'rack' ? 'Rack' : 'Cabinet'}</div>
                                </div>
                                <span className={`badge shrink-0 ${cabinet.status === 'completed' ? 'badge-green' : 'badge-gray'}`}>
                                  {cabinet.status === 'completed' ? 'Done' : 'Pending'}
                                </span>
                              </div>
                              <div className="flex flex-1 flex-col px-4 pb-3 pl-5">
                                <div className="mb-3 flex flex-wrap gap-1.5 text-xs text-gray-300">
                                  {(cabinet.cabinet_type === 'rack'
                                    ? [
                                      [Monitor, (cabinet.workstations || []).length, 'workstations'],
                                      [Plug, (cabinet.power_supplies || []).length, 'power'],
                                      [Network, (cabinet.network_equipment || []).length, 'network'],
                                    ]
                                    : [
                                      [Cpu, (cabinet.controllers || []).length, 'controllers'],
                                      [Plug, (cabinet.power_supplies || []).length, 'power'],
                                      [Zap, (cabinet.distribution_blocks || []).length, 'dist blocks'],
                                      [Network, (cabinet.network_equipment || []).length, 'network'],
                                    ]
                                  ).map(([Icon, n, label]) => (
                                    <span key={label} className="inline-flex items-center gap-1 rounded-md bg-white/5 px-2 py-1">
                                      <Icon className="h-3.5 w-3.5 text-gray-400" aria-hidden />
                                      <span className="tabular-nums text-gray-100">{n}</span> {label}
                                    </span>
                                  ))}
                                </div>
                                
                                <div className="mt-auto space-y-2">
                                  {/* Primary action row */}
                                  <div className="flex gap-2">
                                    <Link
                                      to={`/cabinet/${cabinet.id}`}
                                      className="flex-1 btn btn-primary min-h-11 min-w-0 text-center text-sm"
                                    >
                                      Inspect
                                    </Link>
                                    {!isLocked && cabinet.status !== 'completed' && (
                                      <button
                                        onClick={async () => {
                                          if (!(await confirmDialog({
                                            title: 'Mark this cabinet complete?',
                                            message: `"${cabinet.cabinet_name}" will be marked done for this PM. You can uncomplete it later.`,
                                            confirmLabel: 'Mark complete',
                                          }))) return;
                                          try {
                                            const result = await api.markCabinetComplete(cabinet.id);
                                            if (result && result.success === false) {
                                              throw new Error(result.error || 'Failed to mark cabinet complete');
                                            }
                                            soundSystem.playSuccess();
                                            showMessage('Cabinet marked complete', 'success');
                                            loadSessionData();
                                          } catch (err) {
                                            soundSystem.playError();
                                            showMessage(err?.error || err?.message || 'Failed to mark cabinet complete', 'error');
                                          }
                                        }}
                                        className="flex-1 btn btn-success min-h-11 text-sm"
                                        title="Mark this cabinet as completed"
                                      >
                                        <Check className="h-4 w-4" aria-hidden />
                                        Complete
                                      </button>
                                    )}
                                    {!isLocked && cabinet.status === 'completed' && (
                                      <button
                                        onClick={async () => {
                                          try {
                                            const result = await api.uncompleteCabinet(cabinet.id);
                                            if (result && result.success === false) {
                                              throw new Error(result.error || 'Failed to uncomplete cabinet');
                                            }
                                            soundSystem.playSuccess();
                                            showMessage('Cabinet uncompleted', 'success');
                                            loadSessionData();
                                          } catch (err) {
                                            soundSystem.playError();
                                            showMessage(err?.error || err?.message || 'Failed to uncomplete cabinet', 'error');
                                          }
                                        }}
                                        className="flex-1 btn btn-secondary min-h-11 text-sm"
                                        title="Clear the checkmark and queue it for Upload"
                                      >
                                        Uncomplete
                                      </button>
                                    )}
                                  </div>
                                  {/* Secondary icon-button row */}
                                  {!isLocked && (
                                    <div className="grid grid-cols-3 gap-2">
                                      <button
                                        type="button"
                                        onClick={() => openAssignLocationModal(cabinet.id, cabinet.location_id)}
                                        className="btn btn-secondary min-h-11 px-2 text-xs"
                                        aria-label={`Assign ${cabinet.cabinet_name} to a location`}
                                      >
                                        <MapPin className="h-4 w-4 shrink-0" aria-hidden />
                                        Location
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => openDuplicateCabinetModal(cabinet)}
                                        className="btn btn-secondary min-h-11 px-2 text-xs"
                                        aria-label={`Duplicate ${cabinet.cabinet_name}`}
                                      >
                                        <Copy className="h-4 w-4 shrink-0" aria-hidden />
                                        Copy
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleDeleteCabinet(cabinet.id)}
                                        className="btn btn-secondary min-h-11 px-2 text-xs text-red-300 hover:border-red-500/60 hover:text-red-200"
                                        aria-label={`Delete ${cabinet.cabinet_name}`}
                                      >
                                        <Trash2 className="h-4 w-4 shrink-0" aria-hidden />
                                        Delete
                                      </button>
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {activeTab === 'nodes' && session?.customer_id && (
        <Suspense fallback={<TabLoading />}>
          <NodeMaintenance
            sessionId={id}
            customerId={session.customer_id}
            isCompleted={isLocked}
          />
        </Suspense>
      )}

      {activeTab === 'diagnostics' && session?.customer_id && (
        <Suspense fallback={<TabLoading />}>
          <DiagnosticsAdvanced
            sessionId={id}
            customerId={session.customer_id}
            isCompleted={isLocked}
          />
        </Suspense>
      )}

      {activeTab === 'pm-notes' && (
        <PMNotes sessionId={id} isCompleted={isLocked} />
      )}

      {/* New Cabinet Modal */}
      {showNewCabinetModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-md w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">➕ New Cabinet</h3>
              <button
                onClick={() => setShowNewCabinetModal(false)}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <form onSubmit={handleCreateCabinet}>
              <div className="px-6 py-4 space-y-4">
                <div>
                  <label className="form-label">Cabinet Name *</label>
                  <input
                    type="text"
                    name="cabinet_name"
                    required
                    placeholder="e.g., Building A - Control Room 1"
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Location (Optional)</label>
                  <select name="location_id" className="form-select">
                    <option value="">Unassigned</option>
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.location_name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowNewCabinetModal(false)}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  Create Cabinet
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Bulk Import Modal */}
      {showBulkImportModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-2xl w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">📤 Bulk Import Cabinets</h3>
              <button
                onClick={() => setShowBulkImportModal(false)}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <form onSubmit={handleBulkImport}>
              <div className="px-6 py-4 space-y-4">
                <div>
                  <label className="form-label">Cabinet Locations (one per line)</label>
                  <textarea
                    name="cabinet_list"
                    rows="12"
                    placeholder="Building A - Control Room 1&#10;Building A - Control Room 2&#10;Building B - Main Panel&#10;Building C - Distribution Center&#10;..."
                    className="form-textarea font-mono text-sm"
                  ></textarea>
                  <p className="text-sm text-gray-400 mt-2">
                    💡 Enter each cabinet location on a separate line. Empty lines will be ignored.
                  </p>
                </div>
              </div>
              <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowBulkImportModal(false)}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  📤 Import Cabinets
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Location Modal */}
      {showNewLocationModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-md w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">📍 Add Location</h3>
              <button
                onClick={() => { setShowNewLocationModal(false); setNewLocationName(''); setNewLocationDescription(''); }}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <form onSubmit={handleAddLocation}>
              <div className="px-6 py-4 space-y-4">
                <div>
                  <label className="form-label">Location Name *</label>
                  <input
                    type="text"
                    value={newLocationName}
                    onChange={(e) => setNewLocationName(e.target.value)}
                    required
                    placeholder="e.g., Building A - Floor 2"
                    className="form-input"
                    autoFocus
                  />
                </div>
                <div>
                  <label className="form-label">Description (Optional)</label>
                  <input
                    type="text"
                    value={newLocationDescription}
                    onChange={(e) => setNewLocationDescription(e.target.value)}
                    placeholder="Brief description of the location"
                    className="form-input"
                  />
                </div>
                {locations.length > 0 && (
                  <div className="bg-gray-700/50 rounded-lg p-3 border border-gray-600">
                    <p className="text-xs text-gray-400 mb-2">Existing locations:</p>
                    <div className="assign-scroll max-h-48 space-y-2">
                      {locations.map((loc) => (
                        <div
                          key={loc.id}
                          className="flex items-center justify-between gap-2 rounded border border-gray-600 bg-gray-800/60 px-2 py-1.5"
                        >
                          {editingLocationId === loc.id ? (
                            <input
                              className="form-input py-1 text-sm"
                              value={editingLocationName}
                              onChange={(e) => setEditingLocationName(e.target.value)}
                              aria-label="Location name"
                              autoFocus
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  saveLocationName(loc);
                                }
                              }}
                            />
                          ) : (
                            <span className="text-sm text-gray-200">{loc.location_name}</span>
                          )}
                          <div className="flex shrink-0 gap-2">
                            {editingLocationId === loc.id ? (
                              <>
                                <button type="button" className="text-xs text-blue-300" onClick={() => saveLocationName(loc)}>
                                  Save
                                </button>
                                <button type="button" className="text-xs text-gray-400" onClick={() => setEditingLocationId(null)}>
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="text-xs text-blue-300 hover:text-blue-200"
                                onClick={() => startRenameLocation(loc)}
                              >
                                Rename
                              </button>
                            )}
                            <button
                              type="button"
                              className="text-xs text-red-400 hover:text-red-300"
                              onClick={() => handleDeleteLocation(loc.id, loc.location_name)}
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => { setShowNewLocationModal(false); setNewLocationName(''); setNewLocationDescription(''); }}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  📍 Add Location
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manage / delete locations */}
      {showManageLocationsModal && (
        <div className="modal-backdrop">
          <div className="modal-panel max-w-md w-full mx-4">
            <div className="modal-panel-header">
              <h3 className="text-lg font-semibold text-gray-100">Locations</h3>
              <button
                type="button"
                onClick={() => setShowManageLocationsModal(false)}
                className="btn-icon"
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="modal-panel-body space-y-3">
              <p className="text-sm text-gray-400">
                Rename a location here, or from the cabinet list. Deleting a location leaves its cabinets unassigned.
              </p>
              {locations.length === 0 ? (
                <p className="py-4 text-center text-sm text-gray-500">No locations yet. Use Add location first.</p>
              ) : (
                <ul className="assign-scroll max-h-[50vh] space-y-2 pr-1">
                  {locations.map((loc) => {
                    const count = cabinets.filter((c) => c.location_id === loc.id).length;
                    return (
                      <li
                        key={loc.id}
                        className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          {editingLocationId === loc.id ? (
                            <form
                              className="flex flex-wrap items-center gap-2"
                              onSubmit={(e) => {
                                e.preventDefault();
                                saveLocationName(loc);
                              }}
                            >
                              <input
                                className="form-input py-1"
                                value={editingLocationName}
                                onChange={(e) => setEditingLocationName(e.target.value)}
                                aria-label="Location name"
                                autoFocus
                              />
                              <button type="submit" className="btn btn-primary btn-sm">Save</button>
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditingLocationId(null)}>
                                Cancel
                              </button>
                            </form>
                          ) : (
                            <>
                              <div className="font-medium text-gray-100">{loc.location_name}</div>
                              <div className="text-xs text-gray-500">
                                {count} cabinet{count !== 1 ? 's' : ''}
                                {loc.description ? ` · ${loc.description}` : ''}
                              </div>
                            </>
                          )}
                        </div>
                        {editingLocationId !== loc.id && (
                          <div className="flex shrink-0 gap-2">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => startRenameLocation(loc)}
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden />
                              Rename
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => handleDeleteLocation(loc.id, loc.location_name)}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden />
                              Delete
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <div className="modal-panel-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowManageLocationsModal(false)}
              >
                Close
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setShowManageLocationsModal(false);
                  setShowNewLocationModal(true);
                }}
              >
                Add location
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk assign cabinets → location (two-pane) */}
      {showBulkAssignModal && (
        <div className="modal-backdrop">
          <div className="modal-panel max-w-4xl w-full mx-4 max-h-[90vh] overflow-hidden flex flex-col">
            <div className="modal-panel-header">
              <h3 className="text-lg font-semibold text-gray-100">Assign cabinets to location</h3>
              <button
                type="button"
                onClick={() => setShowBulkAssignModal(false)}
                className="btn-icon"
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="modal-panel-body flex-1 overflow-hidden">
              <p className="mb-3 text-sm text-gray-400">
                Select cabinets on the left, pick a location on the right, then push them over. The window stays open
                so you can keep going. Cabinets that already have a location move to the bottom of the list.
              </p>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-[1fr_auto_1fr] md:items-stretch">
                {/* Left: cabinets */}
                <div className="flex h-[min(58vh,28rem)] min-h-[14rem] flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--surface)]">
                  <div className="border-b border-[var(--border)] px-3 py-2">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                        Cabinets ({bulkAssignCabinetIds.length} selected)
                      </h4>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          className="text-xs text-blue-400 hover:text-blue-300"
                          onClick={() => {
                            const q = bulkAssignCabinetFilter.trim().toLowerCase();
                            const ids = cabinets
                              .filter((c) => !q || (c.cabinet_name || '').toLowerCase().includes(q))
                              .filter((c) => !(c.location_id && locations.some((l) => l.id === c.location_id)))
                              .map((c) => c.id);
                            setBulkAssignCabinetIds(ids);
                          }}
                        >
                          Select not assigned
                        </button>
                        <button
                          type="button"
                          className="text-xs text-blue-400 hover:text-blue-300 disabled:opacity-40"
                          disabled={!bulkAssignCabinetIds.length}
                          onClick={() => setBulkAssignCabinetIds([])}
                        >
                          Unselect
                        </button>
                      </div>
                    </div>
                    <input
                      type="search"
                      className="form-input"
                      placeholder="Filter cabinets…"
                      value={bulkAssignCabinetFilter}
                      onChange={(e) => setBulkAssignCabinetFilter(e.target.value)}
                    />
                  </div>
                  <ul className="assign-scroll flex-1 p-2 space-y-0.5">
                    {(() => {
                      const q = bulkAssignCabinetFilter.trim().toLowerCase();
                      const visible = cabinets.filter(
                        (c) => !q || (c.cabinet_name || '').toLowerCase().includes(q)
                      );
                      const isAssigned = (c) =>
                        Boolean(c.location_id) && locations.some((l) => l.id === c.location_id);
                      const notAssigned = visible.filter((c) => !isAssigned(c));
                      const assigned = visible
                        .filter(isAssigned)
                        .sort((a, b) => {
                          const la = locations.find((l) => l.id === a.location_id)?.location_name || '';
                          const lb = locations.find((l) => l.id === b.location_id)?.location_name || '';
                          return la.localeCompare(lb) || (a.cabinet_name || '').localeCompare(b.cabinet_name || '');
                        });

                      const renderRow = (c, done) => {
                        const locName =
                          locations.find((l) => l.id === c.location_id)?.location_name || '';
                        const checked = bulkAssignCabinetIds.includes(c.id);
                        return (
                          <li key={c.id}>
                            <label
                              className={`flex cursor-pointer items-start gap-2 rounded px-2 py-1.5 text-sm hover:bg-[var(--surface-hover)] ${
                                checked
                                  ? 'bg-blue-950/40'
                                  : done
                                    ? 'border-l-2 border-emerald-700/70 bg-emerald-950/20'
                                    : ''
                              }`}
                            >
                              <input
                                type="checkbox"
                                className="mt-1"
                                checked={checked}
                                onChange={() => toggleBulkCabinet(c.id)}
                              />
                              <span className="min-w-0 flex-1">
                                <span
                                  className={`block truncate font-medium ${
                                    done ? 'text-gray-400' : 'text-gray-100'
                                  }`}
                                >
                                  {c.cabinet_name}
                                </span>
                                {done ? (
                                  <span className="mt-0.5 inline-flex max-w-full items-center gap-1 rounded bg-emerald-900/50 px-1.5 py-0.5 text-xs text-emerald-300">
                                    <span aria-hidden>✓</span>
                                    <span className="truncate">{locName}</span>
                                  </span>
                                ) : (
                                  <span className="block truncate text-xs text-amber-400/80">
                                    Not assigned yet
                                  </span>
                                )}
                              </span>
                            </label>
                          </li>
                        );
                      };

                      return (
                        <>
                          <li className="px-2 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wide text-amber-400/90">
                            Not assigned yet ({notAssigned.length})
                          </li>
                          {notAssigned.length === 0 && (
                            <li className="px-2 py-2 text-xs text-gray-500">
                              {visible.length ? 'Every cabinet here has a location.' : 'No cabinets match.'}
                            </li>
                          )}
                          {notAssigned.map((c) => renderRow(c, false))}
                          {assigned.length > 0 && (
                            <li className="mt-2 border-t border-[var(--border-strong)] px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-emerald-400/90">
                              Already assigned ({assigned.length})
                            </li>
                          )}
                          {assigned.map((c) => renderRow(c, true))}
                        </>
                      );
                    })()}
                  </ul>
                </div>

                {/* Middle: push */}
                <div className="flex flex-col items-center justify-center gap-2 py-2 md:py-0">
                  <ArrowRight className="hidden h-6 w-6 text-gray-500 md:block" aria-hidden />
                  <button
                    type="button"
                    className="btn btn-primary whitespace-nowrap"
                    disabled={bulkAssignBusy || !bulkAssignCabinetIds.length}
                    onClick={handleBulkAssignCabinets}
                  >
                    {bulkAssignBusy
                      ? 'Assigning…'
                      : `Push ${bulkAssignCabinetIds.length || ''} →`}
                  </button>
                </div>

                {/* Right: locations */}
                <div className="flex h-[min(58vh,28rem)] min-h-[14rem] flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--surface)]">
                  <div className="border-b border-[var(--border)] px-3 py-2">
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                      Destination location
                    </h4>
                  </div>
                  <ul className="assign-scroll flex-1 p-2 space-y-1">
                    <li>
                      <label
                        className={`flex cursor-pointer items-center gap-2 rounded px-2 py-2 text-sm hover:bg-[var(--surface-hover)] ${
                          bulkAssignLocationId === '' ? 'bg-blue-950/40 ring-1 ring-blue-500/40' : ''
                        }`}
                      >
                        <input
                          type="radio"
                          name="bulk-assign-loc"
                          checked={bulkAssignLocationId === ''}
                          onChange={() => setBulkAssignLocationId('')}
                        />
                        <span className="text-gray-200">Unassigned</span>
                      </label>
                    </li>
                    {locations.map((loc) => {
                      const count = cabinets.filter((c) => c.location_id === loc.id).length;
                      return (
                        <li key={loc.id}>
                          <label
                            className={`flex cursor-pointer items-center gap-2 rounded px-2 py-2 text-sm hover:bg-[var(--surface-hover)] ${
                              bulkAssignLocationId === loc.id
                                ? 'bg-blue-950/40 ring-1 ring-blue-500/40'
                                : ''
                            }`}
                          >
                            <input
                              type="radio"
                              name="bulk-assign-loc"
                              checked={bulkAssignLocationId === loc.id}
                              onChange={() => setBulkAssignLocationId(loc.id)}
                            />
                            <span className="min-w-0">
                              <span className="block font-medium text-gray-100">{loc.location_name}</span>
                              <span className="block text-xs text-gray-500">
                                {count} cabinet{count !== 1 ? 's' : ''} now
                              </span>
                            </span>
                          </label>
                        </li>
                      );
                    })}
                    {locations.length === 0 && (
                      <li className="px-2 py-4 text-center text-xs text-gray-500">
                        No locations yet — add one first, or push to Unassigned.
                      </li>
                    )}
                  </ul>
                </div>
              </div>
            </div>
            <div className="modal-panel-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowBulkAssignModal(false)}
              >
                Done
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={bulkAssignBusy || !bulkAssignCabinetIds.length}
                onClick={handleBulkAssignCabinets}
              >
                {bulkAssignBusy ? 'Assigning…' : 'Assign selected'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Assign Cabinet to Location Modal */}
      {showAssignLocationModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-md w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">📍 Assign to Location</h3>
              <button
                onClick={() => { setShowAssignLocationModal(false); setAssigningCabinetId(null); setSelectedLocationId(''); }}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <div className="px-6 py-4 space-y-4">
              <div>
                <label className="form-label">Cabinet</label>
                <p className="text-gray-200 font-medium">
                  {cabinets.find(c => c.id === assigningCabinetId)?.cabinet_name || 'Unknown'}
                </p>
              </div>
              <div>
                <label className="form-label">Select Location</label>
                <select
                  value={selectedLocationId}
                  onChange={(e) => setSelectedLocationId(e.target.value)}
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
            </div>
            <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => { setShowAssignLocationModal(false); setAssigningCabinetId(null); setSelectedLocationId(''); }}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button
                onClick={handleAssignCabinetToLocation}
                className="btn btn-primary"
              >
                📍 Assign Location
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Duplicate Cabinet Modal */}
      {showDuplicateCabinetModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-md w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">⧉ Duplicate Cabinet</h3>
              <button
                onClick={closeDuplicateCabinetModal}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <div className="px-6 py-4 space-y-4">
              <p className="text-gray-400 text-sm">
                Copies power supply counts, distribution/I/O-equipment counts, and rack flags. Switches/network JSON is cleared; controllers are not duplicated. Inspection starts fresh.
              </p>
              <p className="text-gray-400 text-sm">
                By default labels on distribution blocks, diodes, media converters, and carrier/baseplates are reset — use “Keep custom names” to copy those labels (DC readings still cleared).
              </p>
              <div>
                <label className="form-label">Base name ({duplicateCabinetCopyCount > 1 ? 'stem for numbered copies — may be blank' : 'new cabinet'})</label>
                <input
                  type="text"
                  value={duplicateCabinetName}
                  onChange={(e) => setDuplicateCabinetName(e.target.value)}
                  className="form-input"
                  placeholder={duplicateCabinetCopyCount > 1 ? 'Optional — uses original cabinet name' : 'Enter name for the new cabinet'}
                  autoFocus={duplicateCabinetCopyCount <= 1}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleDuplicateCabinet(); }}
                />
              </div>
              <div>
                <label className="form-label">Number of copies (1–20)</label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={duplicateCabinetCopyCount}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10);
                    setDuplicateCabinetCopyCount(Number.isFinite(v) ? Math.min(20, Math.max(1, v)) : 1);
                  }}
                  className="form-input max-w-[120px]"
                />
              </div>
              <label className="flex items-start gap-3 cursor-pointer text-sm text-gray-300">
                <input
                  type="checkbox"
                  checked={duplicatePreserveEquipmentLabels}
                  onChange={(e) => setDuplicatePreserveEquipmentLabels(e.target.checked)}
                  className="mt-1 rounded border-gray-600"
                />
                <span>Keep custom names for distribution blocks, diodes, media converters, and carrier/baseplates</span>
              </label>
            </div>
            <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3">
              <button
                type="button"
                onClick={closeDuplicateCabinetModal}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button
                onClick={handleDuplicateCabinet}
                className="btn btn-primary"
                disabled={duplicateCabinetNeedsName && !duplicateCabinetName.trim()}
              >
                ⧉ Duplicate{duplicateCabinetCopyCount > 1 ? ` (${duplicateCabinetCopyCount})` : ''}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Rack Modal */}
      {showAddRackModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-md w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">🗄️ New Rack</h3>
              <button
                onClick={() => setShowAddRackModal(false)}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <form onSubmit={handleCreateRack}>
              <div className="px-6 py-4 space-y-4">
                <div>
                  <label className="form-label">Rack Name *</label>
                  <input
                    type="text"
                    name="cabinet_name"
                    required
                    placeholder="e.g., Server Rack 1"
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Location (Optional)</label>
                  <select name="location_id" className="form-select">
                    <option value="">Unassigned</option>
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.location_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="bg-blue-900/30 border border-blue-500 rounded-lg p-3 text-sm text-blue-200">
                  <p>💡 Racks can only assign workstations and network switches (not controllers)</p>
                </div>
              </div>
              <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowAddRackModal(false)}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  Create Rack
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Layout>
  );
}

function shortDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}
