import { useCallback, useEffect, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import Layout from '../components/Layout';
import FlashMessage from '../components/FlashMessage';
import api, { errorMessage } from '../services/api';
import useFlash from '../hooks/useFlash';
import { downloadBlob, safeFilename, today } from '../utils/download';
import soundSystem from '../utils/sounds';
import PMNotes from '../components/PMNotes';
import NodeMaintenance from '../components/NodeMaintenance';
import DiagnosticsAdvanced from '../components/DiagnosticsAdvanced';

export default function SessionDetailFull() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [session, setSession] = useState(null);
  const [customer, setCustomer] = useState(null);
  const [cabinets, setCabinets] = useState([]);
  const [loadState, setLoadState] = useState('loading'); // loading | loaded | notfound | error
  const [loadError, setLoadError] = useState(null);
  const [activeTab, setActiveTab] = useState('cabinets');
  const [showNewCabinetModal, setShowNewCabinetModal] = useState(false);
  const [showBulkImportModal, setShowBulkImportModal] = useState(false);
  const [showAddRackModal, setShowAddRackModal] = useState(false);
  const [message, showMessage, dismissMessage] = useFlash();
  const [searchTerm, setSearchTerm] = useState('');
  const [sortBy, setSortBy] = useState('location');
  const [locations, setLocations] = useState([]);
  const [busy, setBusy] = useState(null); // 'pdf' | 'export-all' | null

  const loadSessionData = useCallback(async () => {
    try {
      // The session endpoint already returns cabinets and locations.
      const sessionData = await api.getSession(id);
      setSession(sessionData);
      setCabinets(Array.isArray(sessionData.cabinets) ? sessionData.cabinets : []);
      setLocations(Array.isArray(sessionData.locations) ? sessionData.locations : []);
      setLoadState('loaded');

      if (sessionData.customer_id) {
        try {
          setCustomer(await api.getCustomer(sessionData.customer_id));
        } catch (error) {
          showMessage(`Could not load customer: ${errorMessage(error)}`, 'error');
        }
      }
    } catch (error) {
      if (error.status === 404) {
        setLoadState('notfound');
      } else {
        setLoadError(errorMessage(error, 'Error loading session data'));
        setLoadState('error');
      }
    }
  }, [id, showMessage]);

  useEffect(() => {
    loadSessionData();
  }, [loadSessionData]);

  const createCabinetOrRack = async (e, cabinetType) => {
    e.preventDefault();
    const form = e.target;
    const fields = Object.fromEntries(new FormData(form));
    const label = cabinetType === 'rack' ? 'Rack' : 'Cabinet';
    const data = {
      pm_session_id: id,
      cabinet_name: fields.cabinet_name,
      cabinet_date: fields.cabinet_date,
      cabinet_type: cabinetType,
      location_id: fields.location_id ? fields.location_id : null,
    };

    try {
      await api.createCabinet(data);
      soundSystem.playSuccess();
      if (cabinetType === 'rack') setShowAddRackModal(false);
      else setShowNewCabinetModal(false);
      loadSessionData();
      showMessage(`${label} created successfully`, 'success');
      form.reset();
    } catch (error) {
      soundSystem.playError();
      showMessage(`Error creating ${label.toLowerCase()}: ${errorMessage(error)}`, 'error');
    }
  };

  const handleCreateCabinet = (e) => createCabinetOrRack(e, 'cabinet');
  const handleCreateRack = (e) => createCabinetOrRack(e, 'rack');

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

    let successCount = 0;
    const failures = [];
    for (const cabinetName of cabinetNames) {
      try {
        await api.createCabinet({
          pm_session_id: id,
          cabinet_name: cabinetName,
          cabinet_type: 'cabinet',
          cabinet_date: today(),
        });
        successCount++;
      } catch (error) {
        failures.push(`${cabinetName}: ${errorMessage(error)}`);
      }
    }

    setShowBulkImportModal(false);
    loadSessionData();

    if (failures.length === 0) {
      soundSystem.playSuccess();
      showMessage(`Successfully imported ${successCount} cabinets`, 'success');
    } else {
      soundSystem.playError();
      showMessage(`Imported ${successCount} cabinets, ${failures.length} failed:\n${failures.join('\n')}`, 'error');
    }
  };

  const handleGeneratePDF = async () => {
    setBusy('pdf');
    try {
      showMessage('Generating PDF report... this can take a minute', 'info', { persist: true });
      const { blob, filename } = await api.generateSessionPDF(id);
      downloadBlob(blob, filename || `${safeFilename(session?.session_name, 'session')}-Complete-PM-Report.pdf`);
      soundSystem.playSuccess();
      showMessage('PDF generated and downloaded', 'success');
    } catch (error) {
      soundSystem.playError();
      showMessage(`Error generating PDF: ${errorMessage(error)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleExportAllPDFs = async () => {
    if (cabinets.length === 0) {
      showMessage('No cabinets to export', 'info');
      return;
    }

    setBusy('export-all');
    let successCount = 0;
    const failures = [];
    for (const [i, cabinet] of cabinets.entries()) {
      showMessage(`Generating PDF ${i + 1} of ${cabinets.length} (${cabinet.cabinet_name})...`, 'info', { persist: true });
      try {
        const { blob, filename } = await api.generateCabinetPDF(cabinet.id);
        downloadBlob(blob, filename || `cabinet-pm-${safeFilename(cabinet.cabinet_name, 'cabinet')}-${today()}.pdf`);
        successCount++;
      } catch (error) {
        failures.push(`${cabinet.cabinet_name}: ${errorMessage(error)}`);
      }
    }
    setBusy(null);

    if (failures.length === 0) {
      soundSystem.playSuccess();
      showMessage(`Downloaded ${successCount} PDF${successCount !== 1 ? 's' : ''}`, 'success');
    } else {
      soundSystem.playError();
      showMessage(
        `Downloaded ${successCount} of ${cabinets.length} PDFs. Failed:\n${failures.join('\n')}`,
        'error'
      );
    }
  };

  const handleAddLocation = async () => {
    const locationName = prompt('Enter location name:');
    if (!locationName || !locationName.trim()) return;

    try {
      await api.addLocation(id, locationName.trim());
      soundSystem.playSuccess();
      loadSessionData();
      showMessage('Location added successfully', 'success');
    } catch (error) {
      soundSystem.playError();
      showMessage(`Error adding location: ${errorMessage(error)}`, 'error');
    }
  };

  const handleDeleteCabinet = async (cabinet) => {
    if (!confirm(`Delete "${cabinet.cabinet_name}"? All of its inspection data will be lost.`)) {
      return;
    }

    try {
      await api.deleteCabinet(cabinet.id);
      loadSessionData();
      showMessage('Cabinet deleted successfully', 'success');
    } catch (error) {
      showMessage(`Error deleting cabinet: ${errorMessage(error)}`, 'error');
    }
  };

  const locationName = (cabinet) => {
    if (cabinet.location_name) return cabinet.location_name;
    if (cabinet.location_id == null || cabinet.location_id === '') return null;
    const loc = locations.find((l) => String(l.id) === String(cabinet.location_id));
    return loc ? loc.location_name : null;
  };

  const term = searchTerm.toLowerCase();
  const visibleCabinets = cabinets
    .filter((c) => String(c.cabinet_name || '').toLowerCase().includes(term))
    .sort((a, b) => {
      if (sortBy === 'location') {
        return (locationName(a) || '~').localeCompare(locationName(b) || '~') ||
          String(a.cabinet_name || '').localeCompare(String(b.cabinet_name || ''));
      }
      if (sortBy === 'date') return String(b.cabinet_date || '').localeCompare(String(a.cabinet_date || ''));
      if (sortBy === 'status') return String(a.status || '').localeCompare(String(b.status || ''));
      if (sortBy === 'created') return String(a.created_at || '').localeCompare(String(b.created_at || ''));
      return 0;
    });

  const isCompleted = session?.status === 'completed';

  if (loadState === 'loading') {
    return (
      <Layout>
        <div className="flex items-center justify-center h-64">
          <div className="spinner h-12 w-12"></div>
        </div>
      </Layout>
    );
  }

  if (loadState !== 'loaded' || !session) {
    return (
      <Layout>
        <div className="text-center py-12">
          <div className="text-5xl mb-4">{loadState === 'notfound' ? '🔍' : '⚠️'}</div>
          <p className="text-gray-300 text-lg">
            {loadState === 'notfound' ? 'PM session not found' : 'Could not load this PM session'}
          </p>
          {loadError && <p className="text-red-300 mt-2">{loadError}</p>}
          <div className="flex gap-3 justify-center mt-4">
            {loadState === 'error' && (
              <button onClick={loadSessionData} className="btn btn-primary">
                Retry
              </button>
            )}
            <Link to="/sessions" className="btn btn-secondary">
              Back to Sessions
            </Link>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      {/* Breadcrumb */}
      <div className="mb-6 text-sm text-gray-400">
        {customer && (
          <>
            <Link to="/customers" className="hover:text-gray-200">Customers</Link>
            <span className="mx-2">›</span>
            <Link to={`/customer/${customer.id}`} className="hover:text-gray-200">{customer.name}</Link>
            <span className="mx-2">›</span>
          </>
        )}
        <Link to="/sessions" className="hover:text-gray-200">PM Sessions</Link>
        <span className="mx-2">›</span>
        <span className="text-gray-200">{session.session_name}</span>
      </div>

      {/* Header */}
      <div className="flex justify-between items-start mb-8 animate-fadeIn">
        <div>
          <h1 className="text-4xl font-bold gradient-text mb-2">{session.session_name}</h1>
          {customer && <p className="text-gray-400 text-lg">{customer.name}</p>}
          <span className={`badge ${session.status === 'completed' ? 'badge-green' : 'badge-blue'} mt-2`}>
            {(session.status || 'ACTIVE').toUpperCase()}
          </span>
        </div>
        <div className="flex gap-2 flex-wrap">
          {activeTab === 'cabinets' && (
            <>
              <button onClick={handleGeneratePDF} disabled={Boolean(busy)} className="btn btn-warning">
                {busy === 'pdf' ? '⏳ Generating…' : '📄 Export PDF'}
              </button>
              <button
                onClick={handleExportAllPDFs}
                disabled={Boolean(busy)}
                className="btn btn-warning"
                title="Download one PDF per cabinet"
              >
                {busy === 'export-all' ? '⏳ Exporting…' : '📄 Export All'}
              </button>
              {!isCompleted && (
                <>
                  <button onClick={() => setShowBulkImportModal(true)} className="btn btn-success">
                    📤 Bulk Import
                  </button>
                  <button onClick={() => setShowNewCabinetModal(true)} className="btn btn-primary">
                    📦 Add Cabinet
                  </button>
                  <button onClick={() => setShowAddRackModal(true)} className="btn btn-primary">
                    🗄️ Add Rack
                  </button>
                  <button onClick={handleAddLocation} className="btn btn-secondary">
                    📍 Add Location
                  </button>
                </>
              )}
            </>
          )}
          {customer && (
            <button onClick={() => navigate(`/customer/${customer.id}`)} className="btn btn-secondary">
              ← Back to Customer Profile
            </button>
          )}
        </div>
      </div>

      <FlashMessage message={message} onDismiss={dismissMessage} />

      {/* Session Stats */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-6 mb-8">
        <div className="stats-card">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-3xl font-bold text-blue-400">{cabinets.length}</div>
              <div className="text-sm text-gray-400">Total Cabinets</div>
            </div>
            <div className="text-4xl">🗄️</div>
          </div>
        </div>
        <div className="stats-card">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-3xl font-bold text-green-400">
                {cabinets.filter((c) => c.status === 'completed').length}
              </div>
              <div className="text-sm text-gray-400">Completed</div>
            </div>
            <div className="text-4xl">✅</div>
          </div>
        </div>
        <div className="stats-card">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-3xl font-bold text-yellow-400">
                {cabinets.filter((c) => c.status !== 'completed').length}
              </div>
              <div className="text-sm text-gray-400">Pending</div>
            </div>
            <div className="text-4xl">⏳</div>
          </div>
        </div>
        <div className="stats-card">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-3xl font-bold text-purple-400">0</div>
              <div className="text-sm text-gray-400">Nodes</div>
            </div>
            <div className="text-4xl">🖥️</div>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="card mb-6">
        <div className="card-header">
          <div className="flex gap-2 border-b border-gray-700 -mb-4">
            <button
              onClick={() => setActiveTab('cabinets')}
              className={`pb-4 px-4 font-medium transition-all ${
                activeTab === 'cabinets'
                  ? 'text-blue-400 border-b-2 border-blue-400'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              🏗️ Cabinets ({cabinets.length})
            </button>
            <button
              onClick={() => setActiveTab('nodes')}
              className={`pb-4 px-4 font-medium transition-all ${
                activeTab === 'nodes'
                  ? 'text-blue-400 border-b-2 border-blue-400'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              🖥️ Diagnostics
            </button>
            <button
              onClick={() => setActiveTab('diagnostics')}
              className={`pb-4 px-4 font-medium transition-all ${
                activeTab === 'diagnostics'
                  ? 'text-blue-400 border-b-2 border-blue-400'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              🔧 I/O Errors
            </button>
            <button
              onClick={() => setActiveTab('pm-notes')}
              className={`pb-4 px-4 font-medium transition-all ${
                activeTab === 'pm-notes'
                  ? 'text-blue-400 border-b-2 border-blue-400'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              📝 PM Notes
            </button>
          </div>
        </div>
      </div>

      {/* Tab Content */}
      {activeTab === 'cabinets' && (
        <>
          {/* Search and Filter */}
          <div className="card mb-6">
            <div className="card-body">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <input
                  type="text"
                  placeholder="🔍 Search cabinets by name..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="form-input"
                />
                <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="form-select">
                  <option value="location">Sort by Location</option>
                  <option value="date">Sort by Date</option>
                  <option value="status">Sort by Status</option>
                  <option value="created">Sort by Created</option>
                </select>
              </div>
            </div>
          </div>

          {/* Cabinets Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {visibleCabinets.length === 0 && cabinets.length > 0 ? (
            <div className="col-span-full text-center text-gray-400 py-8">No cabinets match your search.</div>
          ) : cabinets.length === 0 ? (
            <div className="col-span-full card">
              <div className="card-body text-center py-12">
                <div className="text-6xl mb-4">🗄️</div>
                <p className="text-gray-400 mb-4">No cabinets yet. Add your first cabinet to get started.</p>
                <div className="flex gap-3 justify-center">
                  <button
                    onClick={() => setShowNewCabinetModal(true)}
                    className="btn btn-primary"
                  >
                    ➕ Add Cabinet
                  </button>
                  <button
                    onClick={() => setShowBulkImportModal(true)}
                    className="btn btn-success"
                  >
                    📤 Bulk Import
                  </button>
                </div>
              </div>
            </div>
          ) : (
            visibleCabinets.map((cabinet) => (
              <div
                key={cabinet.id}
                className="card hover:border-blue-500/50 transition-all group"
              >
                <div className="card-header">
                  <h3 className="font-semibold text-gray-100">{cabinet.cabinet_name}</h3>
                </div>
                <div className="card-body">
                  <div className="space-y-3 mb-4">
                    <div className="flex items-center text-sm text-gray-400">
                      <span className="mr-2">📅</span>
                      {cabinet.cabinet_date ? new Date(cabinet.cabinet_date).toLocaleDateString() : 'No date'}
                    </div>
                    {locationName(cabinet) && (
                      <div className="flex items-center text-sm text-gray-400">
                        <span className="mr-2">📍</span>
                        {locationName(cabinet)}
                      </div>
                    )}
                    {cabinet.cabinet_type === 'rack' && <span className="badge badge-blue text-xs mr-2">RACK</span>}
                    <div>
                      <span
                        className={`badge ${
                          cabinet.status === 'completed' ? 'badge-green' : 'badge-gray'
                        }`}
                      >
                        {(cabinet.status || 'PENDING').toUpperCase()}
                      </span>
                    </div>
                  </div>
                  
                  <div className="flex gap-2">
                    <Link
                      to={`/cabinet/${cabinet.id}`}
                      className="flex-1 btn btn-primary text-sm py-2"
                    >
                      🔍 Inspect
                    </Link>
                    {!isCompleted && (
                      <button
                        onClick={() => handleDeleteCabinet(cabinet)}
                        className="btn btn-danger text-sm py-2"
                        title="Delete Cabinet"
                      >
                        🗑️
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))
          )}
          </div>
        </>
      )}

      {activeTab === 'nodes' && session?.customer_id && (
        <NodeMaintenance 
          sessionId={id} 
          customerId={session.customer_id} 
          isCompleted={session?.status === 'completed'} 
        />
      )}

      {activeTab === 'diagnostics' && session?.customer_id && (
        <DiagnosticsAdvanced 
          sessionId={id} 
          customerId={session.customer_id} 
          isCompleted={session?.status === 'completed'} 
        />
      )}

      {activeTab === 'pm-notes' && (
        <PMNotes sessionId={id} isCompleted={session?.status === 'completed'} />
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
                  <label className="form-label">Cabinet Date *</label>
                  <input
                    type="date"
                    name="cabinet_date"
                    required
                    defaultValue={new Date().toISOString().split('T')[0]}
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
                  {locations.length === 0 && (
                    <p className="text-xs text-gray-500 mt-1">Use “📍 Add Location” to create locations for this session.</p>
                  )}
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
                  <label className="form-label">Rack Date *</label>
                  <input
                    type="date"
                    name="cabinet_date"
                    required
                    defaultValue={new Date().toISOString().split('T')[0]}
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
