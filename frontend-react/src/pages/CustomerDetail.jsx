import { useState, useEffect, useRef, useMemo, Fragment, lazy, Suspense } from 'react';
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Plus,
  Pencil,
  TrendingUp,
  Upload,
  Package,
  Database,
  Wrench,
  MapPin,
  RefreshCw,
  ChevronDown,
  X,
  Copy,
  Check,
  MoreHorizontal,
} from 'lucide-react';
import {
  ResponsiveContainer,
  ComposedChart,
  Line,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import Layout from '../components/Layout';
import api from '../services/api';
import soundSystem from '../utils/sounds';
import UpcomingSessions from '../components/UpcomingSessions';
import { confirmDialog } from '../components/ConfirmDialog';
import NewSessionDialog from '../components/NewSessionDialog';
import { Modal } from '../components/ui';
import ReportLoadingModal from '../components/ReportLoadingModal';
import SessionTimeline from '../components/SessionTimeline';
import { SCHEDULE_LEAD_DAYS, formatScheduledDate } from '../utils/sessionSchedule';
const DellPartsPanel = lazy(() => import('../components/DellPartsPanel'));
const PowerSupplyTrends = lazy(() => import('../components/PowerSupplyTrends'));
const ControllerTrends = lazy(() => import('../components/ControllerTrends'));
export default function CustomerDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [customer, setCustomer] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState(null);
  const [activeTab, setActiveTab] = useState(() => {
    const tab = searchParams.get('tab');
    if (tab === 'parts' || tab === 'hdd') return 'parts';
    if (tab === 'power' || tab === 'controllers') return tab;
    return 'active';
  });
  const [notes, setNotes] = useState([]);
  const [notesLoading, setNotesLoading] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [newNote, setNewNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [editingNote, setEditingNote] = useState(null);
  const [editNoteText, setEditNoteText] = useState('');
  const [showEditModal, setShowEditModal] = useState(false);
  const [showNewSessionModal, setShowNewSessionModal] = useState(false);
  const [newSessionType, setNewSessionType] = useState('pm');
  // Session to open after the registry import chosen in the New PM dialog.
  const [reportFor, setReportFor] = useState(null);
  const [reportError, setReportError] = useState('');
  const [openAfterImport, setOpenAfterImport] = useState(() => searchParams.get('next') || null);
  const [showEditSessionModal, setShowEditSessionModal] = useState(false);
  const [editingSession, setEditingSession] = useState(null);
  const [showSystemRegModal, setShowSystemRegModal] = useState(false);
  const [showImportBundleModal, setShowImportBundleModal] = useState(false);
  const [bundleImporting, setBundleImporting] = useState(false);
  const bundleZipInputRef = useRef(null);
  const [systemRegSummary, setSystemRegSummary] = useState(null);
  const [hddHistory, setHddHistory] = useState([]);
  const [hddLoading, setHddLoading] = useState(false);
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [duplicatingSession, setDuplicatingSession] = useState(null);
  const [showTrendPanel, setShowTrendPanel] = useState(false);
  const [metricHistory, setMetricHistory] = useState([]);
  const [metricHistoryLoading, setMetricHistoryLoading] = useState(false);
  const [expandedMetricRow, setExpandedMetricRow] = useState(null);
  const [showSystemPassword, setShowSystemPassword] = useState(false);
  const [copiedSiId, setCopiedSiId] = useState(false);
  const [systemRegStats, setSystemRegStats] = useState(null);
  const [spSyncing, setSpSyncing] = useState(false);
  const [spLastSync, setSpLastSync] = useState(null);
  const [wsWarranty, setWsWarranty] = useState(null);
  const [wsWarrantyLoading, setWsWarrantyLoading] = useState(false);
  const [wsWarrantyError, setWsWarrantyError] = useState(null);
  const partsNodeId = searchParams.get('node') ? Number(searchParams.get('node')) : null;

  const loadHddHistory = async () => {
    if (hddHistory.length > 0 && !hddLoading) return;
    setHddLoading(true);
    try {
      const data = await fetch(`/api/customers/${id}/hdd-replacements`, { credentials: 'include' }).then((r) => r.json());
      setHddHistory(Array.isArray(data) ? data : []);
    } catch {
      setHddHistory([]);
    } finally {
      setHddLoading(false);
    }
  };

  const openPartsTab = () => {
    setActiveTab('parts');
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', 'parts');
      return next;
    });
    loadHddHistory();
  };

  const loadWorkstationWarranties = async (refresh = false) => {
    if (!id) return;
    setWsWarrantyLoading(true);
    setWsWarrantyError(null);
    try {
      const url = refresh
        ? `/api/customers/${id}/dell-warranty/workstations/refresh`
        : `/api/customers/${id}/dell-warranty/workstations`;
      const data = await fetch(url, {
        method: refresh ? 'POST' : 'GET',
        credentials: 'include',
      }).then((r) => r.json());
      if (data.error) {
        setWsWarrantyError(data.error);
        if (!refresh) setWsWarranty(null);
      } else {
        setWsWarranty(data);
        if (data.warranty_error) setWsWarrantyError(data.warranty_error);
        if (refresh && data.message) {
          showMessage(data.message, 'success');
        }
      }
    } catch (e) {
      setWsWarrantyError(e.message || 'Failed to load warranties');
      if (!refresh) setWsWarranty(null);
    } finally {
      setWsWarrantyLoading(false);
    }
  };

  useEffect(() => {
    loadCustomerData();
    loadSystemRegSummary();
    loadSystemRegStats();
    loadNotes();
    loadWorkstationWarranties();
  }, [id]);

  useEffect(() => {
    const tab = searchParams.get('tab');
    if (tab === 'parts' || tab === 'hdd') {
      setActiveTab('parts');
      loadHddHistory();
    } else if (tab === 'notes') {
      // Site notes sit above the tabs now; open that panel.
      setActiveTab('active');
      setNotesOpen(true);
      loadNotes();
    } else if (tab === 'power' || tab === 'controllers') {
      setActiveTab(tab);
    }
  }, [searchParams, id]);

  const loadCustomerData = async () => {
    try {
      const [customerData, allSessions] = await Promise.all([
        api.getCustomer(id),
        api.getSessions(),
      ]);
      setCustomer(customerData);
      setSessions(allSessions.filter(s => s.customer_id.toString() === id));
    } catch (error) {
      console.error('Error loading customer:', error);
      showMessage('Error loading customer data', 'error');
    } finally {
      setLoading(false);
    }
  };

  const showMessage = (text, type = 'info', title) => {
    if (typeof text === 'object' && text !== null) {
      setMessage({
        text: text.message || text.text || '',
        type: text.type || 'info',
        title: text.title,
      });
    } else {
      setMessage({ text, type, title });
    }
    setTimeout(() => setMessage(null), 8000);
  };

  const loadMetricHistory = async () => {
    if (!id) return;
    setMetricHistoryLoading(true);
    try {
      const data = await api.getCustomerMetricHistory(id);
      setMetricHistory(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error('Error loading metric history:', err);
      setMetricHistory([]);
    } finally {
      setMetricHistoryLoading(false);
    }
  };

  const openTrendPanel = () => {
    setShowTrendPanel((open) => {
      const next = !open;
      if (next) loadMetricHistory();
      return next;
    });
  };

  const trendChartData = useMemo(() => {
    if (!Array.isArray(metricHistory) || metricHistory.length === 0) return [];
    return [...metricHistory]
      .filter((r) => r.recorded_at)
      .sort((a, b) => new Date(a.recorded_at) - new Date(b.recorded_at))
      .map((r) => ({
        id: r.id,
        label: new Date(r.recorded_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' }),
        score: r.risk_score != null ? Number(r.risk_score) : null,
        errors: r.error_count != null ? Number(r.error_count) : null,
        session: r.session_name || '',
      }));
  }, [metricHistory]);

  const loadNotes = async () => {
    if (!id) return;
    setNotesLoading(true);
    try {
      const data = await api.getCustomerNotes(id);
      setNotes(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error('Error loading notes:', err);
    } finally {
      setNotesLoading(false);
    }
  };

  const handleAddNote = async () => {
    if (!newNote.trim()) return;
    setSavingNote(true);
    try {
      const created = await api.addCustomerNote(id, newNote.trim());
      setNotes(prev => [created, ...prev]);
      setNewNote('');
      showMessage('Note added', 'success');
    } catch (err) {
      showMessage('Error saving note', 'error');
    } finally {
      setSavingNote(false);
    }
  };

  const handleSaveEditNote = async (noteId) => {
    if (!editNoteText.trim()) return;
    try {
      const updated = await api.updateCustomerNote(id, noteId, editNoteText.trim());
      setNotes(prev => prev.map(n => n.id === noteId ? updated : n));
      setEditingNote(null);
      setEditNoteText('');
      showMessage('Note updated', 'success');
    } catch (err) {
      showMessage('Error updating note', 'error');
    }
  };

  const handleDeleteNote = async (noteId) => {
    if (!(await confirmDialog({ title: 'Delete this site note?', confirmLabel: 'Delete note', danger: true }))) return;
    try {
      await api.deleteCustomerNote(id, noteId);
      setNotes(prev => prev.filter(n => n.id !== noteId));
      showMessage('Note deleted', 'success');
    } catch (err) {
      showMessage('Error deleting note', 'error');
    }
  };

  const loadSystemRegSummary = async () => {
    try {
      console.log('🔍 Loading system registry summary for customer:', id);
      const response = await api.request(`/api/customers/${id}/system-registry/summary`);
      console.log('✅ System registry summary loaded:', response);
      setSystemRegSummary(response);
    } catch (error) {
      console.error('❌ Error loading system registry summary:', error);
    }
  };

  const loadSystemRegStats = async () => {
    try {
      const response = await api.request(`/api/customers/${id}/system-registry/cioc-stats`);
      setSystemRegStats(response);
    } catch (err) {
      console.error('Error loading CIOC/Charm stats:', err);
    }
  };

  const handleSharePointSync = async () => {
    setSpSyncing(true);
    try {
      const result = await api.request(`/api/sharepoint/sync-customer/${id}`, { method: 'POST' });
      if (result.success) {
        setSpLastSync(new Date().toLocaleTimeString());
        await loadNotes();
        showMessage(`Synced ${result.added} note(s) from SharePoint`, 'success');
      } else {
        showMessage(result.error || 'SharePoint sync failed', 'error');
      }
    } catch (err) {
      showMessage('SharePoint sync error: ' + err.message, 'error');
    } finally {
      setSpSyncing(false);
    }
  };

  const handleSystemRegImport = async (e) => {
    e.preventDefault();

    const fileInput = e.target.xml_file.files[0];
    if (!fileInput) {
      showMessage('Please select an XML file', 'error');
      return;
    }

    const reader = new FileReader();
    reader.onload = async (event) => {
      const buf = new Uint8Array(event.target.result);
      let encoding = 'UTF-8';
      if (buf.length >= 2) {
        if (buf[0] === 0xff && buf[1] === 0xfe) encoding = 'UTF-16LE';
        else if (buf[0] === 0xfe && buf[1] === 0xff) encoding = 'UTF-16BE';
      }
      const decoder = new TextDecoder(encoding);
      await processXMLImport(decoder.decode(buf));
    };
    reader.readAsArrayBuffer(fileInput);
  };

  const processXMLImport = async (xmlData) => {
    try {
      console.log('📤 Starting XML import...');
      console.log('📤 XML data length:', xmlData.length, 'characters');
      showMessage('Importing system registry data...', 'info');
      
      const result = await api.request(`/api/customers/${id}/system-registry/import`, {
        method: 'POST',
        body: JSON.stringify({ xmlData }),
      });
      
      console.log('📥 Import result:', result);
      
      if (result.success) {
        console.log('✅ Import successful, stats:', result.stats);
        
        const stats = result.stats;
        const totalImported = Object.values(stats).reduce((a, b) => a + b, 0);
        
        if (totalImported === 0) {
          soundSystem.playError();
          showMessage('Import completed but no data was found. Please check your XML format matches the expected structure. See the sample file for reference.', 'error');
          console.warn('⚠️ XML structure may not match expected format');
          console.warn('⚠️ Expected elements: Workstation, Controller, SmartSwitch, IODevice, CharmsIOCard, Charm, AMSSystem');
          // Don't close the modal so user can see the message and try again
          return;
        }
        
        soundSystem.playSuccess();
        const summary = [
          stats.workstations && `${stats.workstations} workstations`,
          stats.controllers && `${stats.controllers} controllers`,
          stats.smartSwitches && `${stats.smartSwitches} smart switches`,
          stats.ioDevices && `${stats.ioDevices} I/O devices`,
          stats.charmsIOCards && `${stats.charmsIOCards} Charms I/O cards`,
          stats.charms && `${stats.charms} Charms`,
          stats.amsSystems && `${stats.amsSystems} AMS system`
        ].filter(Boolean).join(', ');
        
        const mergeInfo = (result.updatedCount > 0) 
          ? ` (${result.newCount || 0} new, ${result.updatedCount} updated - assignments preserved)`
          : '';
        
        showMessage(`Successfully imported: ${summary}${mergeInfo}. Ready for PM sessions!`, 'success');
        
        // Reload summary to show new data
        console.log('🔄 Reloading system registry summary...');
        await loadSystemRegSummary();
        
        // Keep modal open for a moment to show the success message
        setTimeout(() => {
          setShowSystemRegModal(false);
        }, 2000);
        continueAfterImport();
      } else {
        soundSystem.playError();
        console.error('❌ Import failed:', result.error);
        console.error('❌ Details:', result.details);
        console.error('❌ Help:', result.help);
        
        let errorMsg = result.error || 'Error importing system registry';
        if (result.lineNumber) {
          errorMsg += ` (Line ${result.lineNumber})`;
        }
        if (result.help) {
          errorMsg += '\n\n' + result.help;
        }
        
        showMessage(errorMsg, 'error');
      }
    } catch (error) {
      soundSystem.playError();
      console.error('❌ Import exception:', error);
      showMessage('Error importing system registry: ' + error.message, 'error');
    }
  };

  const formatBundleFhxCounts = (c) => {
    if (!c || typeof c !== 'object') return '';
    const parts = [
      c.simple_io != null && `${c.simple_io} simple I/O`,
      c.charms != null && `${c.charms} charms`,
      c.modules != null && `${c.modules} modules`,
      c.pid != null && `${c.pid} PID`,
      c.ai != null && `${c.ai} AI`,
      c.ao != null && `${c.ao} AO`,
      c.di != null && `${c.di} DI`,
      c.do != null && `${c.do} DO`,
    ].filter(Boolean);
    return parts.join('; ');
  };

  const handleCustomerBundleImport = async (e) => {
    e.preventDefault();
    const file = e.target.bundle_zip?.files?.[0];
    if (!file) {
      showMessage('Choose a .zip bundle (cabinet-pm-customer-import-bundle/v1).', 'error');
      return;
    }
    setBundleImporting(true);
    try {
      const result = await api.uploadCustomerImportBundle(id, file);
      const reg = result.registration;
      const fhx = result.fhx;

      if (result.success) {
        soundSystem.playSuccess();
        const regParts = reg?.ok && reg.stats
          ? [
              reg.stats.workstations && `${reg.stats.workstations} workstations`,
              reg.stats.controllers && `${reg.stats.controllers} controllers`,
              reg.stats.smartSwitches && `${reg.stats.smartSwitches} switches`,
              reg.stats.charmsIOCards && `${reg.stats.charmsIOCards} CIOCs`,
              reg.stats.ioDevices && `${reg.stats.ioDevices} I/O`,
              reg.stats.charms && `${reg.stats.charms} charms`,
              reg.stats.amsSystems && `${reg.stats.amsSystems} AMS`,
            ].filter(Boolean).join(', ')
          : '';
        const regLine =
          reg?.skipped ? `Registration: skipped (${reg.note || 'no XML in ZIP'}).` :
          reg?.ok ? `Registration: imported${regParts ? ` — ${regParts}` : ''}.` :
          'Registration failed.';
        const fhxLine =
          fhx?.skipped ? `FHX: skipped (${fhx.note || 'no workbook'}).` :
          fhx?.ok ? `FHX: ${formatBundleFhxCounts(fhx.counts)}.` :
          '';
        showMessage(`${regLine} ${fhxLine}`.trim(), 'success');
        setShowImportBundleModal(false);
        if (bundleZipInputRef.current) bundleZipInputRef.current.value = '';
        await loadCustomerData();
        await loadSystemRegSummary();
        await loadSystemRegStats();
        continueAfterImport();
        return;
      }

      soundSystem.playError();
      const errTxt = Array.isArray(result.errors) ? result.errors.join(' ') : (result.error || 'Bundle import failed');
      if (result.partialRegistration && reg?.ok) {
        showMessage(
          `Registration succeeded but FHX ingest failed — I/O rows may reflect only registration XML: ${errTxt}`,
          'error'
        );
        await loadCustomerData();
        await loadSystemRegSummary();
        await loadSystemRegStats();
      } else {
        showMessage(errTxt, 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Bundle import error: ' + error.message, 'error');
    } finally {
      setBundleImporting(false);
    }
  };

  const handleUpdateCustomer = async (e) => {
    e.preventDefault();
    const formData = new FormData(e.target);
    const data = Object.fromEntries(formData);

    try {
      const result = await api.updateCustomer(id, data);
      if (result.success) {
        setShowEditModal(false);
        loadCustomerData();
        showMessage('Customer updated successfully', 'success');
      } else {
        showMessage(result.error || 'Error updating customer', 'error');
      }
    } catch (error) {
      showMessage('Error updating customer', 'error');
    }
  };

  const handleSessionCreated = ({ result, sessionId, scheduled, importRegistryNext }) => {
    soundSystem.playSuccess();
    setShowNewSessionModal(false);
    setShowDuplicateModal(false);
    setDuplicatingSession(null);
    loadCustomerData();
    const copied = result.copied?.cabinets ? ` ${result.copied.cabinets} cabinet${result.copied.cabinets === 1 ? '' : 's'} brought over.` : '';
    if (scheduled) {
      showMessage(
        `PM scheduled for ${formatScheduledDate(result.session.scheduled_date)}. It opens for work ${SCHEDULE_LEAD_DAYS} days before.${copied}`,
        'success'
      );
    } else {
      showMessage(`"${result.session?.session_name}" created.${copied}`, 'success');
    }
    if (importRegistryNext) {
      setOpenAfterImport(scheduled ? null : sessionId);
      setShowSystemRegModal(true);
    } else if (!scheduled && sessionId) {
      navigate(result.session?.session_type === 'ii' ? `/ii-session/${sessionId}` : `/session/${sessionId}`);
    }
  };

  /** After a registry import, continue to the PM that asked for it. */
  const continueAfterImport = () => {
    if (!openAfterImport) return;
    const target = openAfterImport;
    setOpenAfterImport(null);
    setTimeout(() => navigate(`/session/${target}`), 1200);
  };

  useEffect(() => {
    if (searchParams.get('import') === 'registry') setShowSystemRegModal(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSessionReport = async (session) => {
    setReportError('');
    setReportFor(session);
    try {
      const result = await api.generateSessionPDF(session.id);
      if (result.success) {
        soundSystem.playSuccess();
        setReportFor(null);
      } else {
        soundSystem.playError();
        setReportError(result.error || 'Could not generate the report');
      }
    } catch {
      soundSystem.playError();
      setReportError('Could not generate the report');
    }
  };

  const activeSessions = sessions.filter(s => (s.status || 'active') === 'active');
  const scheduledSessions = sessions.filter(s => s.status === 'scheduled');
  const completedSessions = sessions
    .filter(s => s.status === 'completed')
    .sort((a, b) => String(b.completed_at || b.created_at).localeCompare(String(a.completed_at || a.created_at)));
  const lastCompletedSession = completedSessions[0] || null;
  const nextScheduledSession = [...scheduledSessions].sort((a, b) => String(a.scheduled_date || '9999').localeCompare(String(b.scheduled_date || '9999')))[0] || null;

  const handleMakeActive = async (session) => {
    try {
      const result = await api.activateSession(session.id);
      if (result.success) {
        soundSystem.playSuccess();
        showMessage(`"${session.session_name}" is now active`, 'success');
        await loadCustomerData();
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Could not make the session active', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage(error?.message || 'Could not make the session active', 'error');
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

  if (!customer) {
    return (
      <Layout>
        <div className="text-center py-12">
          <p className="text-gray-400">Customer not found</p>
          <Link to="/customers" className="btn btn-primary mt-4">
            Back to Customers
          </Link>
        </div>
      </Layout>
    );
  }

  const displayName =
    customer.alias ||
    customer.company_name ||
    customer.name;

  const copySiId = async () => {
    const value = String(customer.dongle_id || '').trim();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedSiId(true);
      showMessage('SI ID copied', 'success');
      setTimeout(() => setCopiedSiId(false), 2000);
    } catch (_) {
      showMessage('Could not copy SI ID', 'error');
    }
  };

  return (
    <Layout>
      <ReportLoadingModal
        open={Boolean(reportFor)}
        title="Generating session report"
        detail={reportFor?.session_name || ''}
        error={reportError}
        onClose={() => {
          setReportFor(null);
          setReportError('');
        }}
      />

      <div className="breadcrumb">
        <Link to="/customers">Customers</Link>
        <span className="mx-2">›</span>
        <span className="text-gray-200">{displayName}</span>
      </div>

      <header className="section-card mb-6 overflow-hidden animate-fadeIn">
        <div className="flex flex-col gap-5 bg-gradient-to-r from-blue-600/10 via-transparent to-transparent p-5 lg:flex-row lg:items-start">
          <div className="flex min-w-0 flex-1 items-start gap-4">
            <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-blue-600/20 text-lg font-bold text-blue-100">
              {profileInitials(displayName)}
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-2xl font-bold tracking-tight text-white sm:text-3xl" title={displayName}>
                {displayName}
              </h1>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-400">
                {customer.name !== displayName && customer.name !== customer.dongle_id && (
                  <span className="font-mono">{customer.name}</span>
                )}
                {customer.dongle_id && (
                  <button
                    type="button"
                    onClick={copySiId}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] px-2 py-0.5 font-mono text-xs text-gray-300 hover:text-white"
                    title="Copy SI ID"
                  >
                    SI {customer.dongle_id}
                    {copiedSiId ? <Check className="h-3.5 w-3.5 text-green-400" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
                  </button>
                )}
                {customer.location && (
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="h-4 w-4 shrink-0" aria-hidden />
                    {customer.location}
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 lg:justify-end">
            <button type="button" onClick={() => { setNewSessionType('pm'); setShowNewSessionModal(true); }} className="btn btn-primary">
              <Plus className="h-4 w-4" aria-hidden />
              New PM
            </button>
            <button type="button" onClick={() => setShowSystemRegModal(true)} className="btn btn-secondary">
              <Upload className="h-4 w-4" aria-hidden />
              Import registry
            </button>
            <button
              type="button"
              onClick={openTrendPanel}
              className={`btn btn-secondary ${showTrendPanel ? 'ring-2 ring-blue-500/50 border-blue-500/60' : ''}`}
              title="View site health score and errors over time"
              aria-expanded={showTrendPanel}
            >
              <TrendingUp className="h-4 w-4" aria-hidden />
              Trend
            </button>
            <details className="relative">
              <summary className="btn btn-secondary cursor-pointer list-none" aria-label="More actions">
                <MoreHorizontal className="h-4 w-4" aria-hidden />
                More
              </summary>
              <div className="absolute right-0 z-30 mt-1 min-w-[14rem] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] py-1 shadow-xl shadow-black/50">
                {[
                  [Wrench, 'New I&I session', () => { setNewSessionType('ii'); setShowNewSessionModal(true); }],
                  [Package, 'Import bundle (ZIP)', () => setShowImportBundleModal(true)],
                  [Database, 'Manage nodes', () => navigate(`/system-registry/${customer.id}`)],
                  [Pencil, 'Edit customer', () => setShowEditModal(true)],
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
          </div>
        </div>
        <div className="grid grid-cols-2 gap-px border-t border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4">
          {[
            ['Last PM', lastCompletedSession ? profileDate(lastCompletedSession.completed_at || lastCompletedSession.created_at) : 'None yet'],
            ['Next PM', nextScheduledSession ? formatScheduledDate(nextScheduledSession.scheduled_date) : activeSessions.length ? `${activeSessions.length} in progress` : 'Not scheduled'],
            ['PM sessions', String(sessions.length)],
            ['Registry', systemRegSummary
              ? `${systemRegSummary.controllers || 0} controllers · ${systemRegSummary.workstations || 0} workstations`
              : 'Not imported'],
          ].map(([label, value]) => (
            <div key={label} className="bg-[var(--surface)] px-5 py-3">
              <div className="eyebrow">{label}</div>
              <div className="mt-0.5 truncate text-sm font-medium text-gray-100">{value}</div>
            </div>
          ))}
        </div>
      </header>

      {message && (
        <div
          className={`alert ${
            message.type === 'success' ? 'alert-success' : message.type === 'error' ? 'alert-error' : 'alert-info'
          }`}
        >
          {message.title && <div className="font-semibold mb-1">{message.title}</div>}
          {message.text}
        </div>
      )}

      {showTrendPanel && (
        <div className="section-card mb-8 animate-fadeIn">
          <div className="card-header flex items-center justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold text-gray-100">Site health trend</h3>
              <p className="text-xs text-gray-500 mt-0.5">
                Health score (0–100, higher is better) and I/O error counts from completed PMs saved to history
              </p>
            </div>
            <button
              type="button"
              className="btn-icon"
              aria-label="Close trend"
              onClick={() => setShowTrendPanel(false)}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="card-body space-y-6">
            {metricHistoryLoading ? (
              <div className="flex items-center justify-center py-12">
                <div className="spinner h-8 w-8" />
                <span className="ml-3 text-gray-400">Loading history…</span>
              </div>
            ) : trendChartData.length === 0 ? (
              <p className="py-8 text-center text-sm text-gray-500">
                No history yet. Complete a PM session and check &quot;Save to customer history&quot; to build this chart.
              </p>
            ) : (
              <>
                <div className="h-64 w-full min-w-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <ComposedChart data={trendChartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#2d2d44" />
                      <XAxis dataKey="label" tick={{ fill: '#9ca3af', fontSize: 11 }} stroke="#3d3d5c" />
                      <YAxis
                        yAxisId="score"
                        domain={[0, 100]}
                        tick={{ fill: '#9ca3af', fontSize: 11 }}
                        stroke="#3d3d5c"
                        width={36}
                      />
                      <YAxis
                        yAxisId="errors"
                        orientation="right"
                        allowDecimals={false}
                        tick={{ fill: '#9ca3af', fontSize: 11 }}
                        stroke="#3d3d5c"
                        width={36}
                      />
                      <Tooltip
                        contentStyle={{
                          background: '#1b1b2f',
                          border: '1px solid #2d2d44',
                          borderRadius: 8,
                          color: '#e5e7eb',
                        }}
                        labelStyle={{ color: '#9ca3af' }}
                      />
                      <Legend wrapperStyle={{ color: '#d1d5db', fontSize: 12 }} />
                      <Bar
                        yAxisId="errors"
                        dataKey="errors"
                        name="Errors"
                        fill="#f59e0b"
                        fillOpacity={0.35}
                        radius={[4, 4, 0, 0]}
                        maxBarSize={36}
                      />
                      <Line
                        yAxisId="score"
                        type="monotone"
                        dataKey="score"
                        name="Health score"
                        stroke="#3b82f6"
                        strokeWidth={2.5}
                        dot={{ r: 4, fill: '#2563eb', strokeWidth: 0 }}
                        connectNulls
                      />
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>

                <div className="overflow-x-auto">
                  <p className="mb-2 text-xs text-gray-500">
                    Click a row for domain breakdown. Score is site health (100 = perfect).
                  </p>
                  <table className="table-compact">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Session</th>
                        <th className="text-right">Errors</th>
                        <th className="text-right">Score</th>
                        <th>Status</th>
                        <th className="text-right">Coverage</th>
                        <th className="text-right">Cabinets</th>
                      </tr>
                    </thead>
                    <tbody>
                      {metricHistory.map((row) => {
                        const isExpanded = expandedMetricRow === row.id;
                        const domainScores = (() => {
                          try {
                            return row.domain_scores ? JSON.parse(row.domain_scores) : null;
                          } catch {
                            return null;
                          }
                        })();
                        const coveragePct =
                          row.coverage_total > 0
                            ? Math.round((100 * (row.coverage_completed ?? 0)) / row.coverage_total)
                            : null;
                        const badgeColors = {
                          CRITICAL: 'badge-red',
                          WARNING: 'badge-yellow',
                          MODERATE: 'badge-yellow',
                          ADVISORY: 'badge-blue',
                          GOOD: 'badge-green',
                          LOW: 'badge-yellow',
                        };
                        const badgeCls = badgeColors[row.risk_level] || 'badge-gray';
                        const scoreColor =
                          row.risk_score >= 95
                            ? 'text-emerald-400'
                            : row.risk_score >= 75
                              ? 'text-blue-300'
                              : row.risk_score >= 50
                                ? 'text-orange-400'
                                : row.risk_score >= 25
                                  ? 'text-amber-400'
                                  : 'text-red-400';
                        const domainLabels = {
                          controllers: 'Controllers',
                          network: 'Network',
                          power: 'Power',
                          cabinet_condition: 'Cabinet',
                          environmental: 'Environ.',
                          node_maintenance: 'Nodes',
                        };
                        return (
                          <Fragment key={row.id}>
                            <tr
                              className="cursor-pointer select-none"
                              onClick={() => setExpandedMetricRow(isExpanded ? null : row.id)}
                            >
                              <td>
                                {row.recorded_at
                                  ? new Date(row.recorded_at).toLocaleDateString(undefined, {
                                      year: 'numeric',
                                      month: 'short',
                                      day: 'numeric',
                                    })
                                  : '—'}
                              </td>
                              <td className="max-w-[12rem] truncate text-gray-200">
                                {row.session_name || row.session_id || '—'}
                              </td>
                              <td className="text-right">{row.error_count ?? '—'}</td>
                              <td className={`text-right font-semibold ${scoreColor}`}>{row.risk_score ?? '—'}</td>
                              <td>
                                {row.risk_level ? (
                                  <span className={`badge ${badgeCls}`}>{row.risk_level}</span>
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="text-right">{coveragePct !== null ? `${coveragePct}%` : '—'}</td>
                              <td className="text-right">{row.cabinet_count ?? '—'}</td>
                            </tr>
                            {isExpanded && (
                              <tr>
                                <td colSpan={7} className="bg-[var(--surface-inset)]/50">
                                  <div className="grid grid-cols-1 gap-4 py-2 text-xs sm:grid-cols-2">
                                    <div>
                                      <div className="mb-2 font-semibold uppercase tracking-wide text-gray-500">
                                        Domain scores
                                      </div>
                                      {domainScores ? (
                                        <div className="space-y-1.5">
                                          {Object.entries(domainLabels).map(([key, label]) => {
                                            const val = domainScores[key];
                                            if (val === null || val === undefined) {
                                              return (
                                                <div key={key} className="flex items-center gap-2">
                                                  <span className="w-20 text-gray-500">{label}</span>
                                                  <span className="italic text-gray-600">not inspected</span>
                                                </div>
                                              );
                                            }
                                            const barColor =
                                              val >= 60
                                                ? 'bg-red-500'
                                                : val >= 30
                                                  ? 'bg-orange-500'
                                                  : val >= 10
                                                    ? 'bg-amber-500'
                                                    : 'bg-emerald-500';
                                            return (
                                              <div key={key} className="flex items-center gap-2">
                                                <span className="w-20 text-gray-400">{label}</span>
                                                <div className="h-2 flex-1 overflow-hidden rounded bg-[var(--border-strong)]">
                                                  <div
                                                    className={`h-full rounded ${barColor}`}
                                                    style={{ width: `${Math.min(val, 100)}%` }}
                                                  />
                                                </div>
                                                <span className="w-8 text-right font-semibold text-gray-300">{val}</span>
                                              </div>
                                            );
                                          })}
                                        </div>
                                      ) : (
                                        <span className="italic text-gray-600">No domain data</span>
                                      )}
                                    </div>
                                    <div>
                                      <div className="mb-2 font-semibold uppercase tracking-wide text-gray-500">
                                        Coverage
                                      </div>
                                      {row.coverage_total > 0 ? (
                                        <div className="text-gray-300">
                                          {row.coverage_completed} / {row.coverage_total} checkpoints
                                          <div className="mt-2 flex items-center gap-2">
                                            <div className="h-2 flex-1 overflow-hidden rounded bg-[var(--border-strong)]">
                                              <div
                                                className="h-full rounded bg-blue-500"
                                                style={{ width: `${coveragePct}%` }}
                                              />
                                            </div>
                                            <span className="w-10 text-right font-semibold text-blue-400">
                                              {coveragePct}%
                                            </span>
                                          </div>
                                        </div>
                                      ) : (
                                        <span className="italic text-gray-600">No coverage data</span>
                                      )}
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <div className="section-card mb-6 overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3">
          <div>
            <h3 className="section-card-title">Site notes</h3>
            <p className="text-xs text-gray-500">Access, hazards, and contacts. Read before starting a PM.</p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setNotesOpen((open) => !open)}
          >
            <ChevronDown className={`h-4 w-4 transition-transform ${notesOpen ? 'rotate-180' : ''}`} aria-hidden />
            {notesOpen ? 'Collapse' : notes.length > 1 ? `Show all ${notes.length}` : 'Add or edit'}
          </button>
        </div>
        <div className="space-y-3 p-4">
          {notesLoading ? (
            <p className="text-sm text-gray-400">Loading notes...</p>
          ) : notes.length === 0 ? (
            <p className="text-sm italic text-gray-500">No site notes yet.</p>
          ) : (
            notes.slice(0, 1).map((note) => (
              <div key={note.id} className="rounded-lg border border-amber-700/40 bg-amber-950/20 p-3">
                <p className="whitespace-pre-wrap text-gray-100">{note.note}</p>
                <p className="mt-1 text-xs text-gray-500">
                  {note.created_by ? `By ${note.created_by} · ` : ''}
                  {new Date(note.created_at).toLocaleString()}
                  {note.source === 'sharepoint' ? ' · SharePoint' : ''}
                </p>
              </div>
            ))
          )}
          {!notesOpen && notes.length > 1 && (
            <p className="text-xs text-gray-500">{notes.length - 1} more note{notes.length - 1 === 1 ? '' : 's'} collapsed.</p>
          )}
        </div>
        {notesOpen && (
          <div className="space-y-4 border-t border-[var(--border-subtle)] p-4">
            <div className="flex flex-col gap-3 md:flex-row">
              <div className="flex-1 space-y-2">
                <label className="form-label">New site note</label>
                <textarea
                  className="form-input w-full"
                  rows={3}
                  placeholder="e.g. Customer is strict about blowing out computers. Main server room is in Building B."
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && e.ctrlKey) handleAddNote(); }}
                />
                <button className="btn btn-primary" onClick={handleAddNote} disabled={savingNote || !newNote.trim()}>
                  {savingNote ? 'Saving...' : '+ Add note'}
                </button>
              </div>
              <div className="flex flex-col justify-start gap-2 md:w-48">
                <label className="form-label">SharePoint</label>
                <button
                  className="btn btn-secondary flex items-center justify-center gap-2"
                  onClick={handleSharePointSync}
                  disabled={spSyncing}
                  title="Pull latest notes from ECI SharePoint site notes list"
                >
                  {spSyncing ? 'Syncing...' : 'Sync from SharePoint'}
                </button>
                {spLastSync && <p className="text-center text-xs text-gray-500">Last sync: {spLastSync}</p>}
              </div>
            </div>
            {notes.map((note) => (
              <div key={`edit-${note.id}`} className="rounded-lg border border-gray-600 bg-gray-700 p-4">
                {editingNote === note.id ? (
                  <div className="space-y-2">
                    <textarea className="form-input w-full" rows={3} value={editNoteText} onChange={(e) => setEditNoteText(e.target.value)} autoFocus />
                    <div className="flex gap-2">
                      <button className="btn btn-primary btn-sm" onClick={() => handleSaveEditNote(note.id)}>Save</button>
                      <button className="btn btn-ghost btn-sm" onClick={() => { setEditingNote(null); setEditNoteText(''); }}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-3">
                    <p className="line-clamp-2 flex-1 text-sm text-gray-300">{note.note}</p>
                    <button className="text-sm text-blue-400 hover:text-blue-300" onClick={() => { setEditingNote(note.id); setEditNoteText(note.note); }}>Edit</button>
                    {note.source !== 'sharepoint' && (
                      <button
                        className="text-sm text-sky-400 hover:text-sky-300"
                        onClick={async () => {
                          try {
                            const r = await api.request(`/api/sharepoint/push-note/${note.id}`, { method: 'POST' });
                            if (r.success) { showMessage('Note pushed to SharePoint', 'success'); await loadNotes(); }
                            else showMessage(r.error || 'Push failed', 'error');
                          } catch (e) { showMessage('Push error: ' + e.message, 'error'); }
                        }}
                      >
                        Push
                      </button>
                    )}
                    <button className="text-sm text-red-400 hover:text-red-300" onClick={() => handleDeleteNote(note.id)}>Delete</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="section-card mb-8 overflow-hidden">
        <div className="border-b border-[var(--border-subtle)] px-3 pt-1">
          <div className="tabs border-0">
            <button type="button" onClick={() => setActiveTab('active')} className={`tab ${activeTab === 'active' ? 'tab-active' : ''}`}>
              Active sessions ({activeSessions.length})
              {scheduledSessions.length > 0 && (
                <span className="ml-1 text-amber-300">+{scheduledSessions.length} upcoming</span>
              )}
            </button>
            <button type="button" onClick={() => setActiveTab('completed')} className={`tab ${activeTab === 'completed' ? 'tab-active' : ''}`}>
              Completed ({completedSessions.length})
            </button>
            <button type="button" onClick={() => setActiveTab('power')} className={`tab ${activeTab === 'power' ? 'tab-active' : ''}`}>
              Power supplies
            </button>
            <button type="button" onClick={() => setActiveTab('controllers')} className={`tab ${activeTab === 'controllers' ? 'tab-active' : ''}`}>
              Controller trends
            </button>
            <button type="button" onClick={openPartsTab} className={`tab ${activeTab === 'parts' ? 'tab-active' : ''}`}>
              Dell Parts
            </button>
          </div>
        </div>
        {/* Dell Parts Panel */}
        {activeTab === 'parts' && (
          <Suspense fallback={<div className="p-6 text-sm text-gray-400">Loading…</div>}>
            <DellPartsPanel
              customerId={id}
              initialNodeId={partsNodeId}
              hddHistory={hddHistory}
              hddLoading={hddLoading}
              showMessage={showMessage}
            />
          </Suspense>
        )}

        {activeTab === 'power' && (
          <Suspense fallback={<div className="p-6 text-sm text-gray-400">Loading…</div>}>
            <PowerSupplyTrends customerId={id} />
          </Suspense>
        )}

        {activeTab === 'controllers' && (
          <Suspense fallback={<div className="p-6 text-sm text-gray-400">Loading…</div>}>
            <ControllerTrends customerId={id} />
          </Suspense>
        )}

        {activeTab === 'active' && scheduledSessions.length > 0 && (
          <div className="p-4 pb-0">
            <UpcomingSessions sessions={scheduledSessions} onMakeActive={handleMakeActive} />
          </div>
        )}

        {['active', 'completed'].includes(activeTab) && (
          <SessionTimeline
            sessions={activeTab === 'active' ? activeSessions : completedSessions}
            kind={activeTab}
            onEdit={(session) => { setEditingSession(session); setShowEditSessionModal(true); }}
            onDuplicate={(session) => { setDuplicatingSession(session); setShowDuplicateModal(true); }}
            onReport={handleSessionReport}
            onComplete={async (session) => {
              if (!(await confirmDialog({
                title: 'Complete this session?',
                message: `"${session.session_name}" will be locked and its equipment snapshot saved.`,
                confirmLabel: 'Complete session',
              }))) return;
              try {
                const result = await api.completeSession(session.id);
                if (result.success) {
                  soundSystem.playSuccess();
                  loadCustomerData();
                  showMessage('Session completed', 'success');
                } else {
                  soundSystem.playError();
                  showMessage('Error completing session', 'error');
                }
              } catch {
                soundSystem.playError();
                showMessage('Error completing session', 'error');
              }
            }}
            onNew={() => { setNewSessionType('pm'); setShowNewSessionModal(true); }}
          />
        )}
      </div>

      <div className="mb-8 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="section-card">
          <div className="section-card-header">
            <h3 className="section-card-title">Customer information</h3>
          </div>
          <div className="section-card-body space-y-3">
            {customer.alias && (
              <div>
                <div className="eyebrow">Alias</div>
                <div className="text-gray-200 font-medium">{customer.alias}</div>
              </div>
            )}
            {customer.company_name && (
              <div>
                <div className="eyebrow">Company Name</div>
                <div className="text-gray-200">{customer.company_name}</div>
              </div>
            )}
            {customer.contact_person && (
              <div>
                <div className="eyebrow">Contact Person</div>
                <div className="text-gray-200">{customer.contact_person}</div>
              </div>
            )}
            {customer.email && (
              <div>
                <div className="eyebrow">Email</div>
                <div className="text-gray-200">{customer.email}</div>
              </div>
            )}
            {customer.phone && (
              <div>
                <div className="eyebrow">Phone</div>
                <div className="text-gray-200">{customer.phone}</div>
              </div>
            )}
            {(customer.street_address || customer.city || customer.state || customer.zip || customer.country) ? (
              <div>
                <div className="eyebrow">Address</div>
                <div className="text-gray-200 text-sm">
                  {customer.street_address && <div>{customer.street_address}</div>}
                  {(customer.city || customer.state || customer.zip) && (
                    <div>
                      {[customer.city, customer.state].filter(Boolean).join(', ')}
                      {customer.zip ? ` ${customer.zip}` : ''}
                    </div>
                  )}
                  {customer.country && <div>{customer.country}</div>}
                </div>
              </div>
            ) : customer.address ? (
              <div>
                <div className="eyebrow">Address</div>
                <div className="text-gray-200">{customer.address}</div>
              </div>
            ) : null}
            {customer.dongle_id && (
              <div>
                <div className="text-xs text-gray-500 uppercase flex items-center justify-between gap-2">
                  <span>SI ID</span>
                  <button
                    type="button"
                    onClick={copySiId}
                    className="inline-flex items-center gap-1 text-[11px] normal-case tracking-normal text-blue-400 hover:text-blue-300"
                    title="Copy SI ID"
                  >
                    {copiedSiId ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedSiId ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div className="text-gray-200 font-mono text-sm select-all">{customer.dongle_id}</div>
              </div>
            )}
            {customer.contact_info && (
              <div>
                <div className="eyebrow">Additional Info</div>
                <div className="text-gray-200 text-sm">{customer.contact_info}</div>
              </div>
            )}
            {(customer.system_username || customer.system_password) && (
              <div className="border-t border-[var(--border-subtle)] pt-3">
                <div className="flex items-center justify-between mb-2">
                  <div className="eyebrow">System Credentials</div>
                  <button
                    onClick={() => setShowSystemPassword(p => !p)}
                    className="text-xs text-blue-400 hover:text-blue-300 flex items-center gap-1"
                    title={showSystemPassword ? 'Hide password' : 'Reveal password'}
                  >
                    {showSystemPassword ? '🙈 Hide' : '👁 Reveal'}
                  </button>
                </div>
                {customer.system_username && (
                  <div className="mb-2">
                    <div className="text-xs text-gray-400">Username</div>
                    <div className="text-gray-200 font-mono text-sm">{customer.system_username}</div>
                  </div>
                )}
                {customer.system_password && (
                  <div>
                    <div className="text-xs text-gray-400">Password</div>
                    <div className="text-gray-200 font-mono text-sm select-all">
                      {showSystemPassword ? customer.system_password : '••••••••'}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="section-card">
          <div className="section-card-header">
            <h3 className="section-card-title">Statistics</h3>
          </div>
          <div className="section-card-body">
            <div className="grid grid-cols-2 gap-4">
              <div className="rounded-lg bg-[var(--surface-inset)] p-4 text-center">
                <div className="text-3xl font-bold text-white">{sessions.length}</div>
                <div className="text-xs text-gray-500">Total sessions</div>
              </div>
              <div className="rounded-lg bg-[var(--surface-inset)] p-4 text-center">
                <div className="text-3xl font-bold text-white">{activeSessions.length}</div>
                <div className="text-xs text-gray-500">Active sessions</div>
              </div>
            </div>
            {systemRegSummary && (systemRegSummary.workstations > 0 || systemRegSummary.controllers > 0 || systemRegSummary.smartSwitches > 0) && (
              <div className="mt-4 border-t border-[var(--border-subtle)] pt-4">
                <div className="flex justify-between items-center mb-2">
                  <div className="text-sm text-gray-400">System Registry Data</div>
                  <button
                    onClick={() => navigate(`/system-registry/${customer.id}`)}
                    className="text-xs text-blue-400 hover:text-blue-300"
                  >
                    View Details →
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-2 text-xs">
                  {systemRegSummary.workstations > 0 && (
                    <div className="text-center bg-purple-900/30 rounded p-2 cursor-pointer hover:bg-purple-900/50"
                         onClick={() => navigate(`/system-registry/${customer.id}`)}>
                      <div className="font-bold text-purple-300">{systemRegSummary.workstations}</div>
                      <div className="text-gray-400">Workstations</div>
                    </div>
                  )}
                  {systemRegSummary.controllers > 0 && (
                    <div className="text-center bg-blue-900/30 rounded p-2 cursor-pointer hover:bg-blue-900/50"
                         onClick={() => navigate(`/system-registry/${customer.id}`)}>
                      <div className="font-bold text-blue-300">{systemRegSummary.controllers}</div>
                      <div className="text-gray-400">Controllers</div>
                    </div>
                  )}
                  {systemRegSummary.smartSwitches > 0 && (
                    <div className="text-center bg-green-900/30 rounded p-2 cursor-pointer hover:bg-green-900/50"
                         onClick={() => navigate(`/system-registry/${customer.id}`)}>
                      <div className="font-bold text-green-300">{systemRegSummary.smartSwitches}</div>
                      <div className="text-gray-400">Switches</div>
                    </div>
                  )}
                </div>
              </div>
            )}
            {systemRegSummary &&
              ((systemRegSummary.ioDevices ?? 0) > 0 ||
                (systemRegSummary.charms ?? 0) > 0 ||
                (systemRegSummary.fhxModuleTotal ?? 0) > 0) && (
              <div className="mt-4 pt-4 border-t border-gray-600">
                <div className="flex justify-between items-center mb-2">
                  <div className="text-sm text-gray-400">Imported extracts (workbook/XML)</div>
                  <button
                    type="button"
                    onClick={() => navigate(`/system-registry/${customer.id}`)}
                    className="text-xs text-blue-400 hover:text-blue-300"
                  >
                    View Details →
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                  {(systemRegSummary.ioDevices ?? 0) > 0 && (
                    <div className="text-center bg-yellow-900/20 rounded p-2">
                      <div className="font-bold text-yellow-200">{systemRegSummary.ioDevices}</div>
                      <div className="text-gray-500">Simple I-O</div>
                    </div>
                  )}
                  {(systemRegSummary.charms ?? 0) > 0 && (
                    <div className="text-center bg-orange-900/20 rounded p-2">
                      <div className="font-bold text-orange-200">{systemRegSummary.charms}</div>
                      <div className="text-gray-500">CHARM linkage</div>
                    </div>
                  )}
                  {(systemRegSummary.fhxModuleTotal ?? 0) > 0 && systemRegSummary.fhxModules && (
                    <>
                      <div className="text-center bg-violet-900/25 rounded p-2 col-span-2 sm:col-span-2">
                        <div className="font-bold text-violet-200">
                          {(systemRegSummary.fhxModules.modules ?? 0) +
                            (systemRegSummary.fhxModules.pid ?? 0)}{' '}
                          mod + PID
                        </div>
                        <div className="text-gray-500 text-[10px] mt-1">
                          AI {(systemRegSummary.fhxModules.ai ?? 0)} · AO {(systemRegSummary.fhxModules.ao ?? 0)} · DI{' '}
                          {(systemRegSummary.fhxModules.di ?? 0)} · DO {(systemRegSummary.fhxModules.do ?? 0)} — lists on Nodes
                          page
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
            {systemRegStats && (systemRegStats.cioc_count > 0 || systemRegStats.charm_count > 0) && (
              <div className="mt-4 pt-4 border-t border-gray-600">
                <div className="text-sm text-gray-400 mb-2">CHARMs Data</div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  {systemRegStats.cioc_count > 0 && (
                    <div className="text-center bg-yellow-900/30 rounded p-2">
                      <div className="font-bold text-yellow-300">{systemRegStats.cioc_count}</div>
                      <div className="text-gray-400">CIOC Cards</div>
                    </div>
                  )}
                  {systemRegStats.charm_count > 0 && (
                    <div className="text-center bg-orange-900/30 rounded p-2">
                      <div className="font-bold text-orange-300">{systemRegStats.charm_count}</div>
                      <div className="text-gray-400">CHARMs</div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Workstations + Dell warranty */}
      <div className="section-card mb-8 overflow-hidden">
        <div className="section-card-header">
          <div>
            <h3 className="section-card-title">Workstations &amp; Dell warranty</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Registry workstations · cached Dell warranty (Refresh pulls live from TechDirect)
              {wsWarranty?.checked_at && (
                <span> · last checked {new Date(wsWarranty.checked_at).toLocaleString()}</span>
              )}
              {wsWarranty?.from_cache && (wsWarranty.unchecked_count > 0) && (
                <span className="text-yellow-500"> · {wsWarranty.unchecked_count} not checked yet</span>
              )}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => loadWorkstationWarranties(true)}
            disabled={wsWarrantyLoading}
          >
            <RefreshCw className={`h-4 w-4 ${wsWarrantyLoading ? 'animate-spin' : ''}`} aria-hidden />
            {wsWarrantyLoading ? 'Checking Dell…' : 'Refresh warranties'}
          </button>
        </div>
        <div className="card-body p-0">
          {wsWarrantyLoading && !wsWarranty ? (
            <div className="flex justify-center py-12">
              <div className="spinner h-8 w-8" />
            </div>
          ) : !wsWarranty?.workstations?.length ? (
            <div className="py-10 text-center text-sm text-gray-400">
              No workstations in system registry for this customer.
            </div>
          ) : (
            <>
              {wsWarrantyError && (
                <div className="alert alert-error mx-4 mt-4 mb-0 text-xs">
                  Warranty API: {wsWarrantyError}
                </div>
              )}
              <div className="table-scroll-5">
                <table className="table-compact">
                  <thead>
                    <tr>
                      <th className="w-[28%]">Workstation</th>
                      <th className="w-[22%]">Tag / model</th>
                      <th className="w-[38%]">Warranty</th>
                      <th className="w-[12%] text-right"> </th>
                    </tr>
                  </thead>
                  <tbody>
                    {wsWarranty.workstations.map((w) => {
                      const ends = w.warranty?.warrantyEnds
                        ? new Date(w.warranty.warrantyEnds)
                        : null;
                      const support = w.warranty?.serviceLevel || '';
                      let warrantyBadge = null;
                      if (!w.dell_capable) {
                        warrantyBadge = <span className="text-xs text-gray-500">No Dell tag</span>;
                      } else if (w.warranty?.invalid) {
                        warrantyBadge = <span className="badge badge-gray">Invalid tag</span>;
                      } else if (w.warranty?.inCoverage) {
                        warrantyBadge = <span className="badge badge-green">In warranty</span>;
                      } else if (w.warranty) {
                        warrantyBadge = <span className="badge badge-red">Expired</span>;
                      } else {
                        warrantyBadge = <span className="text-xs text-amber-400">Not checked</span>;
                      }
                      return (
                        <tr key={w.id}>
                          <td>
                            <div className="font-medium leading-snug text-gray-100 break-words">{w.name}</div>
                            {w.type && (
                              <div className="mt-0.5 text-xs leading-snug text-gray-500 break-words">{w.type}</div>
                            )}
                          </td>
                          <td>
                            <div className="font-mono text-xs text-gray-200">
                              {w.service_tag || <span className="font-sans text-gray-600">—</span>}
                            </div>
                            <div className="mt-0.5 text-xs leading-snug text-gray-500 break-words">
                              {w.warranty?.product || w.model || '—'}
                            </div>
                          </td>
                          <td>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              {warrantyBadge}
                              {ends && (
                                <span className="text-xs text-gray-400">
                                  {ends.toLocaleDateString()}
                                </span>
                              )}
                            </div>
                            {support && (
                              <div className="mt-1 text-xs leading-snug text-gray-500 line-clamp-2" title={support}>
                                {support}
                              </div>
                            )}
                          </td>
                          <td className="text-right">
                            {w.dell_capable && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm !px-2"
                                title="Request part"
                                onClick={() => {
                                  setSearchParams((prev) => {
                                    const next = new URLSearchParams(prev);
                                    next.set('tab', 'parts');
                                    next.set('node', String(w.node_id));
                                    return next;
                                  });
                                  setActiveTab('parts');
                                  loadHddHistory();
                                }}
                              >
                                <Package className="h-3.5 w-3.5" aria-hidden />
                                <span className="hidden lg:inline">Part</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="border-t border-[var(--border-subtle)] px-4 py-3 text-xs text-gray-500">
                {wsWarranty.workstations.length} workstation
                {wsWarranty.workstations.length !== 1 ? 's' : ''} · {wsWarranty.tag_count || 0} Dell
                tag{(wsWarranty.tag_count || 0) !== 1 ? 's' : ''}
                {wsWarranty.from_cache ? ' (from cache)' : ' (just refreshed from Dell)'}
              </p>
            </>
          )}
        </div>
      </div>

      {/* Edit Customer Modal */}
      {showEditModal && (
        <Modal
          title="Edit customer"
          icon={Pencil}
          size="lg"
          onClose={() => setShowEditModal(false)}
          footer={(
            <>
              <button
                type="button"
                onClick={() => setShowEditModal(false)}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button type="submit" form="edit-customer-form" className="btn btn-primary">
                Update Customer
              </button>
            </>
          )}
        >
          <form id="edit-customer-form" onSubmit={handleUpdateCustomer}>
            <div className="space-y-4">
              <div>
                <label className="form-label">Customer Name *</label>
                <input
                  type="text"
                  name="name"
                  required
                  defaultValue={customer.name}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Alias</label>
                <input
                  type="text"
                  name="alias"
                  defaultValue={customer.alias}
                  className="form-input"
                  placeholder="Short name for search and cards"
                />
              </div>
              <div>
                <label className="form-label">Location</label>
                <input
                  type="text"
                  name="location"
                  defaultValue={customer.location}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Contact Info</label>
                <textarea
                  name="contact_info"
                  rows="3"
                  defaultValue={customer.contact_info}
                  className="form-textarea"
                ></textarea>
              </div>
              <div>
                <label className="form-label">Contact Person</label>
                <input
                  type="text"
                  name="contact_person"
                  defaultValue={customer.contact_person}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Email</label>
                <input
                  type="email"
                  name="email"
                  defaultValue={customer.email}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Phone</label>
                <input
                  type="tel"
                  name="phone"
                  defaultValue={customer.phone}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Address (general)</label>
                <textarea
                  name="address"
                  rows="2"
                  defaultValue={customer.address}
                  className="form-textarea"
                ></textarea>
              </div>

              {/* System Registry Address Fields */}
              <div className="pt-4 border-t border-gray-600">
                <h4 className="text-gray-300 font-medium mb-3">System Registry Info</h4>
                <p className="text-xs text-gray-500 mb-3">These fields are auto-populated from System Registry XML imports, but can be edited manually.</p>
                <div className="space-y-4">
                  <div>
                    <label className="form-label">Company Name</label>
                    <input type="text" name="company_name" defaultValue={customer.company_name} className="form-input" />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="form-label">Street Address</label>
                      <input type="text" name="street_address" defaultValue={customer.street_address} className="form-input" />
                    </div>
                    <div>
                      <label className="form-label">City</label>
                      <input type="text" name="city" defaultValue={customer.city} className="form-input" />
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="form-label">State</label>
                      <input type="text" name="state" defaultValue={customer.state} className="form-input" />
                    </div>
                    <div>
                      <label className="form-label">Zip</label>
                      <input type="text" name="zip" defaultValue={customer.zip} className="form-input" />
                    </div>
                    <div>
                      <label className="form-label">Country</label>
                      <input type="text" name="country" defaultValue={customer.country} className="form-input" />
                    </div>
                  </div>
                  <div>
                    <label className="form-label">Dongle ID</label>
                    <input type="text" name="dongle_id" defaultValue={customer.dongle_id} className="form-input font-mono" />
                  </div>
                </div>
              </div>

              {/* System Credentials Section */}
              <div className="pt-4 border-t border-gray-600">
                <h4 className="text-gray-300 font-medium mb-3">System Login Credentials</h4>
                <div className="space-y-4">
                  <div>
                    <label className="form-label">System Username</label>
                    <input
                      type="text"
                      name="system_username"
                      defaultValue={customer.system_username}
                      className="form-input"
                      placeholder="e.g., admin, operator"
                    />
                    <p className="text-xs text-gray-400 mt-1">Username for accessing customer's DeltaV system</p>
                  </div>
                  <div>
                    <label className="form-label">System Password</label>
                    <input
                      type="password"
                      name="system_password"
                      defaultValue={customer.system_password}
                      className="form-input"
                      placeholder="Enter system password"
                    />
                    <p className="text-xs text-gray-400 mt-1">Password for accessing customer's DeltaV system</p>
                  </div>
                </div>
              </div>
            </div>
          </form>
        </Modal>
      )}

      {/* New PM / I&I and Duplicate */}
      {(showNewSessionModal || (showDuplicateModal && duplicatingSession)) && (
        <NewSessionDialog
          open
          customerId={id}
          customerName={displayName}
          defaultType={newSessionType}
          duplicateFrom={showDuplicateModal ? duplicatingSession : null}
          onClose={() => {
            setShowNewSessionModal(false);
            setShowDuplicateModal(false);
            setDuplicatingSession(null);
          }}
          onViewNotes={() => {
            setShowNewSessionModal(false);
            setShowDuplicateModal(false);
            setNotesOpen(true);
            setSearchParams((prev) => {
              const next = new URLSearchParams(prev);
              next.set('tab', 'notes');
              return next;
            });
          }}
          onCreated={handleSessionCreated}
        />
      )}

      {/* Customer import bundle ZIP (registration + FHX workbook) */}
      {showImportBundleModal && (
        <Modal
          title="Import customer bundle"
          icon={Package}
          size="lg"
          onClose={() => { setShowImportBundleModal(false); }}
          footer={(
            <>
              <button
                type="button"
                onClick={() => setShowImportBundleModal(false)}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button type="submit" form="bundle-import-form" className="btn btn-primary" disabled={bundleImporting}>
                {bundleImporting ? 'Importing…' : 'Upload bundle'}
              </button>
            </>
          )}
        >
          <form id="bundle-import-form" onSubmit={handleCustomerBundleImport}>
            <div className="space-y-4">
              <div className="rounded-lg border border-violet-500/40 bg-violet-950/40 p-3 text-sm text-violet-100 space-y-2">
                <p>
                  Upload a ZIP in <strong className="text-violet-200">cabinet-pm-customer-import-bundle/v1</strong>{' '}
                  form: optionally <code className="text-xs bg-black/30 px-1 rounded">registration/SystemRegistration.xml</code>,{' '}
                  plus <code className="text-xs bg-black/30 px-1 rounded">fhx/AllExtracts.xlsx</code> from FHXWEBAPP’s Cabinet bundle download.
                </p>
                <p className="text-violet-200/90">
                  Order: registration import runs first, then FHX replaces this customer’s simple I/O and charm rows from the workbook and loads module tables (<code className="text-xs bg-black/30 px-1 rounded">dv_*</code>).
                </p>
              </div>
              <div className="rounded-lg border border-amber-600/40 bg-amber-950/30 p-3 text-xs text-amber-100">
                Re-importing FHX overwrites cabinet-scoped simple I/O and charm linkage derived from SIMPLE_IO / CHARMS. Confirm cabinet assignments if those keys moved.
              </div>
              <div>
                <label className="form-label">Bundle ZIP</label>
                <input
                  ref={bundleZipInputRef}
                  type="file"
                  name="bundle_zip"
                  accept=".zip,application/zip"
                  className="form-input"
                />
              </div>
            </div>
          </form>
        </Modal>
      )}

      {/* System Registry Import Modal */}
      {showSystemRegModal && (
        <Modal
          title="Import system registry (XML)"
          icon={Database}
          size="md"
          onClose={() => setShowSystemRegModal(false)}
          footer={(
            <>
              <button
                type="button"
                onClick={() => setShowSystemRegModal(false)}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button type="submit" form="registry-import-form" className="btn btn-primary">
                Import registry
              </button>
            </>
          )}
        >
          <form id="registry-import-form" onSubmit={handleSystemRegImport}>
            <div className="space-y-3">
              {systemRegSummary && (
                <div className={`border rounded-lg p-3 text-sm ${
                  (systemRegSummary.workstations > 0 || systemRegSummary.controllers > 0 || systemRegSummary.smartSwitches > 0)
                    ? 'bg-blue-900/30 border-blue-500'
                    : 'bg-gray-700/30 border-gray-600'
                }`}>
                  <div className="font-medium text-gray-200 mb-1.5">Current registry</div>
                  <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-gray-300 text-xs">
                    <div>WS <strong>{systemRegSummary.workstations || 0}</strong></div>
                    <div>Ctrl <strong>{systemRegSummary.controllers || 0}</strong></div>
                    <div>Switch <strong>{systemRegSummary.smartSwitches || 0}</strong></div>
                    <div>I/O <strong>{systemRegSummary.ioDevices || 0}</strong></div>
                    <div>CIOC <strong>{systemRegSummary.charmsIOCards || 0}</strong></div>
                    <div>Charm <strong>{systemRegSummary.charms || 0}</strong></div>
                  </div>
                  {(systemRegSummary.workstations > 0 || systemRegSummary.controllers > 0) && (
                    <p className="text-[11px] text-blue-200/90 mt-2 pt-2 border-t border-blue-700/50">
                      Re-import updates matching names; cabinet assignments are preserved.
                    </p>
                  )}
                </div>
              )}

              <div>
                <label className="form-label text-sm">XML file</label>
                <input
                  type="file"
                  name="xml_file"
                  accept=".xml"
                  className="form-input text-sm"
                />
                <p className="text-xs text-gray-500 mt-1">DeltaV System Registry export</p>
              </div>

              <p className="text-[11px] text-amber-200/90 bg-amber-950/25 border border-amber-600/30 rounded px-2 py-1.5">
                Root elements must match exactly: Workstation, Controller, SmartSwitch, IODevice, CharmsIOCard, Charm, AMSSystem. See{' '}
                <code className="bg-black/30 px-0.5 rounded text-[10px]">sample-system-registry.xml</code>.
              </p>
            </div>
          </form>
        </Modal>
      )}

      {/* Edit Session Modal */}
      {showEditSessionModal && editingSession && (
        <Modal
          title="Edit session"
          icon={Pencil}
          size="sm"
          onClose={() => {
            setShowEditSessionModal(false);
            setEditingSession(null);
          }}
          footer={(
            <>
              <div className="flex w-full flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={async () => {
                    if (!(await confirmDialog({
                      title: 'Delete this session?',
                      message: `"${editingSession.session_name}" and all of its cabinets, equipment checks, I/O errors, and notes will be deleted.`,
                      confirmLabel: 'Delete session',
                      danger: true,
                    }))) return;
                    try {
                      const result = await api.deleteSession(editingSession.id);
                      if (result.success) {
                        soundSystem.playSuccess();
                        setShowEditSessionModal(false);
                        setEditingSession(null);
                        loadCustomerData();
                        showMessage('Session deleted successfully', 'success');
                      } else {
                        soundSystem.playError();
                        showMessage('Error deleting session', 'error');
                      }
                    } catch (error) {
                      soundSystem.playError();
                      showMessage('Error deleting session', 'error');
                    }
                  }}
                  className="btn btn-danger"
                >
                  Delete
                </button>
                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setShowEditSessionModal(false);
                      setEditingSession(null);
                    }}
                    className="btn btn-secondary"
                  >
                    Cancel
                  </button>
                  <button type="submit" form="edit-session-form" className="btn btn-primary">
                    Save Changes
                  </button>
                </div>
              </div>
            </>
          )}
        >
          <form id="edit-session-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const formData = new FormData(e.target);
              const data = Object.fromEntries(formData);

              try {
                const result = await api.updateSession(editingSession.id, data);
                if (result.success) {
                  soundSystem.playSuccess();
                  setShowEditSessionModal(false);
                  setEditingSession(null);
                  loadCustomerData();
                  showMessage('Session updated successfully', 'success');
                } else {
                  soundSystem.playError();
                  showMessage(result.error || 'Error updating session', 'error');
                }
              } catch (error) {
                soundSystem.playError();
                showMessage('Error updating session', 'error');
              }
            }}
          >
            <div className="space-y-4">
              <div>
                <label className="form-label">Session Name *</label>
                <input
                  type="text"
                  name="session_name"
                  required
                  defaultValue={editingSession.session_name}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Status</label>
                <select
                  name="status"
                  defaultValue={editingSession.status || 'active'}
                  className="form-select"
                >
                  <option value="active">Active</option>
                  <option value="completed">Completed</option>
                </select>
              </div>
            </div>
          </form>
        </Modal>
      )}
    </Layout>
  );
}

function profileInitials(name) {
  const words = String(name || '').replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
}

function profileDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}
